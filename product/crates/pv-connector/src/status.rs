use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::client::{agent_api, read_agent_credentials};
use crate::daemon::daemon_status;
use crate::error::{ConnError, Result};
use crate::private_record::append_extension_path;
use crate::setup::{ListedConnection, is_valid_agent_uuid, list_paired_connections};

fn clean_text(s: &str) -> String {
    s.replace('—', "-")
}

fn inspect_local_receiving(agent_file: &Path) -> Value {
    let meetings_chat = append_extension_path(agent_file, ".meetings")
        .join("receiving-chat.json")
        .is_file();
    let friend_chats = agent_file
        .parent()
        .map(|dir| dir.join("receiving"))
        .and_then(|dir| fs::read_dir(dir).ok())
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("json"))
                .count()
        })
        .unwrap_or(0);
    json!({
        "configured": meetings_chat || friend_chats > 0,
        "meetingsChat": meetings_chat,
        "friendChats": friend_chats,
    })
}

fn resolve_status_targets(target: Option<&str>) -> Result<Vec<ListedConnection>> {
    let listed = list_paired_connections()?;
    let Some(arg) = target else {
        return Ok(listed);
    };

    if is_valid_agent_uuid(arg) {
        if let Some(found) = listed.into_iter().find(|c| c.agent_id == arg) {
            return Ok(vec![found]);
        }
        return Err(ConnError::new(format!(
            "No paired connection found for agent ID {arg}"
        )));
    }

    let pb = PathBuf::from(arg);
    let resolved = if pb.is_absolute() {
        pb
    } else {
        std::env::current_dir()?.join(pb)
    };
    let canonical = fs::canonicalize(&resolved).ok();

    if let Some(found) = listed.into_iter().find(|c| {
        let listed_path = PathBuf::from(&c.path);
        listed_path == resolved
            || canonical
                .as_ref()
                .is_some_and(|canon| fs::canonicalize(&listed_path).ok().as_ref() == Some(canon))
    }) {
        return Ok(vec![found]);
    }

    if !resolved.exists() {
        return Err(ConnError::new(format!(
            "Connection file not found: {}",
            resolved.display()
        )));
    }
    if resolved.is_dir() {
        return Err(ConnError::new(format!(
            "Expected a connection file path, not a directory: {}",
            resolved.display()
        )));
    }

    let creds = read_agent_credentials(&resolved)?;
    Ok(vec![ListedConnection {
        agent_id: creds.agent_id,
        host: creds.host,
        origin: creds.origin,
        path: resolved.display().to_string(),
        is_default: false,
    }])
}

async fn inspect_single_connection(conn: &ListedConnection) -> Value {
    let path = Path::new(&conn.path);
    let receiving = inspect_local_receiving(path);
    let daemon = daemon_status(path).unwrap_or_else(|_| {
        json!({
            "service": null,
            "installed": false,
            "running": false,
            "unitPath": null,
        })
    });

    let mut name: Option<String> = None;
    let mut handle: Option<String> = None;
    let mut host = conn.host.clone();
    let mut connected = false;
    let mut verified_at: Option<String> = None;
    let mut practice_action: Value = Value::Null;
    let mut friend_action: Value = Value::Null;
    let mut error: Option<String> = None;

    match agent_api(path) {
        Ok(api) => match api.get("/connector/status-readonly").await {
            Ok(st) => {
                connected = st.get("connected").and_then(Value::as_bool).unwrap_or(true);
                name = st.get("name").and_then(Value::as_str).map(str::to_string);
                handle = st.get("handle").and_then(Value::as_str).map(str::to_string);
                if let Some(h) = st.get("host").and_then(Value::as_str) {
                    host = Some(h.to_string());
                }
                verified_at = st
                    .get("verifiedAt")
                    .and_then(Value::as_str)
                    .map(str::to_string);

                if let Ok(step) = api.get("/connector/next-action/practice").await {
                    practice_action = step;
                }
                if let Ok(step) = api.get("/connector/next-action/friend").await {
                    friend_action = step;
                }
            }
            Err(e) => {
                error = Some(clean_text(&e.message));
            }
        },
        Err(e) => {
            error = Some(clean_text(&e.message));
        }
    }

    json!({
        "agentId": conn.agent_id,
        "name": name,
        "handle": handle,
        "host": host,
        "origin": conn.origin,
        "path": conn.path,
        "isDefault": conn.is_default,
        "connected": connected,
        "verified": verified_at.is_some(),
        "verifiedAt": verified_at,
        "receiving": receiving,
        "daemon": daemon,
        "nextAction": {
            "practice": practice_action,
            "friend": friend_action,
        },
        "error": error,
    })
}

