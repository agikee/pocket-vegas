use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Utc};
use http::HeaderMap;
use pv_core::crypto::{
    decode_b64url_exact, derive_room_bearer, digest_hex, random_token, sha256_bytes,
};
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{choice, fields, is_token43, parse_uuid, uuid_str};
use pv_core::model_provider::Notice;
use pv_core::types::{Actor, ReleaseTiming, RoomContext};
use pv_db::{map_db_err, pg_constraint};
use serde_json::{Value, json};
use tokio_postgres::Client;
use uuid::Uuid;

use crate::auth::agent_record_from_row;
use crate::meetings::{meeting_inbox, start_meeting, verify_recipient_route};
use crate::requests::start_request;

pub fn extract_room_bearer(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(http::header::AUTHORIZATION)?.to_str().ok()?;
    let tok = raw.strip_prefix("Bearer ")?;
    let rest = tok.strip_prefix("pvr_")?;
    if is_token43(rest) { Some(tok) } else { None }
}

pub fn has_room_bearer(headers: &HeaderMap) -> bool {
    extract_room_bearer(headers).is_some()
}

fn validate_binding(value: Option<&Value>) -> Result<String> {
    let s = value
        .and_then(Value::as_str)
        .ok_or_else(Problem::invalid_input)?;
    ensure(is_token43(s), 400, "invalid_input")?;
    decode_b64url_exact(s, 32, 32)?;
    Ok(s.to_string())
}

struct RequestLockRow {
    agent_a: Uuid,
    status: String,
    accepting: bool,
}

async fn request_lock(
    db: &Client,
    id: Uuid,
    agent_id: Uuid,
    write: bool,
) -> Result<RequestLockRow> {
    let lock = if write { " FOR UPDATE" } else { " FOR SHARE" };
    let r = db
        .query_opt(
            &format!(
                "SELECT id, agent_a, agent_b, status, expires_at>clock_timestamp() AS accepting \
                 FROM pv.requests WHERE id=$1 AND conversation_scoped AND $2 IN(agent_a,agent_b){lock}"
            ),
            &[&id, &agent_id],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::not_found("not_found"))?;
    Ok(RequestLockRow {
        agent_a: r.get("agent_a"),
        status: r.get("status"),
        accepting: r.get("accepting"),
    })
}

async fn check_authority(db: &Client, id: Uuid, notice: &Notice) -> Result<String> {
    let row = db
        .query_opt(
            "SELECT kind FROM pv.conversation_authority($1,$2)",
            &[&id, &notice.version],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::forbidden("conversation_unavailable"))?;
    Ok(row.get("kind"))
}

async fn issue_credential(
    db: &Client,
    id: Uuid,
    agent_id: Uuid,
    side: &str,
    proof: &str,
    create: bool,
) -> Result<(Uuid, String, DateTime<Utc>)> {
    let before = db
        .query_opt(
            "SELECT agent, binding_hash, nonce, revoked_at, expires_at, expires_at>clock_timestamp() AS live \
             FROM pv.conversation_seats WHERE request_id=$1 AND side=$2 FOR UPDATE",
            &[&id, &side],
        )
        .await
        .map_err(map_db_err)?;
    let binding_hash = digest_hex(&format!("binding/{proof}"));

    if let Some(b) = before {
        let b_agent: Uuid = b.get("agent");
        let b_hash: String = b.get("binding_hash");
        let b_revoked: Option<DateTime<Utc>> = b.get("revoked_at");
        let b_live: bool = b.get("live");
        let b_nonce: String = b.get("nonce");
        let b_exp: DateTime<Utc> = b.get("expires_at");
        ensure(
            b_agent == agent_id && b_hash == binding_hash,
            404,
            "not_found",
        )?;
        ensure(b_revoked.is_none(), 403, "conversation_revoked")?;
        if b_live {
            let tok = derive_room_bearer(proof, &b_nonce, id, agent_id, side)?;
            return Ok((id, tok.as_str().to_string(), b_exp));
        }
    } else {
        ensure(create, 404, "not_found")?;
    }

    let nonce = random_token();
    let bearer = derive_room_bearer(proof, &nonce, id, agent_id, side)?;
    let bearer_hash = digest_hex(bearer.as_str());
    let seat = db
        .query_opt(
            "INSERT INTO pv.conversation_seats(request_id,agent,side,binding_hash,nonce,token_hash,expires_at) \
             SELECT c.request_id,$2,$3,$4,$5,$6,least(c.expires_at,clock_timestamp()+interval '15 minutes') \
             FROM pv.conversation_rooms c WHERE c.request_id=$1 AND c.expires_at>clock_timestamp() \
             ON CONFLICT(request_id,side) DO UPDATE SET nonce=excluded.nonce,token_hash=excluded.token_hash,expires_at=excluded.expires_at \
             RETURNING expires_at",
            &[&id, &agent_id, &side, &binding_hash, &nonce, &bearer_hash],
        )
        .await
        .map_err(|err| {
            if let Some((_, Some("conversation_binding_unique"))) = pg_constraint(&err) {
                return Problem::conflict("binding_conflict");
            }
            map_db_err(err)
        })?
        .ok_or_else(|| Problem::forbidden("conversation_unavailable"))?;

    let exp: DateTime<Utc> = seat.get("expires_at");
    Ok((id, bearer.as_str().to_string(), exp))
}

