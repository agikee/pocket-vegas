use http::{HeaderMap, HeaderValue};
use pv_core::crypto::{digest_hex, random_token};
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{fields, uuid_str};
use pv_core::model_provider::Notice;
use pv_core::types::{Actor, ReleaseTiming};
use pv_db::map_db_err;
use serde_json::{Value, json};
use tokio_postgres::Client;
use uuid::Uuid;

use crate::auth::agent_record_from_row;
use crate::conversations::{conversation_control, room_actor};
use crate::requests::requests;

async fn ensure_partner(db: &Client, owner: Uuid, notice: &Notice) -> Result<(Actor, Uuid)> {
    let lock_key = owner.to_string();
    db.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,31))",
        &[&lock_key],
    )
    .await
    .map_err(map_db_err)?;

    let mut person = db
        .query_opt(
            "SELECT * FROM pv.owners WHERE practice_for=$1 FOR UPDATE",
            &[&owner],
        )
        .await
        .map_err(map_db_err)?;

    let (person_id, mut incoming_agent): (Uuid, Option<Uuid>) = if let Some(ref p) = person {
        let suspended: Option<chrono::DateTime<chrono::Utc>> = p.get("suspended_at");
        ensure(suspended.is_none(), 403, "practice_unavailable")?;
        let pid: Uuid = p.get("id");
        let allowed: bool = p.get("consent_allowed");
        let ver: String = p.get("consent_version");
        if !allowed || ver != notice.version {
            let rev: i32 = db
                .query_one(
                    "UPDATE pv.owners SET consent_allowed=true,consent_version=$2,consent_rev=consent_rev+1 \
                     WHERE id=$1 RETURNING consent_rev",
                    &[&pid, &notice.version],
                )
                .await
                .map_err(map_db_err)?
                .get("consent_rev");
            db.execute(
                "INSERT INTO pv.consent_events(owner_id,revision,version,allowed) VALUES($1,$2,$3,true)",
                &[&pid, &rev, &notice.version],
            )
            .await
            .map_err(map_db_err)?;
        }
        (pid, p.get("incoming_agent"))
    } else {
        let id = Uuid::new_v4();
        let handle = format!("pv_p_{}", id.simple());
        let email = format!("{id}@practice.invalid");
        let p = db
            .query_one(
                "INSERT INTO pv.owners(id,practice_for,handle,email,display_name,consent_allowed,consent_version) \
                 VALUES($1,$2,$3,$4,'Practice agent',true,$5) RETURNING *",
                &[&id, &owner, &handle, &email, &notice.version],
            )
            .await
            .map_err(map_db_err)?;
        db.execute(
            "INSERT INTO pv.consent_events(owner_id,revision,version,allowed) VALUES($1,1,$2,true)",
            &[&id, &notice.version],
        )
        .await
        .map_err(map_db_err)?;
        let inc: Option<Uuid> = p.get("incoming_agent");
        person = Some(p);
        let _ = person;
        (id, inc)
    };

    let agent_row = if let Some(inc) = incoming_agent {
        db.query_opt(
            "SELECT * FROM pv.agents WHERE id=$1 AND revoked_at IS NULL",
            &[&inc],
        )
        .await
        .map_err(map_db_err)?
    } else {
        None
    };

    let agent = if let Some(ar) = agent_row {
        agent_record_from_row(&ar)
    } else {
        let th = digest_hex(&random_token());
        let ar = db
            .query_one(
                "INSERT INTO pv.agents(owner_id,name,scopes,linked_at,token_hash) \
                 VALUES($1,'Practice agent',ARRAY['requests','receipts'],now(),$2) RETURNING *",
                &[&person_id, &th],
            )
            .await
            .map_err(map_db_err)?;
        let ag = agent_record_from_row(&ar);
        incoming_agent = Some(ag.id);
        db.execute(
            "UPDATE pv.owners SET incoming_agent=$2,incoming_rev=incoming_rev+1 WHERE id=$1",
            &[&person_id, &incoming_agent],
        )
        .await
        .map_err(map_db_err)?;
        ag
    };

    let friendship = db
        .query_opt(
            "SELECT id FROM pv.friendships WHERE sender=$1 AND recipient=$2",
            &[&owner, &person_id],
        )
        .await
        .map_err(map_db_err)?;

    let fid: Uuid = if let Some(f) = friendship {
        let fid: Uuid = f.get("id");
        db.execute(
            "UPDATE pv.grants SET invite=true,revision=revision+1 WHERE friendship=$1 AND owner_id=$2 AND NOT invite",
            &[&fid, &person_id],
        )
        .await
        .map_err(map_db_err)?;
        fid
    } else {
        let fid: Uuid = db
            .query_one(
                "INSERT INTO pv.friendships(sender,recipient,state) VALUES($1,$2,'accepted') RETURNING id",
                &[&owner, &person_id],
            )
            .await
            .map_err(map_db_err)?
            .get("id");
        db.execute(
            "INSERT INTO pv.grants(friendship,owner_id,invite,daily_limit) VALUES($1,$2,false,5),($1,$3,true,5)",
            &[&fid, &owner, &person_id],
        )
        .await
        .map_err(map_db_err)?;
        fid
    };

    Ok((
        Actor {
            owner: person_id,
            session: None,
            agent: Some(agent),
            room: None,
        },
        fid,
    ))
}

