use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use pv_core::crypto::{decode_b64url_exact, sha256_bytes};
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{bool_val, fields, i32_range, parse_uuid, uuid_str};
use pv_core::model_provider::Notice;
use pv_core::types::{Actor, ReleaseTiming};
use pv_db::map_db_err;
use serde_json::{Value, json};
use tokio_postgres::{Client, Row};
use uuid::Uuid;

use crate::requests::{requests, start_request};

async fn register_key(db: &Client, agent_id: Uuid, body: &Value) -> Result<Value> {
    let obj = fields(body, &["publicKey"], &[])?;
    let pk_str = obj
        .get("publicKey")
        .and_then(Value::as_str)
        .ok_or_else(Problem::invalid_input)?;
    let key = decode_b64url_exact(pk_str, 32, 32)?;
    ensure(key.iter().any(|&b| b != 0), 400, "invalid_input")?;
    db.execute(
        "INSERT INTO pv.meeting_keys(agent,public_key) VALUES($1,$2) ON CONFLICT DO NOTHING",
        &[&agent_id, &key],
    )
    .await
    .map_err(map_db_err)?;
    let stored: Vec<u8> = db
        .query_one(
            "SELECT public_key FROM pv.meeting_keys WHERE agent=$1",
            &[&agent_id],
        )
        .await
        .map_err(map_db_err)?
        .get("public_key");
    ensure(stored == key, 409, "meeting_key_conflict")?;
    Ok(json!({ "registered": true }))
}

pub(crate) struct RouteRow {
    friend: Uuid,
    agent_a: Uuid,
    agent_b: Uuid,
    public_key: Vec<u8>,
    notice: String,
    consent_a: i32,
    consent_b: i32,
    incoming_rev: i32,
    grant_rev: i32,
    sender_rev: i32,
    receiver_rev: i32,
}

#[allow(clippy::too_many_arguments)]
fn route_version_from_parts(
    friend: Uuid,
    agent_a: Uuid,
    agent_b: Uuid,
    notice: &str,
    consent_a: i32,
    consent_b: i32,
    incoming_rev: i32,
    grant_rev: i32,
    sender_rev: i32,
    receiver_rev: i32,
) -> String {
    let payload = serde_json::to_string(&(
        friend.to_string(),
        agent_a.to_string(),
        agent_b.to_string(),
        notice,
        consent_a,
        consent_b,
        incoming_rev,
        grant_rev,
        sender_rev,
        receiver_rev,
    ))
    .expect("tuple serialize");
    hex::encode(sha256_bytes(payload.as_bytes()))
}

fn route_row_from(r: &Row) -> RouteRow {
    RouteRow {
        friend: r.get("friend"),
        agent_a: r.get("agent_a"),
        agent_b: r.get("agent_b"),
        public_key: r.get("public_key"),
        notice: r.get("notice"),
        consent_a: r.get("consent_a"),
        consent_b: r.get("consent_b"),
        incoming_rev: r.get("incoming_rev"),
        grant_rev: r.get("grant_rev"),
        sender_rev: r.get("sender_rev"),
        receiver_rev: r.get("receiver_rev"),
    }
}

async fn lock_route(
    db: &Client,
    agent_id: Uuid,
    friend: Uuid,
    notice: &Notice,
) -> Result<RouteRow> {
    let row = db
        .query_opt(
            "SELECT * FROM pv.lock_meeting_route($1,$2,$3)",
            &[&agent_id, &friend, &notice.version],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::conflict("meeting_route_unavailable"))?;
    Ok(route_row_from(&row))
}

impl RouteRow {
    fn version(&self) -> String {
        route_version_from_parts(
            self.friend,
            self.agent_a,
            self.agent_b,
            &self.notice,
            self.consent_a,
            self.consent_b,
            self.incoming_rev,
            self.grant_rev,
            self.sender_rev,
            self.receiver_rev,
        )
    }
}

