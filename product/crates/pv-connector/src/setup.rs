use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{Map, Value, json};
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime as ZipDateTime, ZipWriter};

use crate::chat_identity::CONVERSATION_TOOLS;
use crate::client::{ApiClient, link_device, validate_origin};
use crate::error::{ConnError, Result};
use crate::private_record::{append_extension_path, ensure_private_dir, home_dir};

const LOCAL_HOSTS: &[&str] = &["codex", "claude-code", "claude-desktop", "antigravity"];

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

fn register_config(path: &Path, name: &str, entry: Value) -> Result<()> {
    edit_config(path, |config| {
        let servers = config
            .entry("mcpServers")
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or_else(|| ConnError::new("Invalid mcpServers config"))?;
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
    let prior1: Vec<&str> = CONVERSATION_TOOLS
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
    let loc = ensure_device(host, origin, id, read_code).await?;
    let bytes = fs::read(source_binary)?;
    save_atomic(&loc.program, &bytes, 0o700)?;
    if let Err(err) = register_host(host, id, &loc) {
        return Err(ConnError::new(format!(
            "Paired. Open or install {host} and rerun the same setup command. {}",
            err.message
        )));
    }
    println!(
        "Restart or reopen {host}, then ask: Am I connected to PocketVegas? Use connection_status."
    );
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
