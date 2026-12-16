use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::client::{agent_api, read_agent_credentials};
use crate::conversation::list_local_scoped_receipts;
use crate::error::{ConnError, Result};
use crate::setup::{ListedConnection, is_valid_agent_uuid, list_paired_connections};

#[derive(Debug, Clone, Default)]
pub struct ReceiptsOptions {
    pub friend: Option<String>,
    pub limit: Option<usize>,
    pub target: Option<String>,
}

fn clean_text(s: &str) -> String {
    s.replace('—', "-")
}

fn resolve_explicit_target(
    arg: &str,
    listed: Vec<ListedConnection>,
) -> Result<Vec<ListedConnection>> {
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

fn resolve_receipt_targets(target: Option<&str>) -> Result<Vec<ListedConnection>> {
    let listed = list_paired_connections()?;
    if let Some(arg) = target {
        return resolve_explicit_target(arg, listed);
    }
    if let Ok(env_file) = std::env::var("PV_AGENT_FILE")
        && !env_file.is_empty()
    {
        return resolve_explicit_target(&env_file, listed);
    }
    Ok(listed)
}

fn normalize_friend_filter(raw: Option<&str>) -> Result<Option<(String, bool, String)>> {
    let Some(value) = raw else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(ConnError::new(
            "--friend requires a non-empty handle or name",
        ));
    }
    let has_at = trimmed.starts_with('@');
    let needle = trimmed.trim_start_matches('@').trim().to_ascii_lowercase();
    if needle.is_empty() {
        return Err(ConnError::new(
            "--friend requires a non-empty handle or name",
        ));
    }
    Ok(Some((trimmed.to_string(), has_at, needle)))
}

fn receipt_matches_friend(
    friend_name: &str,
    friend_handle: Option<&str>,
    has_at: bool,
    needle: &str,
) -> bool {
    let handle_match = friend_handle.is_some_and(|h| h.to_ascii_lowercase() == needle);
    if has_at {
        handle_match || (friend_handle.is_none() && friend_name.to_ascii_lowercase() == needle)
    } else {
        handle_match || friend_name.to_ascii_lowercase().contains(needle)
    }
}

async fn fetch_friend_handles(api: &crate::client::ApiClient) -> HashMap<String, String> {
    let mut by_name = HashMap::new();
    let Ok(val) = api.get("/friends").await else {
        return by_name;
    };
    let Some(items) = val.as_array() else {
        return by_name;
    };
    for item in items {
        let Some(peer) = item.get("peer") else {
            continue;
        };
        let Some(name) = peer.get("name").and_then(Value::as_str) else {
            continue;
        };
        let Some(handle) = peer.get("handle").and_then(Value::as_str) else {
            continue;
        };
        if !name.is_empty() && !handle.is_empty() {
            by_name.insert(name.to_ascii_lowercase(), handle.to_string());
        }
    }
    by_name
}

pub async fn run_receipts(opts: ReceiptsOptions) -> Result<Value> {
    let filter = normalize_friend_filter(opts.friend.as_deref())?;
    if let Some(limit) = opts.limit
        && limit == 0
    {
        return Err(ConnError::new("--limit must be a positive integer"));
    }

    let targets = resolve_receipt_targets(opts.target.as_deref())?;
    let mut connections_meta = Vec::with_capacity(targets.len());
    let mut all_receipts: Vec<Value> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();

    for conn in &targets {
        let path = Path::new(&conn.path);
        let mut conn_receipt_count: usize = 0;
        let mut conn_error: Option<String> = None;

        match agent_api(path) {
            Ok(api) => match api.get("/receipts").await {
                Ok(val) => {
                    let handle_map = fetch_friend_handles(&api).await;
                    let mut rows = val.as_array().cloned().unwrap_or_default();
                    if let Ok(scoped) = list_local_scoped_receipts(&api, path).await {
                        rows.extend(scoped);
                    }
                    for row in rows {
                        let id = row
                            .get("id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        if id.is_empty() || !seen_ids.insert(id.clone()) {
                            continue;
                        }
                        let friend =
                            clean_text(row.get("friend").and_then(Value::as_str).unwrap_or(""));
                        let friend_handle = handle_map.get(&friend.to_ascii_lowercase()).cloned();
                        let proposal = row
                            .get("proposal")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let option = row.get("option").and_then(Value::as_i64);
                        let outcome =
                            clean_text(row.get("outcome").and_then(Value::as_str).unwrap_or(""));

                        if let Some((_, has_at, ref needle)) = filter
                            && !receipt_matches_friend(
                                &friend,
                                friend_handle.as_deref(),
                                has_at,
                                needle,
                            )
                        {
                            continue;
                        }

                        conn_receipt_count += 1;
                        all_receipts.push(json!({
                            "id": id,
                            "friend": friend,
                            "friendHandle": friend_handle,
                            "proposal": proposal,
                            "option": option,
                            "outcome": outcome,
                            "agentId": conn.agent_id,
                            "host": conn.host,
                        }));
                    }
                }
                Err(e) => {
                    conn_error = Some(clean_text(&e.message));
                }
            },
            Err(e) => {
                conn_error = Some(clean_text(&e.message));
            }
        }

        connections_meta.push(json!({
            "agentId": conn.agent_id,
            "host": conn.host,
            "origin": conn.origin,
            "path": conn.path,
            "isDefault": conn.is_default,
            "receiptCount": conn_receipt_count,
            "error": conn_error,
        }));
    }

    let total_matched = all_receipts.len();
    if let Some(limit) = opts.limit {
        all_receipts.truncate(limit);
    }

    Ok(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "count": all_receipts.len(),
        "totalMatched": total_matched,
        "limit": opts.limit,
        "friendFilter": filter.map(|(display, _, _)| display),
        "connections": connections_meta,
        "receipts": all_receipts,
    }))
}