pub(crate) async fn verify_recipient_route(
    db: &Client,
    agent: Uuid,
    friend: Uuid,
    notice: &Notice,
    recipient: Uuid,
    version: &str,
) -> Result<RouteRow> {
    let route = lock_route(db, agent, friend, notice).await?;
    ensure(
        route.agent_b == recipient && route.version() == version,
        409,
        "meeting_route_changed",
    )?;
    Ok(route)
}

async fn submit_meeting(
    db: &Client,
    actor: &Actor,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
    allow_new: bool,
) -> Result<Uuid> {
    let agent = actor
        .agent
        .as_ref()
        .ok_or_else(|| Problem::forbidden("agent_required"))?;
    let obj = fields(
        body,
        &[
            "key",
            "friend",
            "recipientAgent",
            "routeVersion",
            "envelope",
        ],
        &["timeOptions", "accepted"],
    )?;
    let find_time = obj.contains_key("timeOptions");
    let option_count = if find_time {
        ensure(
            obj.get("accepted").is_some_and(Value::is_array),
            400,
            "invalid_input",
        )?;
        i32_range(obj.get("timeOptions"), 1, 6)?
    } else {
        ensure(!obj.contains_key("accepted"), 400, "invalid_input")?;
        1
    };
    let key = uuid_str(obj.get("key"))?;
    let friend = uuid_str(obj.get("friend"))?;
    let recipient = uuid_str(obj.get("recipientAgent"))?;
    let rv = obj
        .get("routeVersion")
        .and_then(Value::as_str)
        .filter(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .ok_or_else(Problem::invalid_input)?;
    let env_str = obj
        .get("envelope")
        .and_then(Value::as_str)
        .ok_or_else(Problem::invalid_input)?;
    let envelope = decode_b64url_exact(env_str, 61, 512)?;
    let hash = sha256_bytes(&envelope).to_vec();

    let lock_key = format!("{}/{key}", actor.owner);
    db.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,3))",
        &[&lock_key],
    )
    .await
    .map_err(map_db_err)?;

    let before = db
        .query_opt(
            "SELECT r.id, r.conversation_scoped, r.agent_a, r.friend, m.recipient_agent AS agent_b, \
             m.envelope_digest, r.option_count, m.find_time, r.consent_a, m.consent_b, m.notice, \
             m.incoming_rev, m.grant_rev, m.sender_rev, m.receiver_rev \
             FROM pv.requests r LEFT JOIN pv.meeting_routes m ON m.request_id=r.id \
             WHERE r.sender=$1 AND r.key=$2",
            &[&actor.owner, &key],
        )
        .await
        .map_err(map_db_err)?;

    if let Some(b) = before {
        let b_id: Uuid = b.get("id");
        let b_scoped: bool = b.get("conversation_scoped");
        let b_agent_a: Uuid = b.get("agent_a");
        let b_friend: Uuid = b.get("friend");
        let b_agent_b: Option<Uuid> = b.get("agent_b");
        let b_digest: Option<Vec<u8>> = b.get("envelope_digest");
        let b_count: i32 = b.get("option_count");
        let b_find_time: Option<bool> = b.get("find_time");
        let b_consent_a: i32 = b.get("consent_a");
        let b_consent_b: Option<i32> = b.get("consent_b");
        let b_notice: Option<String> = b.get("notice");
        let b_incoming_rev: Option<i32> = b.get("incoming_rev");
        let b_grant_rev: Option<i32> = b.get("grant_rev");
        let b_sender_rev: Option<i32> = b.get("sender_rev");
        let b_receiver_rev: Option<i32> = b.get("receiver_rev");

        ensure(
            !b_scoped || actor.room.as_ref().map(|r| r.id) == Some(b_id),
            409,
            "key_conflict",
        )?;
        let expected_rv = match (
            b_agent_b,
            b_notice.as_deref(),
            b_consent_b,
            b_incoming_rev,
            b_grant_rev,
            b_sender_rev,
            b_receiver_rev,
        ) {
            (Some(ab), Some(n), Some(cb), Some(ir), Some(gr), Some(sr), Some(rr)) => {
                Some(route_version_from_parts(
                    b_friend,
                    b_agent_a,
                    ab,
                    n,
                    b_consent_a,
                    cb,
                    ir,
                    gr,
                    sr,
                    rr,
                ))
            }
            _ => None,
        };
        ensure(
            b_agent_a == agent.id
                && b_friend == friend
                && b_agent_b == Some(recipient)
                && b_find_time == Some(find_time)
                && b_count == option_count
                && b_digest.as_deref() == Some(hash.as_slice())
                && expected_rv.as_deref() == Some(rv),
            409,
            "key_conflict",
        )?;
        if find_time {
            let req_body = json!({
                "key": key,
                "friend": friend,
                "proposal": key,
                "optionCount": option_count,
                "accepted": obj.get("accepted").unwrap(),
            });
            start_request(db, actor, &req_body, timing, notice, false).await?;
        }
        return Ok(b_id);
    }

    ensure(allow_new, 409, "connector_update_required")?;
    let accepted_val = obj.get("accepted").cloned().unwrap_or_else(|| json!([1]));
    let req_body = json!({
        "key": key,
        "friend": friend,
        "proposal": key,
        "optionCount": option_count,
        "accepted": accepted_val,
    });
    let id = start_request(db, actor, &req_body, timing, notice, false).await?;
    let v = verify_recipient_route(db, agent.id, friend, notice, recipient, rv).await?;
    db.execute(
        "UPDATE pv.requests SET agent_b=$2 WHERE id=$1",
        &[&id, &recipient],
    )
    .await
    .map_err(map_db_err)?;
    db.execute(
        "INSERT INTO pv.meeting_routes \
         (request_id,recipient_agent,envelope,envelope_digest,consent_b,notice,incoming_rev,grant_rev,sender_rev,receiver_rev,find_time) \
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        &[
            &id,
            &recipient,
            &envelope,
            &hash,
            &v.consent_b,
            &v.notice,
            &v.incoming_rev,
            &v.grant_rev,
            &v.sender_rev,
            &v.receiver_rev,
            &find_time,
        ],
    )
    .await
    .map_err(map_db_err)?;
    Ok(id)
}

