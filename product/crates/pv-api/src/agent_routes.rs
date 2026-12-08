use pv_core::error::{Problem, Result, ensure};
use pv_core::input::fields;
use pv_core::model_provider::Notice;
use pv_core::types::{Actor, ReleaseTiming};
use pv_db::map_db_err;
use serde_json::{Value, json};
use tokio_postgres::Client;

use crate::delegate_profiles::{friend_profile, profile_handoff};
use crate::directory::{
    agent_next_action, connection_status, connection_status_readonly, delegation, find_person,
    friends, resolve_friend,
};
use crate::meetings::meetings;
use crate::requests::requests;

pub async fn agent_route(
    db: &Client,
    actor: &Actor,
    method: &str,
    path: &str,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
) -> Result<Value> {
    if path == "/connector/next-action/practice" && method == "GET" {
        return agent_next_action(db, actor, "practice", false, notice).await;
    }
    if path == "/connector/next-action/protected-friend" && method == "GET" {
        return agent_next_action(db, actor, "friend", true, notice).await;
    }
    if path == "/connector/next-action/friend" && method == "GET" {
        return agent_next_action(db, actor, "friend", false, notice).await;
    }
    if path == "/connector/status" && method == "GET" {
        return connection_status(db, actor).await;
    }
    if path == "/connector/status-readonly" && method == "GET" {
        return connection_status_readonly(db, actor).await;
    }
    if path == "/connector/delegation" && method == "GET" {
        return delegation(db, actor).await;
    }
    if path == "/people/lookup" && method == "POST" {
        return find_person(db, actor, body).await;
    }
    if path == "/friends/resolve" && method == "POST" {
        return resolve_friend(db, actor, body).await;
    }
    if path == "/meetings" || path.starts_with("/meetings/") {
        return meetings(db, actor, method, path, body, timing, notice).await;
    }
    if path == "/connector/isolation" && method == "PUT" {
        let ok = actor.agent.as_ref().is_some_and(|a| {
            a.token_hash.is_some()
                && actor.room.is_none()
                && matches!(a.host.as_str(), "codex" | "claude-code")
        });
        ensure(ok, 403, "paired_connection_required")?;
        let obj = fields(body, &["verified"], &[])?;
        ensure(
            obj.get("verified") == Some(&Value::Bool(true)),
            400,
            "invalid_input",
        )?;
        let aid = actor.agent.as_ref().unwrap().id;
        db.execute(
            "UPDATE pv.agents SET isolation_checked_at=now() WHERE id=$1",
            &[&aid],
        )
        .await
        .map_err(map_db_err)?;
        return Ok(json!({ "validForSeconds": 90 }));
    }
    if path == "/connector/profile-handoff" {
        return profile_handoff(db, actor, method, body, notice).await;
    }

    if let Some(rest) = path.strip_prefix("/friends/") {
        if let Some(fid) = rest.strip_suffix("/profile")
            && !fid.contains('/')
        {
            return friend_profile(db, actor, method, fid, body, false).await;
        }
        if let Some(fid) = rest.strip_suffix("/profile-fields")
            && !fid.contains('/')
        {
            return friend_profile(db, actor, method, fid, body, true).await;
        }
        let parts: Vec<&str> = rest.split('/').collect();
        if parts.len() == 1 && !parts[0].is_empty() {
            return friends(db, actor, method, Some(parts[0]), None, body).await;
        }
        if parts.len() == 2 && matches!(parts[1], "access" | "field") {
            return friends(db, actor, method, Some(parts[0]), Some(parts[1]), body).await;
        }
    }
    if path == "/friends" {
        return friends(db, actor, method, None, None, body).await;
    }

    if path.starts_with("/receipts") || path.starts_with("/requests") {
        return requests(db, actor, method, path, body, timing, notice).await;
    }

    Err(Problem::not_found("not_found"))
}