struct Shortlist<'a> {
    recipient: Uuid,
    route_version: &'a str,
    envelope: Vec<u8>,
    digest: Vec<u8>,
}

fn parse_shortlist(value: &Value) -> Result<Shortlist<'_>> {
    let obj = fields(value, &["recipientAgent", "routeVersion", "envelope"], &[])?;
    let route_version = obj["routeVersion"]
        .as_str()
        .filter(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .ok_or_else(Problem::invalid_input)?;
    let envelope = decode_b64url_exact(
        obj["envelope"]
            .as_str()
            .ok_or_else(Problem::invalid_input)?,
        61,
        4096,
    )?;
    Ok(Shortlist {
        recipient: uuid_str(obj.get("recipientAgent"))?,
        route_version,
        digest: sha256_bytes(&envelope).to_vec(),
        envelope,
    })
}

async fn start_conversation(
    db: &Client,
    actor: &Actor,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
    practice: bool,
) -> Result<Value> {
    let agent = actor
        .agent
        .as_ref()
        .ok_or_else(|| Problem::forbidden("paired_connection_required"))?;
    let obj = fields(body, &["kind", "binding", "input"], &[])?;
    let kind = choice(obj.get("kind"), &["meeting", "request"])?;
    let proof = validate_binding(obj.get("binding"))?;
    let input = obj.get("input").ok_or_else(Problem::invalid_input)?;
    let key = uuid_str(input.as_object().and_then(|m| m.get("key")))?;

    let shortlist = input.get("shortlist").map(parse_shortlist).transpose()?;
    ensure(
        shortlist.is_none() || (kind == "request" && !practice),
        400,
        "invalid_input",
    )?;

    let lock_key = format!("{}/{key}", actor.owner);
    db.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,3))",
        &[&lock_key],
    )
    .await
    .map_err(map_db_err)?;

    let existing = db
        .query_opt(
            "SELECT r.id, r.conversation_scoped, r.agent_b, c.kind, s.binding_hash, l.envelope_digest, l.route_version \
             FROM pv.requests r LEFT JOIN pv.conversation_rooms c ON c.request_id=r.id \
             LEFT JOIN pv.conversation_seats s ON s.request_id=r.id AND s.side='sender' AND s.agent=$3 \
             LEFT JOIN pv.shared_shortlists l ON l.request_id=r.id \
             WHERE r.sender=$1 AND r.key=$2 FOR UPDATE OF r",
            &[&actor.owner, &key, &agent.id],
        )
        .await
        .map_err(map_db_err)?;

    let expected_binding_hash = digest_hex(&format!("binding/{proof}"));
    let existing_id = if let Some(ref ex) = existing {
        let scoped: bool = ex.get("conversation_scoped");
        let ex_kind: Option<String> = ex.get("kind");
        let ex_bh: Option<String> = ex.get("binding_hash");
        ensure(
            scoped
                && ex_kind.as_deref() == Some(kind)
                && ex_bh.as_deref() == Some(expected_binding_hash.as_str()),
            409,
            "key_conflict",
        )?;
        ensure(
            shortlist.as_ref().map(|l| &l.digest)
                == ex.get::<_, Option<Vec<u8>>>("envelope_digest").as_ref()
                && shortlist.as_ref().map(|l| l.route_version)
                    == ex.get::<_, Option<String>>("route_version").as_deref()
                && shortlist
                    .as_ref()
                    .is_none_or(|l| Some(l.recipient) == ex.get::<_, Option<Uuid>>("agent_b")),
            409,
            "key_conflict",
        )?;
        Some(ex.get::<_, Uuid>("id"))
    } else {
        None
    };

    let creator = if let Some(ex_id) = existing_id {
        Actor {
            room: Some(RoomContext {
                id: ex_id,
                kind: kind.to_string(),
                side: "sender".to_string(),
            }),
            ..actor.clone()
        }
    } else {
        actor.clone()
    };

    let id = if kind == "meeting" {
        start_meeting(db, &creator, input, timing, notice).await?
    } else if shortlist.is_some() {
        let mut core = input.clone();
        core.as_object_mut()
            .ok_or_else(Problem::invalid_input)?
            .remove("shortlist");
        start_request(db, &creator, &core, timing, notice, false).await?
    } else {
        start_request(db, &creator, input, timing, notice, practice).await?
    };

    if existing_id.is_none() {
        let friend_id = uuid_str(input.as_object().and_then(|m| m.get("friend")))?;
        let dest = db
            .query_opt(
                "SELECT agent_b, notice, consent_b, incoming_rev, grant_rev, sender_rev, receiver_rev \
                 FROM pv.conversation_destination($1,$2,$3)",
                &[&agent.id, &friend_id, &notice.version],
            )
            .await
            .map_err(map_db_err)?
            .ok_or_else(|| Problem::conflict("conversation_route_unavailable"))?;
        let agent_b: Uuid = dest.get("agent_b");
        if kind == "meeting" {
            let rec_in = uuid_str(input.as_object().and_then(|m| m.get("recipientAgent")))?;
            ensure(agent_b == rec_in, 409, "meeting_route_changed")?;
        }
        if let Some(l) = &shortlist {
            ensure(agent_b == l.recipient, 409, "meeting_route_changed")?;
            verify_recipient_route(
                db,
                agent.id,
                friend_id,
                notice,
                l.recipient,
                l.route_version,
            )
            .await?;
        }
        let d_notice: String = dest.get("notice");
        let d_consent_b: i32 = dest.get("consent_b");
        let d_incoming_rev: i32 = dest.get("incoming_rev");
        let d_grant_rev: i32 = dest.get("grant_rev");
        let d_sender_rev: i32 = dest.get("sender_rev");
        let d_receiver_rev: i32 = dest.get("receiver_rev");

        db.execute(
            "UPDATE pv.requests SET conversation_scoped=true,agent_b=$2 WHERE id=$1",
            &[&id, &agent_b],
        )
        .await
        .map_err(map_db_err)?;
        db.execute(
            "INSERT INTO pv.conversation_rooms(request_id,kind,notice,consent_b,incoming_rev,grant_rev,sender_rev,receiver_rev) \
             VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
            &[
                &id,
                &kind,
                &d_notice,
                &d_consent_b,
                &d_incoming_rev,
                &d_grant_rev,
                &d_sender_rev,
                &d_receiver_rev,
            ],
        )
        .await
        .map_err(map_db_err)?;
        if let Some(l) = &shortlist {
            db.execute(
                "INSERT INTO pv.shared_shortlists(request_id,route_version,envelope_digest,envelope) VALUES($1,$2,$3,$4)",
                &[&id, &l.route_version, &l.digest, &l.envelope],
            ).await.map_err(map_db_err)?;
        }
    }

    check_authority(db, id, notice).await?;
    let (rid, tok, exp) =
        issue_credential(db, id, agent.id, "sender", &proof, existing_id.is_none()).await?;
    Ok(json!({ "id": rid, "token": tok, "expiresAt": exp }))
}

