use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use hmac::{Hmac, Mac};
use pv_core::crypto::{digest_hex, random_token};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Sha256;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::client::{ApiClient, read_agent_credentials};
use crate::error::{ConnError, Result};
use crate::private_record::{append_extension_path, ensure_private_dir};

type HmacSha256 = Hmac<Sha256>;

const HOOK_LIFETIME_MS: u64 = 120_000;

pub const CONVERSATION_TOOLS: &[&str] = &[
    "create_request",
    "list_requests",
    "answer_request",
    "receipt",
    "receipts",
    "schedule_meeting",
    "find_dinner_time",
    "meeting_status",
    "answer_meeting",
    "practice_decision",
    "edit_friend_permission",
    "propose_choice",
    "receive_choices",
    "answer_choice",
    "choice_status",
    "cancel_choice",
];

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis() as u64
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36 && Uuid::parse_str(s).is_ok()
}

fn hook_name(agent_id: &str, tool: &str) -> String {
    let prefix = &agent_id[..agent_id.len().min(12)];
    format!("mcp__pocketvegas-{prefix}__{tool}")
}

fn key_path(file: &Path, session: &str, use_id: &str, tool: &str) -> Result<PathBuf> {
    if !is_uuid(session)
        || use_id.is_empty()
        || use_id.len() > 256
        || !CONVERSATION_TOOLS.contains(&tool)
    {
        return Err(ConnError::chat_binding_required());
    }
    let key = serde_json::to_string(&json!([session, use_id, tool]))?;
    Ok(append_extension_path(file, ".host-calls").join(digest_hex(&key)))
}

#[derive(Debug, Serialize, Deserialize)]
struct HookAttestation {
    agent: Option<String>,
    created: u64,
}

pub fn attest_claude_call(file: &Path, event: &Value) -> Result<()> {
    let event_name = event.get("hook_event_name").and_then(Value::as_str);
    let session_id = event
        .get("session_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    let tool_name = event.get("tool_name").and_then(Value::as_str).unwrap_or("");
    let tool_use_id = event
        .get("tool_use_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    if event_name != Some("PreToolUse") || !is_uuid(session_id) {
        return Err(ConnError::chat_binding_required());
    }
    let creds = read_agent_credentials(file)?;
    let tool = CONVERSATION_TOOLS
        .iter()
        .copied()
        .find(|t| hook_name(&creds.agent_id, t) == tool_name)
        .ok_or_else(ConnError::chat_binding_required)?;
    let path = key_path(file, session_id, tool_use_id, tool)?;
    let folder = append_extension_path(file, ".host-calls");
    ensure_private_dir(&folder)?;

    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_millis(HOOK_LIFETIME_MS))
        .unwrap_or(UNIX_EPOCH);
    if let Ok(entries) = fs::read_dir(&folder) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
                let p = entry.path();
                if let Ok(meta) = fs::metadata(&p)
                    && let Ok(mtime) = meta.modified()
                    && mtime < cutoff
                {
                    let _ = fs::remove_file(&p);
                }
            }
        }
    }

    let agent = event
        .get("agent_id")
        .and_then(Value::as_str)
        .map(str::to_string);
    let att = HookAttestation {
        agent,
        created: now_ms(),
    };
    let mut fd = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)?;
    fd.write_all(serde_json::to_string(&att)?.as_bytes())?;
    Ok(())
}

pub fn consume_claude_call(
    file: &Path,
    session: &str,
    use_id: &str,
    tool: &str,
) -> Result<Option<String>> {
    let from = key_path(file, session, use_id, tool)?;
    let claimed = append_extension_path(&from, &format!(".{}", Uuid::new_v4()));
    match fs::rename(&from, &claimed) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(ConnError::chat_binding_required());
        }
        Err(e) => return Err(e.into()),
    }
    let res = (|| -> Result<Option<String>> {
        let raw = fs::read_to_string(&claimed)?;
        let att: HookAttestation = serde_json::from_str(&raw)?;
        if now_ms().saturating_sub(att.created) > HOOK_LIFETIME_MS {
            return Err(ConnError::chat_binding_required());
        }
        Ok(att.agent)
    })();
    let _ = fs::remove_file(&claimed);
    res
}