pub async fn start_meeting(
    db: &Client,
    actor: &Actor,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
) -> Result<Uuid> {
    submit_meeting(db, actor, body, timing, notice, true).await
}

pub async fn meeting_inbox(
    db: &Client,
    actor: &Actor,
    room: Option<Uuid>,
    notice: &Notice,
) -> Result<Vec<Value>> {
    let agent = actor
        .agent
        .as_ref()
        .ok_or_else(|| Problem::forbidden("agent_required"))?;
    let rows = db
        .query(
            "SELECT r.id, r.proposal, r.friend, m.recipient_agent, m.envelope \
             FROM pv.meeting_routes m JOIN pv.requests r ON r.id=m.request_id \
             WHERE m.recipient_agent=$1 AND r.recipient=$2 AND r.status='pending' AND m.envelope IS NOT NULL \
               AND r.expires_at>statement_timestamp() AND pv.meeting_permitted(r.id,$3) \
               AND pv.conversation_visible(r.id,r.conversation_scoped,$1,$4) \
             ORDER BY r.created_at, r.id LIMIT 128",
            &[&agent.id, &actor.owner, &notice.version, &room],
        )
        .await
        .map_err(map_db_err)?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let env: Vec<u8> = r.get("envelope");
            json!({
                "id": r.get::<_, Uuid>("id"),
                "proposal": r.get::<_, Uuid>("proposal"),
                "friend": r.get::<_, Uuid>("friend"),
                "recipientAgent": r.get::<_, Uuid>("recipient_agent"),
                "envelope": URL_SAFE_NO_PAD.encode(env),
            })
        })
        .collect())
}

