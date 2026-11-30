use std::collections::BTreeSet;

use chrono::Utc;
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{
    bool_val, current_revision, fields, i32_range, is_profile_key, is_token43, parse_uuid, uuid_str,
};
use pv_core::model_provider::Notice;
use pv_core::readiness::agent_host_capabilities;
use pv_core::types::Actor;
use pv_db::map_db_err;
use serde_json::{Value, json};
use tokio_postgres::Client;
use uuid::Uuid;

pub async fn friend_profile(
    db: &Client,
    actor: &Actor,
    method: &str,
    friend_id: &str,
    body: &Value,
    fields_only: bool,
) -> Result<Value> {
    let id = parse_uuid(friend_id)?;
    if fields_only {
        let agent = actor
            .agent
            .as_ref()
            .filter(|a| {
                a.token_hash.is_some()
                    && actor.room.is_none()
                    && agent_host_capabilities(&a.host).native_chat
            })
            .ok_or_else(|| Problem::forbidden("paired_connection_required"))?;
        actor.require_scope("access")?;
        ensure(
            agent.access_friend == Some(id) && agent.access_fields.iter().any(|f| f == "profile"),
            403,
            "delegation_limit",
        )?;
    } else {
        actor.owner_only()?;
    }

    let lock = if method == "PUT" { " FOR UPDATE" } else { "" };
    let before = db
        .query_opt(
            &format!(
                "SELECT profile_fields, profile_revision, daily_limit, profile_inherits_default FROM pv.grants g \
                 WHERE friendship=$1 AND owner_id=$2 \
                 AND EXISTS(SELECT FROM pv.friendships f JOIN pv.owners peer \
                   ON peer.id=CASE WHEN f.sender=$2 THEN f.recipient ELSE f.sender END \
                   WHERE f.id=g.friendship AND f.state='accepted' AND peer.practice_for IS NULL){lock}"
            ),
            &[&id, &actor.owner],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::not_found("not_found"))?;

    let prev_fields: Vec<String> = before.get("profile_fields");
    let prev_rev: i32 = before.get("profile_revision");
    let prev_limit: i32 = before.get("daily_limit");
    let prev_inherits: bool = before.get("profile_inherits_default");

    let format_out = |f: Vec<String>, rev: i32, limit: i32, inherits: bool| {
        if fields_only {
            json!({ "fields": f, "revision": rev })
        } else {
            json!({
                "fields": f,
                "revision": rev,
                "dailyLimit": limit,
                "inheritsDefault": inherits,
            })
        }
    };

    if method == "GET" {
        return Ok(format_out(prev_fields, prev_rev, prev_limit, prev_inherits));
    }
    ensure(method == "PUT", 405, "method")?;
    let obj = if fields_only {
        fields(body, &["revision", "fields"], &[])?
    } else {
        fields(
            body,
            &["revision"],
            &["fields", "dailyLimit", "resetToDefaults"],
        )?
    };
    current_revision(prev_rev, obj.get("revision"))?;

    let reset_to_defaults = match obj.get("resetToDefaults") {
        None => false,
        Some(v) => bool_val(Some(v))?,
    };

    if reset_to_defaults && !fields_only {
        let default_fields: Vec<String> = db
            .query_one(
                "SELECT default_profile_fields FROM pv.owners WHERE id=$1 FOR SHARE",
                &[&actor.owner],
            )
            .await
            .map_err(map_db_err)?
            .get("default_profile_fields");
        let new_limit: Option<i32> = match obj.get("dailyLimit") {
            None => None,
            Some(v) => Some(i32_range(Some(v), 1, 256)?),
        };
        if default_fields == prev_fields
            && prev_inherits
            && (new_limit.is_none() || new_limit == Some(prev_limit))
        {
            return Ok(format_out(prev_fields, prev_rev, prev_limit, prev_inherits));
        }
        let updated = db
            .query_one(
                "UPDATE pv.grants SET profile_fields=$3, daily_limit=coalesce($4,daily_limit), \
                 profile_inherits_default=true, profile_revision=profile_revision+1 \
                 WHERE friendship=$1 AND owner_id=$2 \
                 RETURNING profile_fields, profile_revision, daily_limit, profile_inherits_default",
                &[&id, &actor.owner, &default_fields, &new_limit],
            )
            .await
            .map_err(map_db_err)?;
        return Ok(format_out(
            updated.get("profile_fields"),
            updated.get("profile_revision"),
            updated.get("daily_limit"),
            updated.get("profile_inherits_default"),
        ));
    }

    let raw_fields = obj
        .get("fields")
        .and_then(Value::as_array)
        .ok_or_else(Problem::invalid_input)?;
    ensure(raw_fields.len() <= 12, 400, "invalid_input")?;
    let mut set = BTreeSet::new();
    for item in raw_fields {
        let k = item.as_str().ok_or_else(Problem::invalid_input)?;
        ensure(
            is_profile_key(k) && k != "constructor" && k != "prototype",
            400,
            "invalid_input",
        )?;
        ensure(set.insert(k.to_string()), 400, "invalid_input")?;
    }
    let allowed: Vec<String> = set.into_iter().collect();
    let new_limit: Option<i32> = if fields_only {
        None
    } else {
        Some(i32_range(obj.get("dailyLimit"), 1, 256)?)
    };

    if allowed == prev_fields && (fields_only || new_limit == Some(prev_limit)) {
        return Ok(format_out(prev_fields, prev_rev, prev_limit, prev_inherits));
    }
    let next_inherits = if allowed != prev_fields {
        false
    } else {
        prev_inherits
    };

    let updated = db
        .query_one(
            "UPDATE pv.grants SET profile_fields=$3, daily_limit=coalesce($4,daily_limit), \
             profile_inherits_default=$5, profile_revision=profile_revision+1 \
             WHERE friendship=$1 AND owner_id=$2 \
             RETURNING profile_fields, profile_revision, daily_limit, profile_inherits_default",
            &[&id, &actor.owner, &allowed, &new_limit, &next_inherits],
        )
        .await
        .map_err(map_db_err)?;
    Ok(format_out(
        updated.get("profile_fields"),
        updated.get("profile_revision"),
        updated.get("daily_limit"),
        updated.get("profile_inherits_default"),
    ))
}