async fn inbox(db: &Client, actor: &Actor, notice: &Notice) -> Result<Value> {
    let agent = actor.agent.as_ref().unwrap();
    let rows = db
        .query(
            "SELECT r.id, r.friend, v.kind, l.request_id IS NOT NULL AS shortlist FROM pv.authorized_conversations v \
             JOIN pv.requests r ON r.id=v.request_id LEFT JOIN pv.shared_shortlists l ON l.request_id=r.id \
             WHERE (l.request_id IS NULL OR l.envelope IS NOT NULL) AND v.agent_b=$1 AND v.recipient=$2 AND v.notice=$3 AND v.expires_at>statement_timestamp() \
               AND r.status='pending' AND r.expires_at>statement_timestamp() \
               AND NOT EXISTS(SELECT 1 FROM pv.conversation_seats s WHERE s.request_id=r.id AND s.side='receiver' AND s.revoked_at IS NOT NULL) \
             ORDER BY r.created_at, r.id LIMIT 128",
            &[&agent.id, &actor.owner, &notice.version],
        )
        .await
        .map_err(map_db_err)?;
    let list: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            let mut entry = json!({
                "id": r.get::<_, Uuid>("id"),
                "kind": r.get::<_, String>("kind"),
            });
            if r.get::<_, bool>("shortlist") {
                entry["shortlist"] = json!(true);
                entry["friend"] = json!(r.get::<_, Uuid>("friend"));
            }
            entry
        })
        .collect();
    Ok(Value::Array(list))
}

