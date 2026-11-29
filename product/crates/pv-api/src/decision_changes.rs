use std::collections::{HashMap, HashSet};

use pv_core::crypto::digest_hex;
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::fields;
use pv_core::model_provider::Notice;
use pv_core::types::{Actor, ReleaseTiming};
use pv_db::map_db_err;
use serde_json::{Value, json};
use tokio_postgres::Client;
use uuid::Uuid;

use crate::requests::requests;

fn is_hex32(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn delta(rows: &[Value], previous: &[String]) -> Value {
    let positions: HashMap<&str, usize> = previous
        .iter()
        .enumerate()
        .map(|(i, t)| (t.as_str(), i))
        .collect();
    let mut changed: Vec<Value> = Vec::new();
    let mut order: Vec<i64> = Vec::with_capacity(rows.len());
    for row in rows {
        let serialized = serde_json::to_string(row).unwrap_or_default();
        let tag = digest_hex(&serialized)[..32].to_string();
        if let Some(&pos) = positions.get(tag.as_str()) {
            order.push(pos as i64);
        } else {
            changed.push(json!({ "tag": tag, "row": row }));
            order.push(-(changed.len() as i64));
        }
    }
    if order.len() == previous.len() && order.iter().enumerate().all(|(i, &p)| p == i as i64) {
        return Value::Null;
    }
    json!({ "order": order, "changed": changed })
}

pub async fn decision_changes(
    db: &Client,
    actor: &Actor,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
) -> Result<Value> {
    let obj = fields(body, &["requests", "receipts"], &[])?;
    let mut prev_map: HashMap<&str, Vec<String>> = HashMap::new();
    for name in ["requests", "receipts"] {
        let arr = obj
            .get(name)
            .and_then(Value::as_array)
            .ok_or_else(Problem::invalid_input)?;
        ensure(arr.len() <= 100, 400, "invalid_input")?;
        let mut tags = Vec::with_capacity(arr.len());
        for t in arr {
            let s = t.as_str().ok_or_else(Problem::invalid_input)?;
            ensure(is_hex32(s), 400, "invalid_input")?;
            tags.push(s.to_string());
        }
        prev_map.insert(name, tags);
    }

    let mut out = serde_json::Map::new();
    for name in ["requests", "receipts"] {
        let val = requests(
            db,
            actor,
            "GET",
            &format!("/{name}"),
            &json!({}),
            timing,
            notice,
        )
        .await?;
        let mut rows = val.as_array().cloned().unwrap_or_default();
        if actor.agent.is_none() && !rows.is_empty() {
            let ids: Vec<Uuid> = rows
                .iter()
                .filter_map(|r| r.get("id").and_then(Value::as_str))
                .filter_map(|s| Uuid::parse_str(s).ok())
                .collect();
            let route_rows = db
                .query(
                    "SELECT request_id FROM pv.meeting_routes WHERE request_id=ANY($1::uuid[])",
                    &[&ids],
                )
                .await
                .map_err(map_db_err)?;
            let meetings: HashSet<String> = route_rows
                .into_iter()
                .map(|r| r.get::<_, Uuid>("request_id").to_string())
                .collect();
            for row in &mut rows {
                if let Some(id_str) = row.get("id").and_then(Value::as_str).map(str::to_string)
                    && meetings.contains(&id_str)
                    && let Some(map) = row.as_object_mut()
                {
                    map.insert("kind".into(), Value::from("meeting"));
                }
            }
        }
        let d = delta(&rows, prev_map.get(name).map(Vec::as_slice).unwrap_or(&[]));
        out.insert(name.to_string(), d);
    }
    Ok(Value::Object(out))
}