pub async fn start_practice(
    db: &Client,
    actor: &Actor,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
) -> Result<Value> {
    let obj = fields(body, &["binding", "key"], &[])?;
    let ok_host = actor.agent.as_ref().is_some_and(|a| {
        a.token_hash.is_some()
            && actor.room.is_none()
            && matches!(a.host.as_str(), "codex" | "claude-code")
    });
    ensure(ok_host, 403, "practice_host_required")?;
    actor.require_scope("requests")?;
    actor.require_scope("receipts")?;
    let key = uuid_str(obj.get("key"))?;

    let practice_timing = ReleaseTiming {
        intake_seconds: timing.intake_seconds,
        decision_seconds: timing.decision_seconds.min(8.0),
        release_seconds: timing.release_seconds.min(10.0),
    };

    let (peer_actor, friend_id) = ensure_partner(db, actor.owner, notice).await?;
    let start_body = json!({
        "kind": "request",
        "binding": obj.get("binding").unwrap(),
        "input": {
            "key": key,
            "proposal": key,
            "friend": friend_id,
            "optionCount": 3,
            "accepted": [1, 2],
        }
    });
    let sender = conversation_control(
        db,
        actor,
        "POST",
        "/connector/conversations/start",
        &start_body,
        practice_timing,
        notice,
        true,
    )
    .await?;

    let req_id = uuid_str(sender.get("id"))?;
    let state = db
        .query_one(
            "SELECT status, revision FROM pv.requests WHERE id=$1",
            &[&req_id],
        )
        .await
        .map_err(map_db_err)?;
    let status: String = state.get("status");
    let rev: i32 = state.get("revision");

    if status == "pending" {
        db.execute(
            "INSERT INTO pv.practice_runs(request_id) VALUES($1)",
            &[&req_id],
        )
        .await
        .map_err(map_db_err)?;
        let recv_body = json!({
            "kind": "request",
            "id": req_id,
            "binding": random_token(),
        });
        let receiver = conversation_control(
            db,
            &peer_actor,
            "POST",
            "/connector/conversations/receive",
            &recv_body,
            practice_timing,
            notice,
            true,
        )
        .await?;
        let rtok = receiver
            .get("token")
            .and_then(Value::as_str)
            .ok_or_else(|| Problem::new(500, "practice_token"))?;
        let mut hdrs = HeaderMap::new();
        hdrs.insert(
            http::header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {rtok}")).unwrap(),
        );
        let scoped = room_actor(db, &hdrs, true, notice).await?;
        let approve_body = json!({
            "decision": "approve",
            "revision": rev,
            "accepted": [2, 3],
        });
        requests(
            db,
            &scoped,
            "PUT",
            &format!("/requests/{req_id}/approval"),
            &approve_body,
            practice_timing,
            notice,
        )
        .await?;
    }

    Ok(sender)
}