async fn projection(
    db: &Client,
    actor: &Actor,
    id: Option<Uuid>,
    notice: &Notice,
) -> Result<Value> {
    let ag_id = actor.agent.as_ref().map(|a| a.id);
    let room_id = actor.room.as_ref().map(|r| r.id);
    let rows = db
        .query(
            "SELECT r.id, r.friend AS friend_id, peer.display_name AS friend, \
             CASE WHEN r.sender=$1 THEN 'sent' ELSE 'received' END AS direction, m.find_time, \
             r.release_at, r.expires_at, \
             CASE WHEN m.booked_at IS NOT NULL THEN 'booked' \
                  WHEN r.status IN ('withdrawn','declined') THEN r.status \
                  WHEN r.status='pending' AND r.expires_at<=statement_timestamp() THEN 'expired' \
                  WHEN t.outcome='unavailable' OR live.request_id IS NULL THEN 'unavailable' \
                  WHEN t.outcome='agreed' THEN 'agreed' \
                  WHEN t.outcome='no_agreement' THEN 'declined' \
                  WHEN r.status='approved' THEN 'deciding' \
                  ELSE 'pending' END AS status \
             FROM pv.requests r JOIN pv.meeting_routes m ON m.request_id=r.id \
             JOIN pv.owners peer ON peer.id=CASE WHEN r.sender=$1 THEN r.recipient ELSE r.sender END \
             LEFT JOIN pv.authorized_meetings live ON live.request_id=r.id AND live.notice=$4 \
             LEFT JOIN LATERAL pv.released_receipt($1,$2,r.id,$5) t ON true \
             WHERE $1 IN (r.sender,r.recipient) \
               AND ($2::uuid IS NULL OR $2=CASE WHEN r.sender=$1 THEN r.agent_a ELSE m.recipient_agent END) \
               AND ($3::uuid IS NULL OR r.id=$3) \
               AND pv.conversation_visible(r.id,r.conversation_scoped,$2,$5) \
             ORDER BY r.created_at DESC, r.id LIMIT 100",
            &[&actor.owner, &ag_id, &id, &notice.version, &room_id],
        )
        .await
        .map_err(map_db_err)?;

    let mut list: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            let find_time: bool = r.get("find_time");
            let mut obj = serde_json::Map::new();
            obj.insert("id".into(), json!(r.get::<_, Uuid>("id")));
            obj.insert("friendId".into(), json!(r.get::<_, Uuid>("friend_id")));
            obj.insert("friend".into(), json!(r.get::<_, String>("friend")));
            obj.insert("direction".into(), json!(r.get::<_, String>("direction")));
            if find_time {
                obj.insert("findTime".into(), json!(true));
            }
            let status: String = r.get("status");
            if status == "deciding"
                && let Some(ts) = r.get::<_, Option<chrono::DateTime<chrono::Utc>>>("release_at")
            {
                obj.insert("releaseAt".into(), json!(ts));
            }
            if status == "pending"
                && let Some(ts) = r.get::<_, Option<chrono::DateTime<chrono::Utc>>>("expires_at")
            {
                obj.insert("expiresAt".into(), json!(ts));
            }
            obj.insert("status".into(), json!(status));
            Value::Object(obj)
        })
        .collect();

    if id.is_none() {
        return Ok(Value::Array(list));
    }
    ensure(!list.is_empty(), 404, "not_found")?;
    Ok(list.remove(0))
}

async fn answer_meeting(
    db: &Client,
    actor: &Actor,
    id: Uuid,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
) -> Result<Value> {
    let agent = actor
        .agent
        .as_ref()
        .ok_or_else(|| Problem::forbidden("agent_required"))?;
    let found = db
        .query_opt(
            "SELECT m.find_time FROM pv.meeting_routes m JOIN pv.requests r ON r.id=m.request_id \
             WHERE r.id=$1 AND m.recipient_agent=$2 AND r.recipient=$3 FOR UPDATE OF r",
            &[&id, &agent.id, &actor.owner],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::not_found("not_found"))?;
    let find_time: bool = found.get("find_time");

    let (accepted, opening_flag) = if find_time {
        let obj = fields(body, &["accepted"], &["opening"])?;
        let opening = match obj.get("opening") {
            Some(v) => Some(bool_val(Some(v))?),
            None => None,
        };
        (obj.get("accepted").unwrap().clone(), opening)
    } else {
        let obj = fields(body, &["available"], &[])?;
        let avail = bool_val(obj.get("available"))?;
        (if avail { json!([1]) } else { json!([]) }, None)
    };

    let approval_body = json!({
        "decision": "approve",
        "revision": 1,
        "accepted": accepted,
    });
    let result = requests(
        db,
        actor,
        "PUT",
        &format!("/requests/{id}/approval"),
        &approval_body,
        timing,
        notice,
    )
    .await?;

    if find_time && opening_flag == Some(true) {
        db.execute(
            "UPDATE pv.room_jobs SET expects_opening=true WHERE request_id=$1 AND EXISTS \
             (SELECT FROM pv.delegate_seats d WHERE d.request_id=$1 AND d.side='receiver' AND 'room_opening'=ANY(d.fields))",
            &[&id],
        )
        .await
        .map_err(map_db_err)?;
    }
    Ok(result)
}