pub async fn run_status(target: Option<&str>) -> Result<Value> {
    let targets = resolve_status_targets(target)?;
    let mut connections = Vec::with_capacity(targets.len());
    for conn in &targets {
        connections.push(inspect_single_connection(conn).await);
    }
    Ok(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "count": connections.len(),
        "connections": connections,
    }))
}

fn summarize_next_action(step: &Value) -> String {
    if step.is_null() {
        return "unavailable".to_string();
    }
    let title = clean_text(
        step.get("title")
            .and_then(Value::as_str)
            .unwrap_or("Next action"),
    );
    let detail = clean_text(step.get("detail").and_then(Value::as_str).unwrap_or(""));
    if detail.is_empty() {
        title
    } else {
        format!("{title} - {detail}")
    }
}

pub fn format_status_report(report: &Value) -> String {
    let connections = report
        .get("connections")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if connections.is_empty() {
        return "No paired PocketVegas connections found. Run `pocketvegas setup <HOST> <ORIGIN> <AGENT_ID>` to pair one.".to_string();
    }

    let ver = report.get("version").and_then(Value::as_str).unwrap_or("?");
    let noun = if connections.len() == 1 {
        "connection"
    } else {
        "connections"
    };
    let mut lines = Vec::new();
    lines.push(format!(
        "PocketVegas Status (v{ver}) - {} paired {noun}",
        connections.len()
    ));

    for (idx, item) in connections.iter().enumerate() {
        lines.push(String::new());
        let agent_id = item.get("agentId").and_then(Value::as_str).unwrap_or("?");
        let name = item.get("name").and_then(Value::as_str).unwrap_or(agent_id);
        let host = item
            .get("host")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let default_marker = if item
            .get("isDefault")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            " [default]"
        } else {
            ""
        };
        lines.push(format!(
            "{}. {} ({}){}",
            idx + 1,
            name,
            host,
            default_marker
        ));
        lines.push(format!("   Agent ID:  {agent_id}"));
        if let Some(handle) = item.get("handle").and_then(Value::as_str) {
            lines.push(format!("   Handle:    @{handle}"));
        }
        if let Some(origin) = item.get("origin").and_then(Value::as_str) {
            lines.push(format!("   Origin:    {origin}"));
        }

        let connected = item
            .get("connected")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let verified_at = item.get("verifiedAt").and_then(Value::as_str);
        let server_line = if connected {
            match verified_at {
                Some(ts) => format!("connected (verified {ts})"),
                None => "connected (unverified)".to_string(),
            }
        } else {
            let err = item
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("unreachable");
            format!("offline ({err})")
        };
        lines.push(format!("   Server:    {server_line}"));

        let rec = &item["receiving"];
        let rec_configured = rec
            .get("configured")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let rec_line = if rec_configured {
            let mtg = if rec
                .get("meetingsChat")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                "yes"
            } else {
                "no"
            };
            let friends = rec.get("friendChats").and_then(Value::as_u64).unwrap_or(0);
            format!("configured (meetings={mtg}, friend_chats={friends})")
        } else {
            "not configured".to_string()
        };
        lines.push(format!("   Receiving: {rec_line}"));

        let d = &item["daemon"];
        let d_installed = d.get("installed").and_then(Value::as_bool).unwrap_or(false);
        let d_running = d.get("running").and_then(Value::as_bool).unwrap_or(false);
        let daemon_line = if d_installed && d_running {
            "running"
        } else if d_installed {
            "installed (stopped)"
        } else {
            "not installed"
        };
        lines.push(format!("   Daemon:    {daemon_line}"));

        let practice = summarize_next_action(&item["nextAction"]["practice"]);
        let friend = summarize_next_action(&item["nextAction"]["friend"]);
        lines.push(format!("   Practice:  {practice}"));
        lines.push(format!("   Friend:    {friend}"));
    }

    lines.join("\n")
}