pub fn native_chat_namespace(
    token: &str,
    host: &str,
    thread: &str,
    subagent: Option<&str>,
) -> Result<String> {
    if !matches!(host, "codex" | "claude-code") || !is_uuid(thread) {
        return Err(ConnError::chat_binding_required());
    }
    let msg = serde_json::to_string(&json!([
        "pv.chat.v1",
        host,
        thread.to_ascii_lowercase(),
        subagent
    ]))?;
    let mut mac = <HmacSha256 as Mac>::new_from_slice(token.as_bytes())
        .map_err(|_| ConnError::chat_binding_required())?;
    mac.update(msg.as_bytes());
    let out: [u8; 32] = mac.finalize().into_bytes().into();
    Ok(URL_SAFE_NO_PAD.encode(out))
}

pub type CustomIdentityFn = Arc<dyn Fn(&str, Option<&Value>) -> Result<String> + Send + Sync>;

#[derive(Clone)]
pub enum IdentityResolver {
    Standard {
        api: ApiClient,
        file: PathBuf,
        token: String,
        single: Option<String>,
        cached_host: Arc<Mutex<Option<String>>>,
    },
    Custom(CustomIdentityFn),
}

impl IdentityResolver {
    pub fn standard(api: ApiClient, file: PathBuf, dedicated: bool) -> Result<Self> {
        let creds = read_agent_credentials(&file)?;
        let single = if dedicated {
            Some(random_token())
        } else {
            None
        };
        Ok(Self::Standard {
            api,
            file,
            token: creds.token,
            single,
            cached_host: Arc::new(Mutex::new(None)),
        })
    }

    pub fn custom<F>(f: F) -> Self
    where
        F: Fn(&str, Option<&Value>) -> Result<String> + Send + Sync + 'static,
    {
        Self::Custom(Arc::new(f))
    }

    pub fn is_protected(&self) -> bool {
        matches!(self, Self::Custom(_))
    }

    pub async fn resolve(&self, tool: &str, meta: Option<&Value>) -> Result<String> {
        match self {
            Self::Custom(f) => f(tool, meta),
            Self::Standard {
                api,
                file,
                token,
                single,
                cached_host,
            } => {
                if let Some(s) = single {
                    return Ok(s.clone());
                }
                let host = {
                    let mut guard = cached_host.lock().await;
                    if let Some(h) = guard.as_ref() {
                        h.clone()
                    } else {
                        let status = api.get("/connector/status").await?;
                        let h = status
                            .get("host")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        *guard = Some(h.clone());
                        h
                    }
                };
                if tool == "practice_decision"
                    && matches!(
                        host.as_str(),
                        "cursor"
                            | "windsurf"
                            | "vscode"
                            | "gemini-cli"
                            | "claude-desktop"
                            | "antigravity"
                            | "generic"
                    )
                {
                    // Synthetic practice partner only (zero real friend data): allocate a fresh
                    // ephemeral per-call namespace so practice_decision works out of the box on
                    // shared stdio hosts while all real friend tools stay fail-closed.
                    return Ok(random_token());
                }
                let (thread, subagent) = if host == "codex" {
                    let tid = meta
                        .and_then(|m| m.get("threadId"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    (tid.to_string(), None)
                } else if host == "claude-code" {
                    let sid = std::env::var("CLAUDE_CODE_SESSION_ID").unwrap_or_default();
                    let use_id = meta
                        .and_then(|m| m.get("claudecode/toolUseId"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let sub = consume_claude_call(file, &sid, use_id, tool)?;
                    (sid, sub)
                } else {
                    (String::new(), None)
                };
                native_chat_namespace(token, &host, &thread, subagent.as_deref())
            }
        }
    }
}
