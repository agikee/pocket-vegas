use serde_json::{Value, json};

use crate::client::ApiClient;
use crate::error::{ConnError, Result};

fn find_exact_friend<'a>(name: &str, friends: &'a [Value]) -> Result<&'a Value> {
    let want = name.trim().to_ascii_lowercase();
    let matches: Vec<&Value> = friends
        .iter()
        .filter(|f| {
            f.get("state").and_then(Value::as_str) == Some("accepted")
                && f.get("peer")
                    .and_then(|p| p.get("name"))
                    .and_then(Value::as_str)
                    .map(|n| n.to_ascii_lowercase())
                    == Some(want.clone())
        })
        .collect();
    if matches.len() != 1 {
        return Err(ConnError::new("choose_exact_friend"));
    }
    Ok(matches[0])
}

pub fn interpret(message: &str, friends: &[Value]) -> Result<Value> {
    let trimmed = message
        .trim()
        .trim_end_matches(['.', '!', '?'])
        .replace(['\u{2019}', '\u{2018}'], "'");
    let lower = trimmed.to_ascii_lowercase();

    if matches!(
        lower.as_str(),
        "show friends"
            | "show my friends"
            | "show me friends"
            | "show me my friends"
            | "list friends"
            | "list my friends"
    ) {
        return Ok(json!({ "op": "friends" }));
    }
    if matches!(
        lower.as_str(),
        "show latest receipt"
            | "show my latest receipt"
            | "show me latest receipt"
            | "show me my latest receipt"
            | "get latest receipt"
            | "get my latest receipt"
    ) {
        return Ok(json!({ "op": "receipt" }));
    }
    if let Some(rest) = lower.strip_prefix("what can ")
        && let Some(who) = rest.strip_suffix(" see")
    {
        let start = "what can ".len();
        let end = trimmed.len() - " see".len();
        let raw_name = &trimmed[start..end];
        if !who.is_empty() {
            let f = find_exact_friend(raw_name, friends)?;
            return Ok(json!({ "op": "inspect", "friend": f["id"] }));
        }
    }
    for (prefix, enabled) in [("allow ", true), ("stop ", false)] {
        if lower.starts_with(prefix) {
            for suffix in [" to send requests", " from sending requests"] {
                if lower.ends_with(suffix) && trimmed.len() > prefix.len() + suffix.len() {
                    let raw_name = &trimmed[prefix.len()..trimmed.len() - suffix.len()];
                    let f = find_exact_friend(raw_name, friends)?;
                    return Ok(json!({
                        "op": "grant",
                        "friend": f["id"],
                        "revision": f["outgoing"]["revision"],
                        "field": "invite",
                        "enabled": enabled,
                    }));
                }
            }
        }
    }
    Err(ConnError::new("unknown_command"))
}

pub async fn perform(api: &ApiClient, intent: &Value) -> Result<Value> {
    let op = intent
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| ConnError::new("unknown_command"))?;
    match op {
        "friends" => Ok(json!({ "people": api.get("/friends").await? })),
        "inspect" => {
            let fid = intent
                .get("friend")
                .and_then(Value::as_str)
                .ok_or_else(|| ConnError::new("invalid_intent"))?;
            Ok(json!({ "access": api.get(&format!("/friends/{fid}/access")).await? }))
        }
        "grant" => {
            let fid = intent
                .get("friend")
                .and_then(Value::as_str)
                .ok_or_else(|| ConnError::new("invalid_intent"))?;
            let rev = intent
                .get("revision")
                .and_then(Value::as_i64)
                .ok_or_else(|| ConnError::new("invalid_intent"))?;
            let field = intent
                .get("field")
                .and_then(Value::as_str)
                .ok_or_else(|| ConnError::new("invalid_intent"))?;
            let enabled = intent
                .get("enabled")
                .and_then(Value::as_bool)
                .ok_or_else(|| ConnError::new("invalid_intent"))?;
            let res = api
                .put(
                    &format!("/friends/{fid}/field"),
                    &json!({ "revision": rev, "field": field, "enabled": enabled }),
                )
                .await;
            if let Err(err) = res {
                if err.status != Some(409) {
                    return Err(err);
                }
                let del = api.get("/connector/delegation").await?;
                let target = &del["target"];
                let ok = target.get("id").and_then(Value::as_str) == Some(fid)
                    && target["outgoing"].get("revision").and_then(Value::as_i64) == Some(rev + 1)
                    && target["outgoing"].get(field).and_then(Value::as_bool) == Some(enabled);
                if !ok {
                    return Err(err);
                }
            }
            Ok(json!({ "saved": true }))
        }
        "receipt" => {
            let list = api.get("/receipts").await?;
            let first = list
                .as_array()
                .and_then(|a| a.first())
                .cloned()
                .unwrap_or(Value::Null);
            Ok(json!({ "receipt": first }))
        }
        _ => Err(ConnError::new("unknown_command")),
    }
}