pub fn format_receipts_report(report: &Value) -> String {
    let connections = report
        .get("connections")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if connections.is_empty() {
        return "No paired PocketVegas connections found. Run `pocketvegas setup <HOST> <ORIGIN> <AGENT_ID>` to pair one.".to_string();
    }

    let ver = report.get("version").and_then(Value::as_str).unwrap_or("?");
    let receipts = report
        .get("receipts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let total_matched = report
        .get("totalMatched")
        .and_then(Value::as_u64)
        .unwrap_or(receipts.len() as u64) as usize;
    let friend_filter = report.get("friendFilter").and_then(Value::as_str);

    let count_phrase = if receipts.len() < total_matched {
        format!(
            "showing {} of {} released receipts",
            receipts.len(),
            total_matched
        )
    } else {
        let noun = if receipts.len() == 1 {
            "receipt"
        } else {
            "receipts"
        };
        format!("{} released {noun}", receipts.len())
    };
    let filter_suffix = match friend_filter {
        Some(f) => format!(" (filter: {f})"),
        None => String::new(),
    };

    let mut lines = Vec::new();
    lines.push(format!(
        "PocketVegas Receipts (v{ver}) - {count_phrase}{filter_suffix}"
    ));

    let multi_conn = connections.len() > 1;

    if receipts.is_empty() {
        lines.push(String::new());
        if let Some(f) = friend_filter {
            lines.push(format!("No released receipts matched friend \"{f}\"."));
        } else {
            lines.push("No released receipts found.".to_string());
        }
    } else {
        for (idx, item) in receipts.iter().enumerate() {
            lines.push(String::new());
            let id = item.get("id").and_then(Value::as_str).unwrap_or("?");
            let friend = item.get("friend").and_then(Value::as_str).unwrap_or("?");
            let friend_handle = item.get("friendHandle").and_then(Value::as_str);
            let proposal = item.get("proposal").and_then(Value::as_str).unwrap_or("?");
            let outcome = item.get("outcome").and_then(Value::as_str).unwrap_or("?");
            let option_display = match item.get("option").and_then(Value::as_i64) {
                Some(n) => n.to_string(),
                None => "none".to_string(),
            };
            let friend_display = match friend_handle {
                Some(h) if !h.is_empty() => format!("{friend} (@{h})"),
                _ => friend.to_string(),
            };
            let headline_opt = match item.get("option").and_then(Value::as_i64) {
                Some(n) => format!(" (option {n})"),
                None => String::new(),
            };
            lines.push(format!(
                "{}. {outcome}{headline_opt} - {friend_display}",
                idx + 1
            ));
            lines.push(format!("   Outcome:    {outcome}"));
            lines.push(format!("   Option:     {option_display}"));
            lines.push(format!("   Friend:     {friend_display}"));
            lines.push(format!("   Proposal:   {proposal}"));
            lines.push(format!("   Receipt ID: {id}"));
            if multi_conn {
                let aid = item.get("agentId").and_then(Value::as_str).unwrap_or("?");
                let host = item
                    .get("host")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                lines.push(format!("   Agent:      {aid} ({host})"));
            }
        }
    }

    let warnings: Vec<String> = connections
        .iter()
        .filter_map(|c| {
            let err = c.get("error").and_then(Value::as_str)?;
            let aid = c.get("agentId").and_then(Value::as_str).unwrap_or("?");
            let host = c.get("host").and_then(Value::as_str).unwrap_or("unknown");
            Some(format!("  - {aid} ({host}): {err}"))
        })
        .collect();
    if !warnings.is_empty() {
        lines.push(String::new());
        lines.push("Warnings:".to_string());
        lines.extend(warnings);
    }

    lines.join("\n")
}