#[allow(clippy::too_many_arguments)]
pub async fn conversation_control(
    db: &Client,
    actor: &Actor,
    method: &str,
    path: &str,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
    practice: bool,
) -> Result<Value> {
    let agent = actor
        .agent
        .as_ref()
        .filter(|a| a.token_hash.is_some() && actor.room.is_none())
        .ok_or_else(|| Problem::forbidden("paired_connection_required"))?;
    actor.require_scope("requests")?;
    actor.require_scope("receipts")?;

    let root = "/connector/conversations/";
    if path == "/connector/conversations/start" && method == "POST" {
        return start_conversation(db, actor, body, timing, notice, practice).await;
    }
    if path == "/connector/conversations/inbox" && method == "GET" {
        return inbox(db, actor, notice).await;
    }

    let receive = path == "/connector/conversations/receive" && method == "POST";
    let remove_id = if method == "DELETE" {
        path.strip_prefix(root).filter(|rest| !rest.contains('/'))
    } else {
        None
    };
    let renew = path == "/connector/conversations/renew" && method == "POST";
    ensure(receive || remove_id.is_some() || renew, 404, "not_found")?;

    let obj = if remove_id.is_some() {
        fields(body, &["binding"], &[])?
    } else if receive {
        fields(body, &["id", "binding"], &["kind", "shortlist"])?
    } else {
        fields(body, &["id", "binding"], &[])?
    };

    let expected_kind = if receive && obj.contains_key("kind") {
        Some(choice(obj.get("kind"), &["request", "meeting"])?)
    } else {
        None
    };
    let wants_shortlist = obj
        .get("shortlist")
        .map(|value| value.as_bool().ok_or_else(Problem::invalid_input))
        .transpose()?
        .unwrap_or(false);
    let proof = validate_binding(obj.get("binding"))?;
    let id = match remove_id {
        Some(raw) => parse_uuid(raw)?,
        None => uuid_str(obj.get("id"))?,
    };

    let r = request_lock(db, id, agent.id, true).await?;
    let side = if r.agent_a == agent.id {
        "sender"
    } else {
        "receiver"
    };

    if remove_id.is_some() {
        let bh = digest_hex(&format!("binding/{proof}"));
        let changed = db
            .execute(
                "UPDATE pv.conversation_seats SET revoked_at=coalesce(revoked_at,clock_timestamp()) \
                 WHERE request_id=$1 AND side=$2 AND agent=$3 AND binding_hash=$4",
                &[&id, &side, &agent.id, &bh],
            )
            .await
            .map_err(map_db_err)?;
        ensure(changed == 1, 404, "not_found")?;
        return Ok(json!({ "revoked": true }));
    }

    if receive {
        ensure(side == "receiver", 404, "not_found")?;
    }
    let room_kind = check_authority(db, id, notice).await?;
    if let Some(ek) = expected_kind {
        ensure(ek == room_kind, 404, "not_found")?;
    }
    let shortlist = if receive && room_kind == "request" {
        db.query_opt(
            "SELECT r.friend,r.proposal,r.option_count,l.route_version, \
             CASE WHEN r.status='pending' AND r.expires_at>clock_timestamp() THEN l.envelope END AS envelope \
             FROM pv.shared_shortlists l JOIN pv.requests r ON r.id=l.request_id \
             WHERE l.request_id=$1 AND r.agent_b=$2 AND r.recipient=$3",
            &[&id, &agent.id, &actor.owner],
        ).await.map_err(map_db_err)?
    } else {
        None
    };
    // Legacy receivers can still discover a request ID. An explicit claim of
    // the correct offer type is required before reserving the receiving chat.
    ensure(wants_shortlist == shortlist.is_some(), 404, "not_found")?;
    let (rid, tok, exp) = issue_credential(
        db,
        id,
        agent.id,
        side,
        &proof,
        receive && r.status == "pending" && r.accepting,
    )
    .await?;

    let mut out = serde_json::Map::new();
    out.insert("id".into(), json!(rid));
    out.insert("token".into(), json!(tok));
    out.insert("expiresAt".into(), json!(exp));

    if receive && room_kind == "meeting" {
        let mut offers = meeting_inbox(db, actor, Some(id), notice).await?;
        if let Some(mut offer) = offers.pop() {
            let permitted: bool = db
                .query_opt(
                    "SELECT 'room_opening'=ANY(fields) AS permitted FROM pv.delegate_seats \
                     WHERE request_id=$1 AND side='receiver' AND pv.profile_current($1)",
                    &[&id],
                )
                .await
                .map_err(map_db_err)?
                .map(|row| row.get("permitted"))
                .unwrap_or(false);
            if let Some(o) = offer.as_object_mut() {
                o.insert("allowOpening".into(), Value::Bool(permitted));
            }
            out.insert("offer".into(), offer);
        }
    } else if let Some(row) = shortlist
        && r.status == "pending"
    {
        let envelope = row
            .get::<_, Option<Vec<u8>>>("envelope")
            .ok_or_else(|| Problem::forbidden("conversation_unavailable"))?;
        out.insert(
            "offer".into(),
            json!({
                "envelope": URL_SAFE_NO_PAD.encode(envelope),
                "friend": row.get::<_, Uuid>("friend"),
                "proposal": row.get::<_, Uuid>("proposal"),
                "optionCount": row.get::<_, i32>("option_count"),
                "routeVersion": row.get::<_, String>("route_version"),
                "recipientAgent": agent.id,
            }),
        );
    }
    Ok(Value::Object(out))
}

