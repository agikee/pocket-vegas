use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, IsTerminal, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde_json::{Map, Value, json};
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime as ZipDateTime, ZipWriter};

use crate::chat_identity::CONVERSATION_TOOLS;
use crate::client::{ApiClient, agent_api, link_device, read_agent_credentials, validate_origin};
use crate::daemon::install_daemon;
use crate::error::{ConnError, Result};
use crate::meetings::{MeetingHost, detect_local_timezone};
use crate::private_record::{append_extension_path, ensure_private_dir, home_dir};
use crate::wizards::{run_init_calendar, run_init_google_calendar, run_init_profile};

const LOCAL_HOSTS: &[&str] = &[
    "codex",
    "claude-code",
    "claude-desktop",
    "antigravity",
    "cursor",
    "windsurf",
    "vscode",
    "gemini-cli",
    "generic",
];

#[derive(Debug, Clone)]
pub struct ConnectionPaths {
    pub dir: PathBuf,
    pub file: PathBuf,
    pub program: PathBuf,
}

pub fn connection_paths(id: &str) -> Result<ConnectionPaths> {
    let valid = id.len() == 36
        && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        && id == id.to_ascii_lowercase()
        && Uuid::parse_str(id).is_ok();
    if !valid {
        return Err(ConnError::new("Invalid agent ID"));
    }
    let dir = home_dir()?
        .join(".config")
        .join("pocketvegas")
        .join("connections")
        .join(id);
    Ok(ConnectionPaths {
        file: dir.join("agent.json"),
        program: dir.join("pocketvegas"),
        dir,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredAgentFile {
    pub selected: PathBuf,
    pub all_connections: Vec<PathBuf>,
}

pub fn legacy_agent_file_in(home: &Path) -> PathBuf {
    home.join(".config").join("pocketvegas").join("agent.json")
}

/// Deterministically scan `<home>/.config/pocketvegas/connections/*/agent.json`.
/// Valid readable credentials rank ahead of unreadable/corrupt ones, then most
/// recently modified first, then lexicographical path order as a stable tie-breaker.
pub fn discover_connection_files_in(home: &Path) -> Vec<PathBuf> {
    let connections_dir = home.join(".config").join("pocketvegas").join("connections");
    let Ok(entries) = fs::read_dir(&connections_dir) else {
        return Vec::new();
    };
    let mut ranked: Vec<(bool, u128, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path().join("agent.json");
        if !path.is_file() {
            continue;
        }
        let valid_readable = fs::metadata(&path)
            .ok()
            .is_some_and(|m| (m.permissions().mode() & 0o077) == 0)
            && read_agent_credentials(&path).is_ok();
        let mtime_ns = fs::metadata(&path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        ranked.push((valid_readable, mtime_ns, path));
    }
    ranked.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    ranked.into_iter().map(|(_, _, p)| p).collect()
}

/// Auto-discover paired agent credential files under `home`.
/// Checks `~/.config/pocketvegas/connections/*/agent.json` first and falls back to
/// legacy `~/.config/pocketvegas/agent.json`.
pub fn discover_default_agent_file_in(home: &Path) -> DiscoveredAgentFile {
    let connections = discover_connection_files_in(home);
    if let Some(first) = connections.first() {
        return DiscoveredAgentFile {
            selected: first.clone(),
            all_connections: connections,
        };
    }
    let legacy = legacy_agent_file_in(home);
    let all = if legacy.is_file() {
        vec![legacy.clone()]
    } else {
        Vec::new()
    };
    DiscoveredAgentFile {
        selected: legacy,
        all_connections: all,
    }
}

pub fn discover_default_agent_file() -> Result<DiscoveredAgentFile> {
    let home = home_dir()?;
    Ok(discover_default_agent_file_in(&home))
}

pub fn multiple_connections_error(paths: &[PathBuf]) -> ConnError {
    let mut msg = String::from(
        "Multiple paired connections found; specify an explicit AGENT_FILE path (or set PV_AGENT_FILE):",
    );
    for p in paths {
        msg.push_str(&format!("\n  - {}", p.display()));
    }
    ConnError::new(msg)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedConnection {
    pub agent_id: String,
    pub host: Option<String>,
    pub origin: String,
    pub path: String,
    pub is_default: bool,
}

fn discover_connections_under_config_dir(config_dir: &Path) -> Vec<PathBuf> {
    let connections_dir = config_dir.join("pocketvegas").join("connections");
    let Ok(entries) = fs::read_dir(&connections_dir) else {
        return Vec::new();
    };
    let mut ranked: Vec<(bool, u128, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path().join("agent.json");
        if !path.is_file() {
            continue;
        }
        let valid_readable = fs::metadata(&path)
            .ok()
            .is_some_and(|m| (m.permissions().mode() & 0o077) == 0)
            && read_agent_credentials(&path).is_ok();
        let mtime_ns = fs::metadata(&path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        ranked.push((valid_readable, mtime_ns, path));
    }
    ranked.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    ranked.into_iter().map(|(_, _, p)| p).collect()
}

pub fn list_paired_connections() -> Result<Vec<ListedConnection>> {
    let home = home_dir()?;
    let default_cfg = home.join(".config");
    let mut candidates: Vec<PathBuf> = Vec::new();
    let mut push_unique = |p: PathBuf| {
        if !candidates.contains(&p) {
            candidates.push(p);
        }
    };

    let env_override = std::env::var("PV_AGENT_FILE")
        .ok()
        .filter(|s| !s.is_empty())
        .map(|raw| {
            let pb = PathBuf::from(raw);
            if pb.is_absolute() {
                pb
            } else {
                std::env::current_dir()
                    .map(|cwd| cwd.join(&pb))
                    .unwrap_or(pb)
            }
        });
    if let Some(ref p) = env_override
        && p.is_file()
    {
        push_unique(p.clone());
    }

    for p in discover_connection_files_in(&home) {
        push_unique(p);
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME")
        && !xdg.is_empty()
    {
        let xdg_path = PathBuf::from(xdg);
        if xdg_path != default_cfg {
            for p in discover_connections_under_config_dir(&xdg_path) {
                push_unique(p);
            }
            let xdg_legacy = xdg_path.join("pocketvegas").join("agent.json");
            if xdg_legacy.is_file() {
                push_unique(xdg_legacy);
            }
        }
    }
    let legacy = legacy_agent_file_in(&home);
    if legacy.is_file() {
        push_unique(legacy);
    }

    let mut valid_entries: Vec<(PathBuf, crate::client::AgentCredentialsFile)> = Vec::new();
    for path in candidates {
        if let Ok(creds) = read_agent_credentials(&path) {
            valid_entries.push((path, creds));
        }
    }

    let default_path: Option<PathBuf> = if let Some(p) = env_override {
        Some(p)
    } else if valid_entries.len() == 1 {
        valid_entries.first().map(|(p, _)| p.clone())
    } else {
        let discovered = discover_default_agent_file_in(&home);
        if discovered.all_connections.len() == 1 {
            Some(discovered.selected)
        } else {
            None
        }
    };

    let out = valid_entries
        .into_iter()
        .map(|(path, creds)| {
            let is_default = default_path.as_deref() == Some(path.as_path());
            ListedConnection {
                agent_id: creds.agent_id,
                host: creds.host,
                origin: creds.origin,
                path: path.display().to_string(),
                is_default,
            }
        })
        .collect();
    Ok(out)
}

pub fn format_connection_list(items: &[ListedConnection]) -> String {
    if items.is_empty() {
        return "No paired PocketVegas connections found. Run `pocketvegas setup <HOST> <ORIGIN> <AGENT_ID>` to pair one.".to_string();
    }
    let mut lines = Vec::with_capacity(items.len() + 1);
    lines.push(format!("Paired PocketVegas connections ({}):", items.len()));
    for item in items {
        let host = item.host.as_deref().unwrap_or("unknown");
        let marker = if item.is_default { " [default]" } else { "" };
        lines.push(format!(
            "  {}  host={}  origin={}  path={}{}",
            item.agent_id, host, item.origin, item.path, marker
        ));
    }
    lines.join("\n")
}

fn read_existing(path: &Path) -> Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(s) => Ok(Some(s)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn save_atomic(path: &Path, data: &[u8], mode: u32) -> Result<()> {
    let tmp = append_extension_path(path, &format!(".{}.tmp", std::process::id()));
    let write_res = (|| -> Result<()> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    let _ = fs::remove_file(&tmp);
    write_res
}

fn edit_config<F>(path: &Path, update: F) -> Result<()>
where
    F: FnOnce(&mut Map<String, Value>) -> Result<()>,
{
    if let Some(parent) = path.parent() {
        ensure_private_dir(parent)?;
    }
    let lock_path = append_extension_path(path, ".pocketvegas-lock");
    let _lock = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&lock_path)?;

    let res = (|| -> Result<()> {
        let before = read_existing(path)?;
        let mut root: Value = match &before {
            Some(s) => serde_json::from_str(s)?,
            None => Value::Object(Map::new()),
        };
        let obj = root
            .as_object_mut()
            .ok_or_else(|| ConnError::new("Host settings must be a JSON object"))?;
        update(obj)?;
        if read_existing(path)? != before {
            return Err(ConnError::new(
                "Host settings changed during setup. Retry the command.",
            ));
        }
        let encoded = format!("{}\n", serde_json::to_string_pretty(&root)?);
        save_atomic(path, encoded.as_bytes(), 0o600)
    })();

    let _ = fs::remove_file(&lock_path);
    res
}

fn register_config_key(path: &Path, top_key: &str, name: &str, entry: Value) -> Result<()> {
    edit_config(path, |config| {
        let servers = config
            .entry(top_key.to_string())
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or_else(|| ConnError::new(format!("Invalid {top_key} config")))?;
        if let Some(existing) = servers.get(name)
            && existing != &entry
        {
            return Err(ConnError::new(
                "An existing server uses this connection name. Review it before retrying.",
            ));
        }
        servers.insert(name.to_string(), entry);
        Ok(())
    })
}

fn register_config(path: &Path, name: &str, entry: Value) -> Result<()> {
    register_config_key(path, "mcpServers", name, entry)
}

pub fn mcp_config_snippet(host: &str, id: &str, loc: &ConnectionPaths) -> Value {
    let name = format!("pocketvegas-{}", &id[..id.len().min(12)]);
    let prog = loc.program.to_string_lossy().into_owned();
    let file = loc.file.to_string_lossy().into_owned();
    let args = vec!["host-mcp".to_string(), file];
    let mut env_map = Map::new();
    if let Ok(ca) = std::env::var("SSL_CERT_FILE")
        && !ca.is_empty()
    {
        env_map.insert("SSL_CERT_FILE".into(), Value::String(ca));
    }
    if host == "vscode" {
        json!({
            "servers": {
                name: {
                    "type": "stdio",
                    "command": prog,
                    "args": args,
                    "env": env_map
                }
            }
        })
    } else {
        json!({
            "mcpServers": {
                name: {
                    "command": prog,
                    "args": args,
                    "env": env_map
                }
            }
        })
    }
}

pub fn print_mcp_config(host: &str, id: &str) -> Result<String> {
    if !LOCAL_HOSTS.contains(&host) {
        return Err(ConnError::new("Choose a supported local host"));
    }
    let loc = connection_paths(id)?;
    let snippet = mcp_config_snippet(host, id, &loc);
    Ok(serde_json::to_string_pretty(&snippet)?)
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

fn register_claude_binding(name: &str, program: &Path, file: &Path) -> Result<()> {
    let claude_dir = std::env::var("CLAUDE_CONFIG_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            home_dir()
                .unwrap_or_else(|_| PathBuf::from("/"))
                .join(".claude")
        });
    let path = claude_dir.join("settings.json");

    let command = [
        program.to_string_lossy().as_ref(),
        "claude-pretool",
        file.to_string_lossy().as_ref(),
    ]
    .into_iter()
    .map(shell_quote)
    .collect::<Vec<_>>()
    .join(" ");

    let matcher_for = |tools: &[&str]| format!("^mcp__{name}__({})$", tools.join("|"));
    let matcher = matcher_for(CONVERSATION_TOOLS);
    // Historical hook matchers are exact strings in existing Claude installations.
    let pre_choice: &[&str] = &[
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
    ];
    let prior0: Vec<&str> = pre_choice
        .iter()
        .copied()
        .filter(|&t| t != "answer_meeting")
        .collect();
    let prior1: Vec<&str> = prior0
        .iter()
        .copied()
        .filter(|&t| t != "edit_friend_permission")
        .collect();
    let prior2: Vec<&str> = prior1
        .iter()
        .copied()
        .filter(|&t| t != "practice_decision")
        .collect();
    let prior3: Vec<&str> = prior2
        .iter()
        .copied()
        .filter(|&t| t != "find_dinner_time")
        .collect();
    let previous = [
        matcher_for(pre_choice),
        matcher_for(&prior0),
        matcher_for(&prior1),
        matcher_for(&prior2),
        matcher_for(&prior3),
    ];

    edit_config(&path, |settings| {
        let hooks_obj = settings
            .entry("hooks")
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or_else(|| ConnError::new("Invalid Claude hooks settings"))?;
        let existing = hooks_obj
            .get("PreToolUse")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let mut hooks: Vec<Value> = Vec::new();
        for group in existing {
            let group_matcher = group.get("matcher").and_then(Value::as_str).unwrap_or("");
            if !previous.iter().any(|p| p == group_matcher) {
                hooks.push(group);
                continue;
            }
            if let Some(arr) = group.get("hooks").and_then(Value::as_array) {
                let kept: Vec<Value> = arr
                    .iter()
                    .filter(|h| {
                        !(h.get("type").and_then(Value::as_str) == Some("command")
                            && h.get("command").and_then(Value::as_str) == Some(command.as_str()))
                    })
                    .cloned()
                    .collect();
                if !kept.is_empty() {
                    let mut updated = group.clone();
                    if let Some(m) = updated.as_object_mut() {
                        m.insert("hooks".into(), Value::Array(kept));
                    }
                    hooks.push(updated);
                }
            } else {
                hooks.push(group);
            }
        }

        let already = hooks.iter().any(|group| {
            group.get("matcher").and_then(Value::as_str) == Some(matcher.as_str())
                && group
                    .get("hooks")
                    .and_then(Value::as_array)
                    .is_some_and(|arr| {
                        arr.iter().any(|h| {
                            h.get("type").and_then(Value::as_str) == Some("command")
                                && h.get("command").and_then(Value::as_str)
                                    == Some(command.as_str())
                        })
                    })
        });
        if !already {
            hooks.push(json!({
                "matcher": matcher,
                "hooks": [{ "type": "command", "command": command }],
            }));
        }
        hooks_obj.insert("PreToolUse".into(), Value::Array(hooks));
        Ok(())
    })
}

fn register_host(host: &str, id: &str, loc: &ConnectionPaths) -> Result<()> {
    let name = format!("pocketvegas-{}", &id[..id.len().min(12)]);
    let prog = loc.program.to_string_lossy().into_owned();
    let file = loc.file.to_string_lossy().into_owned();
    let args = vec!["host-mcp".to_string(), file.clone()];
    let mut env_map = Map::new();
    let mut cli_env: Vec<String> = Vec::new();
    if let Ok(ca) = std::env::var("SSL_CERT_FILE")
        && !ca.is_empty()
    {
        env_map.insert("SSL_CERT_FILE".into(), Value::String(ca.clone()));
        cli_env.push("--env".to_string());
        cli_env.push(format!("SSL_CERT_FILE={ca}"));
    }

    if host == "cursor" {
        register_config(
            &home_dir()?.join(".cursor").join("mcp.json"),
            &name,
            json!({ "command": prog, "args": args, "env": env_map }),
        )?;
        return Ok(());
    }

    if host == "windsurf" {
        register_config(
            &home_dir()?
                .join(".codeium")
                .join("windsurf")
                .join("mcp_config.json"),
            &name,
            json!({ "command": prog, "args": args, "env": env_map }),
        )?;
        return Ok(());
    }

    if host == "vscode" {
        let user_dir = if cfg!(target_os = "macos") {
            home_dir()?
                .join("Library")
                .join("Application Support")
                .join("Code")
                .join("User")
        } else {
            home_dir()?.join(".config").join("Code").join("User")
        };
        register_config_key(
            &user_dir.join("mcp.json"),
            "servers",
            &name,
            json!({ "type": "stdio", "command": prog, "args": args, "env": env_map }),
        )?;
        return Ok(());
    }

    if host == "gemini-cli" {
        register_config(
            &home_dir()?.join(".gemini").join("settings.json"),
            &name,
            json!({ "command": prog, "args": args, "env": env_map }),
        )?;
        return Ok(());
    }

    if host == "generic" {
        return Ok(());
    }

    if host == "claude-desktop" {
        let parent = if cfg!(target_os = "macos") {
            home_dir()?.join("Library").join("Application Support")
        } else {
            return Err(ConnError::new(
                "Use Claude Desktop on macOS or Windows, or choose Claude Code.",
            ));
        };
        register_config(
            &parent.join("Claude").join("claude_desktop_config.json"),
            &name,
            json!({ "command": prog, "args": args, "env": env_map }),
        )?;
        return Ok(());
    }

    if host == "antigravity" {
        let mut cmd = Command::new("agy");
        cmd.args(["mcp", "add"]);
        cmd.args(&cli_env);
        cmd.args([&name, "--", &prog]);
        cmd.args(&args);
        match cmd.output() {
            Ok(out) if out.status.success() => return Ok(()),
            Ok(_) => {
                return Err(ConnError::new(
                    "Antigravity registration failed. Retry after checking the host.",
                ));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                register_config(
                    &home_dir()?
                        .join(".gemini")
                        .join("config")
                        .join("mcp_config.json"),
                    &name,
                    json!({ "command": prog, "args": args, "env": env_map }),
                )?;
                return Ok(());
            }
            Err(e) => return Err(e.into()),
        }
    }

    if host == "claude-code" {
        register_claude_binding(&name, &loc.program, &loc.file)?;
        if let Ok(out) = Command::new("claude").args(["mcp", "get", &name]).output()
            && out.status.success()
        {
            let stdout = String::from_utf8_lossy(&out.stdout);
            if stdout.contains(&prog) && stdout.contains(&file) {
                return Ok(());
            }
        }
        let spec = serde_json::to_string(&json!({
            "type": "stdio",
            "command": prog,
            "args": args,
            "env": env_map,
        }))?;
        let out = Command::new("claude")
            .args(["mcp", "add-json", "--scope", "user", &name, &spec])
            .output()?;
        if !out.status.success() {
            return Err(ConnError::new("Claude Code registration failed."));
        }
        return Ok(());
    }

    let mut cmd = Command::new("codex");
    cmd.args(["mcp", "add", &name]);
    cmd.args(&cli_env);
    cmd.args(["--", &prog]);
    cmd.args(&args);
    let out = cmd.output()?;
    if !out.status.success() {
        return Err(ConnError::new("Codex registration failed."));
    }
    Ok(())
}

pub async fn ensure_device<F, Fut>(
    host: &str,
    origin: &str,
    id: &str,
    read_code: F,
) -> Result<ConnectionPaths>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<String>>,
{
    if !LOCAL_HOSTS.contains(&host) {
        return Err(ConnError::new("Choose a supported local host"));
    }
    validate_origin(origin)?;
    let loc = connection_paths(id)?;
    ensure_private_dir(&loc.dir)?;
    if let Some(existing) = read_existing(&loc.file)? {
        let data: Value = serde_json::from_str(&existing)?;
        if data.get("origin").and_then(Value::as_str) != Some(origin)
            || data.get("agentId").and_then(Value::as_str) != Some(id)
        {
            return Err(ConnError::new(
                "Existing connection belongs to a different agent",
            ));
        }
        let token = data
            .get("token")
            .and_then(Value::as_str)
            .ok_or_else(|| ConnError::new("Invalid agent credential file"))?;
        let api = ApiClient::new(origin, Some(token.to_string()))?;
        match api.get("/connector/delegation").await {
            Ok(_) => {}
            Err(err) if err.status == Some(401) => {
                return Err(ConnError::new(
                    "This connection was disconnected. Create a fresh connection in PocketVegas.",
                ));
            }
            Err(err) => return Err(err),
        }
    } else {
        let code = read_code().await?;
        link_device(origin, &code, &loc.file, Some(id), Some(host)).await?;
    }
    Ok(loc)
}

#[derive(Debug, Clone, Default)]
pub struct SetupOptions {
    pub defaults: bool,
    pub calendar: Option<String>,
    pub time_zone: Option<String>,
    pub install_daemon: Option<bool>,
}

fn host_restart_instruction(host: &str) -> &'static str {
    match host {
        "claude-desktop" => {
            "Quit Claude Desktop completely (Cmd+Q), reopen it, then ask: Am I connected to PocketVegas?"
        }
        "claude-code" => {
            "Open a new Claude Code terminal session, then ask: Am I connected to PocketVegas?"
        }
        "codex" => "Reopen Codex, then ask: Am I connected to PocketVegas?",
        "antigravity" => "Reopen Google Antigravity, then ask: Am I connected to PocketVegas?",
        "cursor" => {
            "Reload Cursor (or open Settings → Tools & MCP to confirm pocketvegas is enabled), then ask: Am I connected to PocketVegas?"
        }
        "windsurf" => {
            "Restart Windsurf (or refresh MCP servers in Cascade settings), then ask: Am I connected to PocketVegas?"
        }
        "vscode" => {
            "Run “Developer: Reload Window” (or restart VS Code), then ask Copilot: Am I connected to PocketVegas?"
        }
        "gemini-cli" => {
            "Start a new Gemini CLI session so it reads ~/.gemini/settings.json, then ask: Am I connected to PocketVegas?"
        }
        "generic" => {
            "Paste the MCP config snippet above into your agent’s MCP settings, reload the app, then ask: Am I connected to PocketVegas?"
        }
        _ => "Restart or reopen your agent app, then ask: Am I connected to PocketVegas?",
    }
}

fn prompt_tty(label: &str, default: &str) -> Result<String> {
    if default.is_empty() {
        print!("{label}: ");
    } else {
        print!("{label} [{default}]: ");
    }
    io::stdout().flush()?;
    let mut line = String::new();
    let n = io::stdin().lock().read_line(&mut line)?;
    if n == 0 {
        return Ok(default.to_string());
    }
    let trimmed = line.trim();
    if trimmed.is_empty() {
        Ok(default.to_string())
    } else {
        Ok(trimmed.to_string())
    }
}

pub async fn setup<F, Fut>(
    host: &str,
    origin: &str,
    id: &str,
    source_binary: &Path,
    read_code: F,
) -> Result<()>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<String>>,
{
    setup_with_options(
        host,
        origin,
        id,
        source_binary,
        SetupOptions {
            defaults: true,
            ..Default::default()
        },
        read_code,
    )
    .await
}

pub async fn setup_with_options<F, Fut>(
    host: &str,
    origin: &str,
    id: &str,
    source_binary: &Path,
    options: SetupOptions,
    read_code: F,
) -> Result<()>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<String>>,
{
    let loc = ensure_device(host, origin, id, read_code).await?;
    let bytes = fs::read(source_binary)?;
    save_atomic(&loc.program, &bytes, 0o700)?;
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("xattr")
            .args(["-d", "com.apple.quarantine"])
            .arg(&loc.program)
            .output();
    }
    if let Err(err) = register_host(host, id, &loc) {
        return Err(ConnError::new(format!(
            "Paired. Open or install {host} and rerun the same setup command. {}",
            err.message
        )));
    }

    let interactive = !options.defaults && io::stdin().is_terminal() && io::stdout().is_terminal();
    let api = agent_api(&loc.file)?;
    let meetings = MeetingHost::new(api, loc.file.clone(), None);
    let meeting_profile_path = append_extension_path(&loc.file, ".meetings").join("profile.json");

    let mut availability_summary = String::from("already configured");
    let mut daemon_summary = String::from("skipped (run `pocketvegas daemon install` anytime)");

    let configure_calendar = options.calendar.is_some() || !meeting_profile_path.exists();
    if configure_calendar {
        let detected_tz = options
            .time_zone
            .clone()
            .unwrap_or_else(detect_local_timezone);
        let chosen_mode = if let Some(ref c) = options.calendar {
            c.clone()
        } else if interactive {
            println!();
            let tz = prompt_tty("Time zone (IANA)", &detected_tz)?;
            println!("Availability & calendar integration:");
            println!(
                "  1) Original agent (Recommended — uses your agent’s own tools & chat, no passwords)"
            );
            if cfg!(target_os = "macos") {
                println!(
                    "  2) macOS Calendar (local free/busy check only; event titles never leave your Mac)"
                );
                println!("  3) Google Calendar (read-only free/busy via OAuth 2.0 + PKCE)");
                println!("  4) CalDAV (iCloud, Fastmail, Nextcloud, or custom HTTPS)");
            } else {
                println!("  2) Google Calendar (read-only free/busy via OAuth 2.0 + PKCE)");
                println!("  3) CalDAV (iCloud, Fastmail, Nextcloud, or custom HTTPS)");
            }
            let choice_str = prompt_tty("Choose", "1")?;
            let mode = match (cfg!(target_os = "macos"), choice_str.trim()) {
                (true, "2") | (_, "macos-calendar") => "macos-calendar",
                (true, "3") | (false, "2") | (_, "google-calendar") => "google-calendar",
                (true, "4") | (false, "3") | (_, "caldav") => "caldav",
                _ => "agent",
            };
            if mode == "caldav" {
                match run_init_calendar(&loc.file, &loc.program).await {
                    Ok(_) => availability_summary = "caldav".to_string(),
                    Err(err) => {
                        eprintln!(
                            "CalDAV setup skipped ({}); falling back to agent mode.",
                            err.message
                        );
                        if let Ok(res) = meetings
                            .configure_mode("agent", Some(&tz), None, None)
                            .await
                        {
                            let t = res["timeZone"].as_str().unwrap_or(&tz);
                            availability_summary = format!("agent (timeZone: {t})");
                        }
                    }
                }
                String::new()
            } else if mode == "google-calendar" {
                match run_init_google_calendar(&loc.file, None, None, None, Some(&tz)).await {
                    Ok(_) => availability_summary = format!("google-calendar (timeZone: {tz})"),
                    Err(err) => {
                        eprintln!(
                            "Google Calendar setup skipped ({}); falling back to agent mode.",
                            err.message
                        );
                        if let Ok(res) = meetings
                            .configure_mode("agent", Some(&tz), None, None)
                            .await
                        {
                            let t = res["timeZone"].as_str().unwrap_or(&tz);
                            availability_summary = format!("agent (timeZone: {t})");
                        }
                    }
                }
                String::new()
            } else {
                match meetings.configure_mode(mode, Some(&tz), None, None).await {
                    Ok(res) => {
                        let m = res["mode"].as_str().unwrap_or(mode);
                        let t = res["timeZone"].as_str().unwrap_or(&tz);
                        availability_summary = format!("{m} (timeZone: {t})");
                    }
                    Err(err) => {
                        availability_summary = format!("deferred ({})", err.message);
                    }
                }
                String::new()
            }
        } else {
            "agent".to_string()
        };

        if !chosen_mode.is_empty() {
            if chosen_mode == "caldav" {
                match run_init_calendar(&loc.file, &loc.program).await {
                    Ok(_) => availability_summary = "caldav".to_string(),
                    Err(err) => {
                        eprintln!(
                            "CalDAV setup skipped ({}); falling back to agent mode.",
                            err.message
                        );
                        match meetings
                            .configure_mode("agent", Some(&detected_tz), None, None)
                            .await
                        {
                            Ok(res) => {
                                let t = res["timeZone"].as_str().unwrap_or(&detected_tz);
                                availability_summary =
                                    format!("agent (fallback after CalDAV error; timeZone: {t})");
                            }
                            Err(fb_err) => {
                                availability_summary = format!("deferred ({})", fb_err.message);
                            }
                        }
                    }
                }
            } else if chosen_mode == "google-calendar" {
                match run_init_google_calendar(&loc.file, None, None, None, Some(&detected_tz))
                    .await
                {
                    Ok(_) => {
                        availability_summary = format!("google-calendar (timeZone: {detected_tz})");
                    }
                    Err(err) => {
                        eprintln!(
                            "Google Calendar setup skipped ({}); falling back to agent mode.",
                            err.message
                        );
                        match meetings
                            .configure_mode("agent", Some(&detected_tz), None, None)
                            .await
                        {
                            Ok(res) => {
                                let t = res["timeZone"].as_str().unwrap_or(&detected_tz);
                                availability_summary = format!(
                                    "agent (fallback after Google Calendar error; timeZone: {t})"
                                );
                            }
                            Err(fb_err) => {
                                availability_summary = format!("deferred ({})", fb_err.message);
                            }
                        }
                    }
                }
            } else {
                match meetings
                    .configure_mode(&chosen_mode, Some(&detected_tz), None, None)
                    .await
                {
                    Ok(res) => {
                        let m = res["mode"].as_str().unwrap_or(&chosen_mode);
                        let t = res["timeZone"].as_str().unwrap_or(&detected_tz);
                        availability_summary = format!("{m} (timeZone: {t})");
                    }
                    Err(err) => {
                        availability_summary = format!("deferred ({})", err.message);
                    }
                }
            }
        }
    } else if let Ok(Some(v)) = crate::private_record::get_private::<Value>(&meeting_profile_path) {
        let m = v.get("mode").and_then(Value::as_str).unwrap_or("command");
        let t = v.get("timeZone").and_then(Value::as_str).unwrap_or("UTC");
        availability_summary = format!("{m} (timeZone: {t})");
    }

    if interactive {
        let delegate_path = append_extension_path(&loc.file, ".delegate.json");
        if !delegate_path.exists() {
            let ans = prompt_tty(
                "Add quick dining/dietary/budget preferences now? [y/N]",
                "N",
            )?;
            if matches!(ans.to_ascii_lowercase().as_str(), "y" | "yes")
                && let Err(err) = run_init_profile(&loc.file)
            {
                eprintln!("Profile setup skipped: {}", err.message);
            }
        }
    }

    let want_daemon = match options.install_daemon {
        Some(v) => v,
        None if interactive => {
            let ans = prompt_tty(
                "Install background service so incoming friend requests work while chat is closed? [Y/n]",
                "Y",
            )?;
            !matches!(ans.to_ascii_lowercase().as_str(), "n" | "no")
        }
        None => false,
    };
    if want_daemon {
        match install_daemon(&loc.file, &loc.program) {
            Ok(_) => daemon_summary = "installed and running".to_string(),
            Err(err) => daemon_summary = format!("skipped ({})", err.message),
        }
    }

    println!();
    println!("PocketVegas setup complete:");
    println!("  [OK] Credentials (mode 0600): {}", loc.file.display());
    if host == "generic" {
        println!(
            "  [OK] Paired for generic MCP host (paste the mcpServers JSON below into your host)"
        );
    } else {
        println!("  [OK] MCP server registered automatically for {host} (no manual config needed)");
    }
    println!("  [OK] Availability & meeting key: {availability_summary}");
    println!("  [OK] Background service: {daemon_summary}");
    if host == "generic" {
        let snippet = serde_json::to_string_pretty(&mcp_config_snippet(host, id, &loc))?;
        println!();
        println!("MCP server config (paste into your host):");
        println!("{snippet}");
    }
    println!();
    println!("Next: {}", host_restart_instruction(host));
    Ok(())
}

/// Build the downloadable native connector artifact (`pocketvegas`) and
/// Claude Desktop Extension bundle (`pocketvegas.mcpb`).
pub fn build_mcpb(binary_path: &Path, output_dir: &Path) -> Result<()> {
    fs::create_dir_all(output_dir)?;
    let bin_bytes = fs::read(binary_path)?;

    let out_bin = output_dir.join("pocketvegas");
    fs::write(&out_bin, &bin_bytes)?;
    fs::set_permissions(&out_bin, fs::Permissions::from_mode(0o755))?;

    let manifest = json!({
        "manifest_version": "0.3",
        "name": "pocketvegas",
        "display_name": "PocketVegas",
        "version": "0.2.0",
        "description": "Connect your personal agent to PocketVegas.",
        "author": { "name": "PocketVegas" },
        "server": {
            "type": "binary",
            "entry_point": "pocketvegas",
            "mcp_config": {
                "command": "${__dirname}/pocketvegas",
                "args": ["desktop-extension"],
                "env": {
                    "PV_ORIGIN": "${user_config.origin}",
                    "PV_AGENT_ID": "${user_config.agent_id}",
                    "PV_PAIRING_CODE": "${user_config.pairing_code}"
                }
            }
        },
        "user_config": {
            "origin": {
                "type": "string",
                "title": "PocketVegas service URL",
                "description": "Use the origin shown in your console.",
                "required": true
            },
            "agent_id": {
                "type": "string",
                "title": "Agent ID",
                "description": "Copy the agent ID from your setup screen.",
                "required": true
            },
            "pairing_code": {
                "type": "string",
                "title": "One-time pairing code",
                "description": "Enter in this secure field.",
                "sensitive": true,
                "required": true
            }
        }
    });
    let manifest_bytes = serde_json::to_vec(&manifest)?;

    let mcpb_path = output_dir.join("pocketvegas.mcpb");
    let file = fs::File::create(&mcpb_path)?;
    let mut zip = ZipWriter::new(file);
    let ts = ZipDateTime::from_date_and_time(2000, 1, 1, 0, 0, 0)
        .map_err(|e| ConnError::new(e.to_string()))?;

    let manifest_opts = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .last_modified_time(ts)
        .unix_permissions(0o644);
    zip.start_file("manifest.json", manifest_opts)
        .map_err(|e| ConnError::new(e.to_string()))?;
    zip.write_all(&manifest_bytes)?;

    let bin_opts = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .last_modified_time(ts)
        .unix_permissions(0o755);
    zip.start_file("pocketvegas", bin_opts)
        .map_err(|e| ConnError::new(e.to_string()))?;
    zip.write_all(&bin_bytes)?;

    zip.finish().map_err(|e| ConnError::new(e.to_string()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_cred(path: &Path, agent_id: &str, mode: u32) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let body = json!({
            "origin": "http://127.0.0.1:4410",
            "agentId": agent_id,
            "token": "0123456789abcdef0123456789abcdef0123456789a"
        });
        fs::write(path, serde_json::to_vec(&body).unwrap()).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn discover_default_agent_file_prefers_connections_and_falls_back_to_legacy() {
        let home = std::env::temp_dir().join(format!("pv-disc-{}", Uuid::new_v4()));
        fs::create_dir_all(&home).unwrap();

        // 1. Empty home -> points to legacy path, all_connections empty
        let empty = discover_default_agent_file_in(&home);
        assert_eq!(empty.selected, legacy_agent_file_in(&home));
        assert!(empty.all_connections.is_empty());

        // 2. Legacy agent.json only -> falls back cleanly
        let legacy = legacy_agent_file_in(&home);
        write_cred(&legacy, "00000000-0000-4000-8000-000000000001", 0o600);
        let leg = discover_default_agent_file_in(&home);
        assert_eq!(leg.selected, legacy);
        assert_eq!(leg.all_connections, vec![legacy.clone()]);

        // 3. Single connection under connections/<id>/agent.json takes precedence over legacy
        let id1 = "11111111-1111-4111-8111-111111111111";
        let conn1 = home
            .join(".config/pocketvegas/connections")
            .join(id1)
            .join("agent.json");
        write_cred(&conn1, id1, 0o600);
        let one = discover_default_agent_file_in(&home);
        assert_eq!(one.selected, conn1);
        assert_eq!(one.all_connections, vec![conn1.clone()]);

        // 4. Second connection with bad permissions ranks behind valid 0600 connection
        let id2 = "22222222-2222-4222-8222-222222222222";
        let conn2 = home
            .join(".config/pocketvegas/connections")
            .join(id2)
            .join("agent.json");
        write_cred(&conn2, id2, 0o644);
        let two = discover_default_agent_file_in(&home);
        assert_eq!(two.selected, conn1);
        assert_eq!(two.all_connections, vec![conn1, conn2]);

        let _ = fs::remove_dir_all(&home);
    }
}
