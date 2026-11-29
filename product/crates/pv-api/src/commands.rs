use chrono::{DateTime, Utc};
use pv_core::crypto::digest_hex;
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{bool_val, choice, fields, i32_positive, parse_uuid, uuid_str};
use pv_core::types::Actor;
use pv_db::map_db_err;
use serde_json::{Value, json};
use tokio_postgres::Client;
use uuid::Uuid;

pub async fn commands(
    db: &Client,
    actor: &Actor,
    method: &str,
    path: &str,
    body: &Value,
) -> Result<Value> {
    if path == "/connector/inbox" && method == "GET" {
        let ag = actor
            .agent
            .as_ref()
            .ok_or_else(|| Problem::forbidden("agent_required"))?;
        let rows = db
            .query(
                "SELECT id, intent FROM pv.commands WHERE agent_id=$1 AND finished_at IS NULL \
                 AND expires_at>clock_timestamp() ORDER BY created_at, id LIMIT 8",
                &[&ag.id],
            )
            .await
            .map_err(map_db_err)?;
        let out: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                json!({
                    "id": r.get::<_, Uuid>("id"),
                    "intent": r.get::<_, Value>("intent"),
                })
            })
            .collect();
        return Ok(Value::Array(out));
    }

    if let Some(id_str) = path.strip_prefix("/connector/inbox/")
        && !id_str.contains('/')
        && method == "PUT"
    {
        let ag = actor
            .agent
            .as_ref()
            .ok_or_else(|| Problem::forbidden("agent_required"))?;
        let obj = fields(body, &["outcome"], &["reference"])?;
        let outcome = choice(
            obj.get("outcome"),
            &["done", "denied", "conflict", "unavailable"],
        )?;
        let reference: Option<Uuid> = match obj.get("reference") {
            None | Some(Value::Null) => None,
            other => Some(uuid_str(other)?),
        };
        let cid = parse_uuid(id_str)?;
        let cmd = db
            .query_opt(
                "SELECT id, finished_at FROM pv.commands WHERE id=$1 AND agent_id=$2 AND expires_at>now() FOR UPDATE",
                &[&cid, &ag.id],
            )
            .await
            .map_err(map_db_err)?
            .ok_or_else(|| Problem::not_found("not_found"))?;
        let finished: Option<DateTime<Utc>> = cmd.get("finished_at");
        if finished.is_none() {
            db.execute(
                "UPDATE pv.commands SET outcome=$2,reference=$3,finished_at=now() WHERE id=$1",
                &[&cid, &outcome, &reference],
            )
            .await
            .map_err(map_db_err)?;
        }
        return Ok(json!({ "acknowledged": true }));
    }

    actor.owner_only()?;
    if path == "/commands" && method == "POST" {
        let obj = fields(body, &["key", "agentId", "intent"], &[])?;
        let id = uuid_str(obj.get("key"))?;
        let agent_id = uuid_str(obj.get("agentId"))?;
        let intent_raw = obj.get("intent").ok_or_else(Problem::invalid_input)?;
        let op = choice(
            intent_raw.as_object().and_then(|m| m.get("op")),
            &["grant", "inspect", "friends", "receipt"],
        )?;
        let iobj = match op {
            "grant" => fields(intent_raw, &["op", "friend", "enabled", "revision"], &[])?,
            "inspect" => fields(intent_raw, &["op", "friend"], &[])?,
            _ => fields(intent_raw, &["op"], &[])?,
        };
        let mut intent_map = serde_json::Map::new();
        intent_map.insert("op".into(), Value::from(op));
        let mut target_friend = None;
        if op == "grant" || op == "inspect" {
            let fid = uuid_str(iobj.get("friend"))?;
            target_friend = Some(fid);
            intent_map.insert("friend".into(), json!(fid));
        }
        if op == "grant" {
            intent_map.insert("field".into(), Value::from("invite"));
            intent_map.insert(
                "enabled".into(),
                Value::from(bool_val(iobj.get("enabled"))?),
            );
            intent_map.insert(
                "revision".into(),
                Value::from(i32_positive(iobj.get("revision"))?),
            );
        }
        let intent_val = Value::Object(intent_map);

        let a = db
            .query_opt(
                "SELECT scopes, access_friend, access_fields FROM pv.agents \
                 WHERE id=$1 AND owner_id=$2 AND token_hash IS NOT NULL AND revoked_at IS NULL FOR SHARE",
                &[&agent_id, &actor.owner],
            )
            .await
            .map_err(map_db_err)?
            .ok_or_else(|| Problem::conflict("connect_agent"))?;

        let fp_json = serde_json::to_string(&(agent_id.to_string(), &intent_val))
            .map_err(|_| Problem::new(500, "json"))?;
        let fingerprint = digest_hex(&fp_json);
        let lock_key = agent_id.to_string();
        db.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,5))",
            &[&lock_key],
        )
        .await
        .map_err(map_db_err)?;

        if let Some(old) = db
            .query_opt(
                "SELECT owner_id, fingerprint FROM pv.commands WHERE id=$1",
                &[&id],
            )
            .await
            .map_err(map_db_err)?
        {
            let old_owner: Uuid = old.get("owner_id");
            let old_fp: String = old.get("fingerprint");
            ensure(
                old_owner == actor.owner && old_fp == fingerprint,
                409,
                "key_conflict",
            )?;
            return Ok(json!({ "id": id }));
        }

        let scopes: Vec<String> = a.get("scopes");
        let access_friend: Option<Uuid> = a.get("access_friend");
        let access_fields: Vec<String> = a.get("access_fields");
        let required = match op {
            "grant" => "access",
            "friends" | "inspect" => "friends",
            _ => "receipts",
        };
        ensure(scopes.iter().any(|s| s == required), 403, "scope_required")?;
        if op == "grant" {
            ensure(
                access_friend == target_friend && access_fields.iter().any(|f| f == "invite"),
                403,
                "delegation_limit",
            )?;
        }
        let full = db
            .query_opt(
                "SELECT 1 FROM pv.commands WHERE agent_id=$1 \
                 AND finished_at IS NULL AND expires_at>now() LIMIT 1 OFFSET 127",
                &[&agent_id],
            )
            .await
            .map_err(map_db_err)?;
        ensure(full.is_none(), 429, "outstanding_command_limit")?;

        let inserted = db
            .query_opt(
                "INSERT INTO pv.commands(id,owner_id,agent_id,intent,fingerprint) \
                 VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id",
                &[&id, &actor.owner, &agent_id, &intent_val, &fingerprint],
            )
            .await
            .map_err(map_db_err)?;
        if inserted.is_none() {
            let replay = db
                .query_one(
                    "SELECT owner_id, fingerprint FROM pv.commands WHERE id=$1",
                    &[&id],
                )
                .await
                .map_err(map_db_err)?;
            let old_owner: Uuid = replay.get("owner_id");
            let old_fp: String = replay.get("fingerprint");
            ensure(
                old_owner == actor.owner && old_fp == fingerprint,
                409,
                "key_conflict",
            )?;
        }
        return Ok(json!({ "id": id }));
    }

    if let Some(id_str) = path.strip_prefix("/commands/")
        && !id_str.contains('/')
        && method == "GET"
    {
        let cid = parse_uuid(id_str)?;
        let c = db
            .query_opt(
                "SELECT id, intent, outcome, reference, expires_at FROM pv.commands WHERE id=$1 AND owner_id=$2",
                &[&cid, &actor.owner],
            )
            .await
            .map_err(map_db_err)?
            .ok_or_else(|| Problem::not_found("not_found"))?;
        let intent: Value = c.get("intent");
        let outcome: Option<String> = c.get("outcome");
        let reference: Option<Uuid> = c.get("reference");
        let expires_at: DateTime<Utc> = c.get("expires_at");
        let computed_outcome = outcome.unwrap_or_else(|| {
            if expires_at < Utc::now() {
                "expired".to_string()
            } else {
                "pending".to_string()
            }
        });
        let mut map = serde_json::Map::new();
        map.insert("id".into(), json!(cid));
        map.insert("operation".into(), intent["op"].clone());
        map.insert("outcome".into(), json!(computed_outcome));
        map.insert("reference".into(), json!(reference));
        if let Some(f) = intent.get("friend") {
            map.insert("friend".into(), f.clone());
        }
        if let Some(f) = intent.get("field") {
            map.insert("field".into(), f.clone());
        }
        if let Some(e) = intent.get("enabled") {
            map.insert("enabled".into(), e.clone());
        }
        return Ok(Value::Object(map));
    }
    Err(Problem::not_found("not_found"))
}