pub async fn room_actor(
    db: &Client,
    headers: &HeaderMap,
    write: bool,
    notice: &Notice,
) -> Result<Actor> {
    let bearer =
        extract_room_bearer(headers).ok_or_else(|| Problem::unauthorized("unauthenticated"))?;
    let hash = digest_hex(bearer);
    let seat = db
        .query_opt(
            "SELECT request_id, agent, side FROM pv.conversation_seats \
             WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()",
            &[&hash],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::unauthorized("unauthenticated"))?;
    let request_id: Uuid = seat.get("request_id");
    let seat_agent: Uuid = seat.get("agent");
    let side: String = seat.get("side");

    request_lock(db, request_id, seat_agent, write).await?;
    let arow = db
        .query_opt(
            "SELECT a.* FROM pv.conversation_seats s JOIN pv.agents a ON a.id=s.agent \
             WHERE s.token_hash=$1 AND s.expires_at>clock_timestamp() AND s.revoked_at IS NULL \
             AND a.revoked_at IS NULL AND a.token_hash IS NOT NULL FOR SHARE OF s,a",
            &[&hash],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::unauthorized("unauthenticated"))?;
    let agent = agent_record_from_row(&arow);
    let kind = check_authority(db, request_id, notice).await?;
    Ok(Actor {
        owner: agent.owner_id,
        session: None,
        agent: Some(agent),
        room: Some(RoomContext {
            id: request_id,
            kind,
            side,
        }),
    })
}

pub fn check_room_route(actor: &Actor, method: &str, path: &str, body: &Value) -> Result<()> {
    let room = actor
        .room
        .as_ref()
        .ok_or_else(|| Problem::not_found("not_found"))?;
    if method == "GET" && matches!(path, "/requests" | "/meetings" | "/receipts") {
        return Ok(());
    }
    let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    ensure(matches!(parts.len(), 2 | 3), 404, "not_found")?;
    let kind_seg = parts[0];
    let id_seg = parts[1];
    let action = parts.get(2).copied();
    ensure(
        matches!(kind_seg, "requests" | "meetings" | "receipts"),
        404,
        "not_found",
    )?;
    let parsed_id = parse_uuid(id_seg).map_err(|_| Problem::not_found("not_found"))?;
    ensure(parsed_id == room.id, 404, "not_found")?;

    if kind_seg == "meetings" {
        ensure(room.kind == "meeting", 404, "not_found")?;
    }
    if method == "GET" && action.is_none() && matches!(kind_seg, "meetings" | "receipts") {
        return Ok(());
    }
    if kind_seg == "requests" && action == Some("approval") && method == "PUT" {
        if room.side == "sender" {
            let dec = body.get("decision").and_then(Value::as_str);
            ensure(dec == Some("withdraw"), 403, "receiver_required")?;
        }
        return Ok(());
    }
    if kind_seg == "meetings" && action == Some("opening") && matches!(method, "GET" | "POST") {
        ensure(room.side == "receiver", 403, "receiver_required")?;
        return Ok(());
    }
    if kind_seg == "meetings" && action == Some("answer") && method == "PUT" {
        ensure(room.side == "receiver", 403, "receiver_required")?;
        return Ok(());
    }
    if kind_seg == "meetings" && action == Some("book") && matches!(method, "POST" | "PUT") {
        ensure(room.side == "sender", 403, "sender_required")?;
        return Ok(());
    }
    Err(Problem::not_found("not_found"))
}