pub async fn charge_friend(db: &Client, friend: Uuid, recipient: Uuid, limit: i32) -> Result<()> {
    let admitted = db
        .query_opt(
            "INSERT INTO pv.friend_request_usage AS u (friendship,owner_id,usage_day,daily_requests) \
             VALUES ($1,$2,(clock_timestamp() AT TIME ZONE 'UTC')::date,1) \
             ON CONFLICT (friendship,owner_id) DO UPDATE SET usage_day=excluded.usage_day, \
             daily_requests=CASE WHEN u.usage_day=excluded.usage_day THEN u.daily_requests+1 ELSE 1 END \
             WHERE u.usage_day<excluded.usage_day OR (u.usage_day=excluded.usage_day AND u.daily_requests<$3) \
             RETURNING true",
            &[&friend, &recipient, &limit],
        )
        .await
        .map_err(map_db_err)?;
    if admitted.is_none() {
        let now_secs = Utc::now().timestamp().max(0) as u64;
        let retry_after = 86_400 - (now_secs % 86_400);
        return Err(Problem::new(429, "friend_request_limit").with_retry_after(retry_after));
    }
    Ok(())
}

pub async fn profile_handoff(
    db: &Client,
    actor: &Actor,
    method: &str,
    body: &Value,
    notice: &Notice,
) -> Result<Value> {
    let agent = actor
        .agent
        .as_ref()
        .filter(|a| a.token_hash.is_some() && actor.room.is_none())
        .ok_or_else(|| Problem::forbidden("paired_connection_required"))?;
    actor.require_scope("requests")?;
    actor.require_scope("receipts")?;

    if method == "GET" {
        let rows = db
            .query(
                "SELECT d.request_id AS id, d.friendship AS friend, d.side, d.fields, d.public_key \
                 FROM pv.delegate_seats d JOIN pv.room_jobs j USING(request_id) \
                 JOIN pv.grants g ON (g.friendship,g.owner_id)=(d.friendship,d.owner_id) \
                 WHERE d.agent=$1 AND d.owner_id=$2 AND d.public_key IS NOT NULL AND NOT d.sent \
                 AND g.profile_revision=d.revision AND EXISTS(SELECT FROM pv.conversation_authority(d.request_id,$3)) \
                 ORDER BY d.request_id LIMIT 16",
                &[&agent.id, &actor.owner, &notice.version],
            )
            .await
            .map_err(map_db_err)?;
        let out: Vec<Value> = rows
            .into_iter()
            .map(|r| {
                json!({
                    "id": r.get::<_, Uuid>("id"),
                    "friend": r.get::<_, Uuid>("friend"),
                    "side": r.get::<_, String>("side"),
                    "fields": r.get::<_, Vec<String>>("fields"),
                    "publicKey": r.get::<_, String>("public_key"),
                })
            })
            .collect();
        return Ok(Value::Array(out));
    }

    ensure(method == "POST", 405, "method")?;
    let obj = fields(body, &["id", "side", "publicKey", "envelope"], &[])?;
    let side = obj
        .get("side")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "sender" | "receiver"))
        .ok_or_else(Problem::invalid_input)?;
    let pub_key = obj
        .get("publicKey")
        .and_then(Value::as_str)
        .filter(|s| is_token43(s))
        .ok_or_else(Problem::invalid_input)?;
    let envelope = obj
        .get("envelope")
        .and_then(Value::as_str)
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 7000
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
        .ok_or_else(Problem::invalid_input)?;
    let id = uuid_str(obj.get("id"))?;

    let claimed = db
        .query_opt(
            "UPDATE pv.delegate_seats SET sent=true WHERE request_id=$1 AND side=$2 \
             AND agent=$3 AND owner_id=$4 AND public_key=$5 AND NOT sent \
             AND pv.profile_current($1) AND EXISTS(SELECT FROM pv.conversation_authority($1,$6)) \
             RETURNING side",
            &[
                &id,
                &side,
                &agent.id,
                &actor.owner,
                &pub_key,
                &notice.version,
            ],
        )
        .await
        .map_err(map_db_err)?;
    ensure(claimed.is_some(), 409, "room_closed")?;

    let channel = format!("pv_profile_{}", id.simple());
    let payload =
        serde_json::to_string(&(side, envelope)).map_err(|_| Problem::new(500, "json"))?;
    db.execute("SELECT pg_notify($1,$2)", &[&channel, &payload])
        .await
        .map_err(map_db_err)?;
    Ok(json!({ "forwarded": true }))
}