async fn booking(
    db: &Client,
    actor: &Actor,
    id: Uuid,
    method: &str,
    body: &Value,
    notice: &Notice,
) -> Result<Value> {
    let agent = actor
        .agent
        .as_ref()
        .ok_or_else(|| Problem::forbidden("agent_required"))?;
    let confirm = method == "PUT";
    if confirm {
        let obj = fields(body, &["confirmed"], &[])?;
        ensure(
            obj.get("confirmed") == Some(&Value::Bool(true)),
            400,
            "invalid_input",
        )?;
    } else {
        fields(body, &[], &[])?;
    }
    let room_id = actor.room.as_ref().map(|r| r.id);
    let m = db
        .query_opt(
            "SELECT m.find_time, m.booked_at, m.booking_authorized_at FROM pv.meeting_routes m \
             JOIN pv.requests r ON r.id=m.request_id WHERE r.id=$1 AND r.agent_a=$2 AND r.sender=$3 \
             AND pv.conversation_visible(r.id,r.conversation_scoped,$2,$4) FOR UPDATE OF r,m",
            &[&id, &agent.id, &actor.owner, &room_id],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::not_found("not_found"))?;
    let find_time: bool = m.get("find_time");
    let booked_at: Option<chrono::DateTime<chrono::Utc>> = m.get("booked_at");
    let auth_at: Option<chrono::DateTime<chrono::Utc>> = m.get("booking_authorized_at");
    ensure(!find_time, 409, "time_search_only")?;
    if booked_at.is_some() {
        return Ok(json!({ "booked": true }));
    }
    let receipt = db
        .query_opt(
            "SELECT outcome FROM pv.released_receipt($1,$2,$3,$4)",
            &[&actor.owner, &agent.id, &id, &room_id],
        )
        .await
        .map_err(map_db_err)?;
    let outcome: Option<String> = receipt.map(|r| r.get("outcome"));
    ensure(
        outcome.as_deref() == Some("agreed"),
        409,
        "agreement_required",
    )?;

    let allowed: bool = db
        .query_one(
            "SELECT pv.meeting_permitted($1,$2) AS allowed",
            &[&id, &notice.version],
        )
        .await
        .map_err(map_db_err)?
        .get("allowed");
    ensure(allowed, 403, "meeting_authority_revoked")?;

    if confirm {
        ensure(auth_at.is_some(), 409, "booking_authorization_required")?;
        db.execute(
            "UPDATE pv.meeting_routes SET booked_at=statement_timestamp() WHERE request_id=$1",
            &[&id],
        )
        .await
        .map_err(map_db_err)?;
        return Ok(json!({ "booked": true }));
    }
    if auth_at.is_none() {
        db.execute(
            "UPDATE pv.meeting_routes SET booking_authorized_at=statement_timestamp() WHERE request_id=$1",
            &[&id],
        )
        .await
        .map_err(map_db_err)?;
    }
    Ok(json!({ "authorized": true, "key": id }))
}

