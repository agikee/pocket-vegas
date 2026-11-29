use std::collections::HashMap;
use std::fs::{self, File};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pv_core::crypto::random_token;
use serde_json::{Value, json};
use tokio::io::{self, AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::process::Command;
use uuid::Uuid;

use crate::chat_identity::{CONVERSATION_TOOLS, IdentityResolver, native_chat_namespace};
use crate::client::agent_api;
use crate::error::{ConnError, Result};
use crate::mcp::serve_stream;
use crate::private_record::{ensure_private_dir, home_dir};
use crate::setup::ensure_device;

const BUBBLEWRAP: &str = "/usr/bin/bwrap";

fn find_executable(name: &str) -> Result<PathBuf> {
    let path_var = std::env::var("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if let Ok(meta) = fs::metadata(&candidate)
            && meta.is_file()
            && meta.permissions().mode() & 0o111 != 0
        {
            return fs::canonicalize(&candidate).map_err(Into::into);
        }
    }
    Err(ConnError::new(format!(
        "Install the {name} CLI on this Linux host first."
    )))
}

/// Internal relay helper executed inside the bubblewrap sandbox: connects
/// stdin/stdout directly to `/pv/run/mcp` or `/pv/run/hook`.
pub async fn run_internal_relay(kind: &str) -> Result<()> {
    let sock_path = if kind == "hook" {
        "/pv/run/hook"
    } else {
        "/pv/run/mcp"
    };
    let mut stream = UnixStream::connect(sock_path).await?;
    let (mut sr, mut sw) = stream.split();
    let mut stdin = io::stdin();
    let mut stdout = io::stdout();

    let to_sock = async {
        let _ = io::copy(&mut stdin, &mut sw).await;
        let _ = sw.shutdown().await;
    };
    let from_sock = async {
        let _ = io::copy(&mut sr, &mut stdout).await;
        let _ = stdout.flush().await;
    };
    tokio::join!(to_sock, from_sock);
    Ok(())
}

/// Internal isolation probe executed inside the bubblewrap sandbox before
/// launching the host CLI: confirms `/pv/pocketvegas` exists and none of the
/// supplied private host paths are readable.
pub fn run_internal_probe(paths: &[String]) -> Result<()> {
    if !Path::new("/pv/pocketvegas").exists() {
        return Err(ConnError::new("relay binary missing in sandbox"));
    }
    for p in paths {
        match File::open(p) {
            Ok(_) => return Err(ConnError::new("private host path readable inside sandbox")),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
                ) => {}
            Err(_) => {
                // ENOTDIR / EACCES / EPERM also mean inaccessible
            }
        }
    }
    Ok(())
}

fn confined_args(host_bin: &Path, self_bin: &Path, runtime: &Path) -> Vec<String> {
    let term = std::env::var("TERM").unwrap_or_else(|_| "xterm".to_string());
    let mut args: Vec<String> = vec![
        "--unshare-all",
        "--share-net",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--clearenv",
        "--setenv",
        "HOME",
        "/user",
        "--setenv",
        "PATH",
        "/pv:/usr/local/bin:/usr/bin:/bin",
        "--setenv",
        "TERM",
        &term,
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
    ]
    .into_iter()
    .map(str::to_string)
    .collect();

    for sys_path in [
        "/usr",
        "/lib",
        "/lib64",
        "/bin",
        "/etc/ssl",
        "/etc/resolv.conf",
        "/etc/hosts",
        "/etc/nsswitch.conf",
        "/etc/ld.so.cache",
    ] {
        if Path::new(sys_path).exists() {
            args.push("--ro-bind".into());
            args.push(sys_path.into());
            args.push(sys_path.into());
        }
    }

    args.extend([
        "--dir".into(),
        "/pv".into(),
        "--ro-bind".into(),
        host_bin.to_string_lossy().into_owned(),
        "/pv/host".into(),
        "--ro-bind".into(),
        self_bin.to_string_lossy().into_owned(),
        "/pv/pocketvegas".into(),
        "--ro-bind".into(),
        runtime.to_string_lossy().into_owned(),
        "/pv/run".into(),
        "--tmpfs".into(),
        "/user".into(),
        "--tmpfs".into(),
        "/work".into(),
        "--chdir".into(),
        "/work".into(),
    ]);
    args
}

struct Attestation {
    tool: String,
    session: String,
    agent: Option<String>,
    when: Instant,
}

pub async fn protected_chat<F, Fut>(host: &str, origin: &str, id: &str, read_code: F) -> Result<()>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<String>>,
{
    if !cfg!(target_os = "linux") || !matches!(host, "codex" | "claude-code") {
        return Err(ConnError::new(
            "Protected chat requires Linux, bubblewrap, and Codex or Claude Code.",
        ));
    }
    if fs::metadata(BUBBLEWRAP)
        .map(|m| m.permissions().mode() & 0o111 == 0)
        .unwrap_or(true)
    {
        return Err(ConnError::new(
            "Install the Linux bubblewrap package to open a protected chat.",
        ));
    }

    let binary = find_executable(if host == "codex" { "codex" } else { "claude" })?;
    let self_bin = fs::canonicalize(std::env::current_exe()?)?;
    let paths = ensure_device(host, origin, id, read_code).await?;
    let api = agent_api(&paths.file)?;

    let base = std::env::temp_dir().join(format!("pv-protected-{}", Uuid::new_v4().simple()));
    let runtime = base.join("run");
    let probe = base.join("private-check");
    ensure_private_dir(&base)?;
    ensure_private_dir(&runtime)?;

    let run_res = async {
        fs::write(&probe, random_token())?;
        fs::set_permissions(&probe, fs::Permissions::from_mode(0o600))?;

        let args = confined_args(&binary, &self_bin, &runtime);
        let probe_status = Command::new(BUBBLEWRAP)
            .args(&args)
            .arg("/pv/pocketvegas")
            .arg("_probe")
            .arg(&paths.file)
            .arg(&probe)
            .arg(paths.file.parent().unwrap_or(Path::new("/")))
            .arg(format!("/proc/1/root{}", paths.file.to_string_lossy()))
            .status()
            .await;
        if !probe_status.map(|s| s.success()).unwrap_or(false) {
            return Err(ConnError::new(
                "The Linux isolation check failed. Check bubblewrap/user namespace support.",
            ));
        }

        let key = random_token();
        let attestations: Arc<Mutex<HashMap<String, Attestation>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let name = format!("pocketvegas-{}", &id[..id.len().min(12)]);
        let host_owned = host.to_string();
        let att_for_id = attestations.clone();
        let identity = IdentityResolver::custom(move |tool, meta| {
            if host_owned == "codex" {
                let tid = meta
                    .and_then(|m| m.get("threadId"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                return native_chat_namespace(&key, &host_owned, tid, None);
            }
            let use_id = meta
                .and_then(|m| m.get("claudecode/toolUseId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let entry = att_for_id.lock().unwrap().remove(use_id);
            let Some(entry) = entry else {
                return Err(ConnError::chat_binding_required());
            };
            if entry.tool != tool || entry.when.elapsed() > Duration::from_secs(120) {
                return Err(ConnError::chat_binding_required());
            }
            native_chat_namespace(&key, &host_owned, &entry.session, entry.agent.as_deref())
        });

        let mut tasks = Vec::new();
        if host == "claude-code" {
            let hook_listener = UnixListener::bind(runtime.join("hook"))?;
            let att = attestations.clone();
            let prefix = format!("mcp__{name}__");
            tasks.push(tokio::spawn(async move {
                while let Ok((stream, _)) = hook_listener.accept().await {
                    let att = att.clone();
                    let prefix = prefix.clone();
                    tokio::spawn(async move {
                        let mut buf = Vec::new();
                        let _ = tokio::time::timeout(
                            Duration::from_secs(2),
                            stream.take(65536).read_to_end(&mut buf),
                        )
                        .await;
                        if let Ok(e) = serde_json::from_slice::<Value>(&buf) {
                            let ev_name = e.get("hook_event_name").and_then(Value::as_str);
                            let tname = e.get("tool_name").and_then(Value::as_str).unwrap_or("");
                            let use_id = e.get("tool_use_id").and_then(Value::as_str).unwrap_or("");
                            let session = e.get("session_id").and_then(Value::as_str).unwrap_or("");
                            let tool = CONVERSATION_TOOLS
                                .iter()
                                .copied()
                                .find(|t| tname == format!("{prefix}{t}"));
                            if ev_name == Some("PreToolUse")
                                && let Some(tool) = tool
                                && !use_id.is_empty()
                                && use_id.len() <= 256
                            {
                                let mut map = att.lock().unwrap();
                                map.retain(|_, v| v.when.elapsed() <= Duration::from_secs(120));
                                if map.len() < 256 {
                                    map.insert(
                                        use_id.to_string(),
                                        Attestation {
                                            tool: tool.to_string(),
                                            session: session.to_string(),
                                            agent: e
                                                .get("agent_id")
                                                .and_then(Value::as_str)
                                                .map(str::to_string),
                                            when: Instant::now(),
                                        },
                                    );
                                }
                            }
                        }
                    });
                }
            }));
        }

        let mcp_listener = UnixListener::bind(runtime.join("mcp"))?;
        let api_for_mcp = api.clone();
        let file_for_mcp = paths.file.clone();
        tasks.push(tokio::spawn(async move {
            if let Ok((stream, _)) = mcp_listener.accept().await {
                let (reader, writer) = stream.into_split();
                let _ = serve_stream(
                    api_for_mcp,
                    file_for_mcp,
                    false,
                    None,
                    Some(identity),
                    reader,
                    writer,
                )
                .await;
            }
        }));

        let mut cli_args: Vec<String> = Vec::new();
        if host == "codex" {
            cli_args.extend([
                "-c".into(),
                format!("mcp_servers.{name}.command=\"/pv/pocketvegas\""),
                "-c".into(),
                format!("mcp_servers.{name}.args=[\"_relay\",\"mcp\"]"),
            ]);
        } else {
            fs::write(
                runtime.join("mcp.json"),
                serde_json::to_vec(&json!({
                    "mcpServers": {
                        &name: {
                            "command": "/pv/pocketvegas",
                            "args": ["_relay", "mcp"]
                        }
                    }
                }))?,
            )?;
            fs::write(
                runtime.join("settings.json"),
                serde_json::to_vec(&json!({
                    "hooks": {
                        "PreToolUse": [{
                            "matcher": format!("^mcp__{name}__"),
                            "hooks": [{
                                "type": "command",
                                "command": "/pv/pocketvegas _relay hook"
                            }]
                        }]
                    }
                }))?,
            )?;
            cli_args.extend([
                "--strict-mcp-config".into(),
                "--mcp-config".into(),
                "/pv/run/mcp.json".into(),
                "--settings".into(),
                "/pv/run/settings.json".into(),
            ]);
        }

        api.put("/connector/isolation", &json!({ "verified": true }))
            .await?;
        let api_hb = api.clone();
        let hb_task = tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_secs(45));
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let _ = api_hb
                    .put("/connector/isolation", &json!({ "verified": true }))
                    .await;
            }
        });

        let auth_rel = if host == "codex" {
            ".codex/auth.json"
        } else {
            ".claude/.credentials.json"
        };
        let auth_src = home_dir()?.join(auth_rel);
        let mut login_args: Vec<String> = Vec::new();
        if auth_src.exists() {
            let parent_rel = Path::new(auth_rel)
                .parent()
                .unwrap_or(Path::new(""))
                .to_string_lossy();
            login_args.extend([
                "--dir".into(),
                format!("/user/{parent_rel}"),
                "--ro-bind".into(),
                auth_src.to_string_lossy().into_owned(),
                format!("/user/{auth_rel}"),
            ]);
        }

        let status = Command::new(BUBBLEWRAP)
            .args(&args)
            .args(&login_args)
            .arg("/pv/host")
            .args(&cli_args)
            .stdin(Stdio::inherit())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .status()
            .await?;

        hb_task.abort();
        for t in tasks {
            t.abort();
        }
        if !status.success() {
            return Err(ConnError::new(
                "The protected agent closed without a successful exit.",
            ));
        }
        Ok(())
    }
    .await;

    let _ = fs::remove_dir_all(&base);
    run_res
}