pub async fn meetings(
    db: &Client,
    actor: &Actor,
    method: &str,
    path: &str,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
) -> Result<Value> {
    actor.require_scope("requests")?;
    actor.require_scope("receipts")?;

    if let Some(rest) = path.strip_prefix("/meetings/")
        && let Some(id_str) = rest.strip_suffix("/opening")
        && !id_str.contains('/')
    {
        let id = parse_uuid(id_str)?;
        let ok_room = actor
            .room
            .as_ref()
            .is_some_and(|r| r.id == id && r.side == "receiver");
        ensure(ok_room, 404, "not_found")?;
        let permitted = db
            .query_opt(
                "SELECT 1 FROM pv.delegate_seats WHERE request_id=$1 AND side='receiver' \
                 AND 'room_opening'=ANY(fields) AND pv.profile_current($1)",
                &[&id],
            )
            .await
            .map_err(map_db_err)?;
        ensure(permitted.is_some(), 403, "profile_field_disabled")?;
        if method == "GET" {
            let job = db
                .query_opt(
                    "SELECT opening_key FROM pv.room_jobs WHERE request_id=$1 AND NOT opening_sent",
                    &[&id],
                )
                .await
                .map_err(map_db_err)?;
            let pub_key: Option<String> = job.and_then(|r| r.get("opening_key"));
            return Ok(json!({ "publicKey": pub_key }));
        }
        ensure(method == "POST", 404, "not_found")?;
        let obj = fields(body, &["envelope"], &[])?;
        let env_str = obj
            .get("envelope")
            .and_then(Value::as_str)
            .ok_or_else(Problem::invalid_input)?;
        decode_b64url_exact(env_str, 61, 3200)?;
        let job = db
            .query_opt(
                "UPDATE pv.room_jobs SET opening_sent=true WHERE request_id=$1 \
                 AND opening_key IS NOT NULL AND NOT opening_sent RETURNING opening_key",
                &[&id],
            )
            .await
            .map_err(map_db_err)?;
        ensure(job.is_some(), 409, "room_closed")?;
        let channel = format!("pv_dinner_{}", id.simple());
        db.execute("SELECT pg_notify($1,$2)", &[&channel, &env_str])
            .await
            .map_err(map_db_err)?;
        return Ok(json!({ "forwarded": true }));
    }

    if path == "/meetings" && method == "GET" {
        return projection(db, actor, None, notice).await;
    }
    if let Some(rest) = path.strip_prefix("/meetings/")
        && !rest.contains('/')
        && method == "GET"
        && rest != "inbox"
    {
        return projection(db, actor, Some(parse_uuid(rest)?), notice).await;
    }

    let agent = actor
        .agent
        .as_ref()
        .ok_or_else(|| Problem::forbidden("agent_required"))?;

    if path == "/meetings/key" && method == "PUT" {
        return register_key(db, agent.id, body).await;
    }
    if let Some(fid_str) = path.strip_prefix("/meetings/route/")
        && !fid_str.contains('/')
        && method == "GET"
    {
        let fid = parse_uuid(fid_str)?;
        let v = lock_route(db, agent.id, fid, notice).await?;
        let rv = v.version();
        return Ok(json!({
            "friend": v.friend,
            "recipientAgent": v.agent_b,
            "publicKey": URL_SAFE_NO_PAD.encode(&v.public_key),
            "routeVersion": rv,
        }));
    }
    if path == "/meetings" && method == "POST" {
        let id = submit_meeting(db, actor, body, timing, notice, false).await?;
        return Ok(json!({ "id": id }));
    }
    if path == "/meetings/inbox" && method == "GET" {
        let items = meeting_inbox(db, actor, None, notice).await?;
        return Ok(Value::Array(items));
    }
    if let Some(rest) = path.strip_prefix("/meetings/") {
        if let Some(id_str) = rest.strip_suffix("/answer")
            && !id_str.contains('/')
            && method == "PUT"
        {
            return answer_meeting(db, actor, parse_uuid(id_str)?, body, timing, notice).await;
        }
        if let Some(id_str) = rest.strip_suffix("/book")
            && !id_str.contains('/')
            && matches!(method, "PUT" | "POST")
        {
            return booking(db, actor, parse_uuid(id_str)?, method, body, notice).await;
        }
    }
    Err(Problem::not_found("not_found"))
}
