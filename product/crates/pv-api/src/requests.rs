use std::collections::BTreeSet;

use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{choice, current_revision, fields, i32_range, parse_uuid, uuid_str};
use pv_core::model_provider::Notice;
use pv_core::types::{Actor, Receipt, ReleaseTiming, RequestSummary};
use pv_db::map_db_err;
use serde_json::{Value, json};
use tokio_postgres::Client;
use uuid::Uuid;

use crate::admission::charge_owner;
use crate::delegate_profiles::charge_friend;
use crate::directory::relationship_uuid;

pub fn parse_answers(value: Option<&Value>, count: i32) -> Result<Vec<i32>> {
    let arr = value
        .and_then(Value::as_array)
        .ok_or_else(Problem::invalid_input)?;
    ensure(arr.len() <= count as usize, 400, "invalid_input")?;
    let mut set = BTreeSet::new();
    for item in arr {
        let n = item.as_i64().ok_or_else(Problem::invalid_input)?;
        ensure(n >= 1 && n <= count as i64, 400, "invalid_input")?;
        ensure(set.insert(n as i32), 400, "invalid_input")?;
    }
    Ok(set.into_iter().collect())
}

async fn check_seat(db: &Client, owner: Uuid, agent_id: Uuid, notice: &Notice) -> Result<i32> {
    let row = db
        .query_opt(
            "SELECT o.consent_rev, o.consent_allowed, o.consent_version \
             FROM pv.agents a JOIN pv.owners o ON o.id=a.owner_id \
             WHERE a.owner_id=$1 AND a.id=$2 AND a.linked_at IS NOT NULL \
             AND a.revoked_at IS NULL AND 'requests'=ANY(a.scopes) FOR SHARE OF a,o",
            &[&owner, &agent_id],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::forbidden("scope_required"))?;
    let allowed: bool = row.get("consent_allowed");
    let version: String = row.get("consent_version");
    ensure(
        allowed && version == notice.version,
        409,
        "consent_required",
    )?;
    Ok(row.get("consent_rev"))
}

async fn check_invitation_grant(db: &Client, friend: Uuid, recipient: Uuid) -> Result<i32> {
    let row = db
        .query_opt(
            "SELECT invite, daily_limit FROM pv.grants WHERE friendship=$1 AND owner_id=$2 FOR SHARE",
            &[&friend, &recipient],
        )
        .await
        .map_err(map_db_err)?;
    let Some(r) = row else {
        return Err(Problem::forbidden("invitation_disabled"));
    };
    let invite: bool = r.get("invite");
    ensure(invite, 403, "invitation_disabled")?;
    Ok(r.get("daily_limit"))
}

async fn check_replay(db: &Client, id: Uuid, agent_id: Uuid, accepted: &[i32]) -> Result<()> {
    let before = db
        .query_opt(
            "SELECT options FROM pv.answers WHERE request_id=$1 AND agent_id=$2",
            &[&id, &agent_id],
        )
        .await
        .map_err(map_db_err)?;
    if let Some(row) = before {
        let prev: Vec<i32> = row.get("options");
        ensure(prev == accepted, 409, "key_conflict")?;
    }
    Ok(())
}

async fn admit_agent(db: &Client, agent_id: Uuid) -> Result<()> {
    let lock_key = agent_id.to_string();
    db.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,4))",
        &[&lock_key],
    )
    .await
    .map_err(map_db_err)?;
    let full = db
        .query_opt(
            "SELECT 1 FROM pv.answers a JOIN pv.requests r ON r.id=a.request_id \
             WHERE a.agent_id=$1 AND (r.status='approved' OR r.status='pending' AND r.expires_at>now()) \
             LIMIT 1 OFFSET 127",
            &[&agent_id],
        )
        .await
        .map_err(map_db_err)?;
    ensure(full.is_none(), 429, "outstanding_request_limit")
}

pub async fn create_request_inner_with_status(
    db: &Client,
    actor: &Actor,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
    allow_new: bool,
    practice: bool,
) -> Result<(Uuid, bool)> {
    let agent = actor
        .agent
        .as_ref()
        .ok_or_else(|| Problem::forbidden("agent_required"))?;
    let obj = fields(
        body,
        &["key", "friend", "proposal", "optionCount", "accepted"],
        &[],
    )?;
    let key = uuid_str(obj.get("key"))?;
    let friend = uuid_str(obj.get("friend"))?;
    let proposal = uuid_str(obj.get("proposal"))?;
    let count = i32_range(obj.get("optionCount"), 1, 8)?;
    let accepted = parse_answers(obj.get("accepted"), count)?;

    let lock_key = format!("{}/{key}", actor.owner);
    db.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,3))",
        &[&lock_key],
    )
    .await
    .map_err(map_db_err)?;

    let existing = db
        .query_opt(
            "SELECT id, conversation_scoped, agent_a, friend, proposal, option_count \
             FROM pv.requests WHERE sender=$1 AND key=$2 FOR SHARE",
            &[&actor.owner, &key],
        )
        .await
        .map_err(map_db_err)?;
    if let Some(ex) = existing {
        let ex_id: Uuid = ex.get("id");
        let scoped: bool = ex.get("conversation_scoped");
        let ex_agent_a: Uuid = ex.get("agent_a");
        let ex_friend: Uuid = ex.get("friend");
        let ex_proposal: Uuid = ex.get("proposal");
        let ex_count: i32 = ex.get("option_count");
        let remote_same_sender =
            matches!(agent.host.as_str(), "remote-mcp" | "dots") && ex_agent_a == agent.id;
        ensure(
            !scoped || actor.room.as_ref().map(|r| r.id) == Some(ex_id) || remote_same_sender,
            409,
            "key_conflict",
        )?;
        ensure(
            ex_agent_a == agent.id
                && ex_friend == friend
                && ex_proposal == proposal
                && ex_count == count,
            409,
            "key_conflict",
        )?;
        check_replay(db, ex_id, agent.id, &accepted).await?;
        return Ok((ex_id, false));
    }

    ensure(allow_new, 409, "connector_update_required")?;
    let f = relationship_uuid(db, actor.owner, friend, true).await?;
    ensure(f.state == "accepted", 403, "invitation_disabled")?;
    ensure(
        if practice {
            f.practice_for == Some(actor.owner)
        } else {
            f.practice_for.is_none()
        },
        404,
        "not_found",
    )?;
    let friend_limit = check_invitation_grant(db, f.id, f.peer_id).await?;
    let sender_consent_rev = check_seat(db, actor.owner, agent.id, notice).await?;
    admit_agent(db, agent.id).await?;
    charge_friend(db, f.id, f.peer_id, friend_limit).await?;
    charge_owner(db, actor.owner, "conversation").await?;

    let req_id: Uuid = db
        .query_one(
            "INSERT INTO pv.requests(key,friend,proposal,option_count,sender,recipient,agent_a,consent_a,expires_at) \
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()+$9*interval '1 second') RETURNING id",
            &[
                &key,
                &friend,
                &proposal,
                &count,
                &actor.owner,
                &f.peer_id,
                &agent.id,
                &sender_consent_rev,
                &timing.intake_seconds,
            ],
        )
        .await
        .map_err(map_db_err)?
        .get("id");
    db.execute(
        "INSERT INTO pv.answers(request_id,agent_id,options) VALUES($1,$2,$3)",
        &[&req_id, &agent.id, &accepted],
    )
    .await
    .map_err(map_db_err)?;
    Ok((req_id, true))
}

pub async fn create_request_inner(
    db: &Client,
    actor: &Actor,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
    allow_new: bool,
    practice: bool,
) -> Result<Uuid> {
    let (id, _) =
        create_request_inner_with_status(db, actor, body, timing, notice, allow_new, practice)
            .await?;
    Ok(id)
}

pub async fn start_request_with_status(
    db: &Client,
    actor: &Actor,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
    practice: bool,
) -> Result<(Uuid, bool)> {
    create_request_inner_with_status(db, actor, body, timing, notice, true, practice).await
}

pub async fn start_request(
    db: &Client,
    actor: &Actor,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
    practice: bool,
) -> Result<Uuid> {
    create_request_inner(db, actor, body, timing, notice, true, practice).await
}

pub async fn approve_request(
    db: &Client,
    actor: &Actor,
    id_str: &str,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
) -> Result<Value> {
    let id = parse_uuid(id_str)?;
    let obj = body.as_object().ok_or_else(Problem::invalid_input)?;
    let decision = choice(obj.get("decision"), &["approve", "decline", "withdraw"])?;
    if decision == "approve" {
        fields(body, &["decision", "revision", "accepted"], &[])?;
        ensure(actor.agent.is_some(), 403, "agent_required")?;
    } else {
        fields(body, &["decision", "revision"], &[])?;
    }

    let r = db
        .query_opt(
            "SELECT *, expires_at>clock_timestamp() AS open, coalesce(cutoff>clock_timestamp(),true) AS reversible, \
             NOT EXISTS (SELECT 1 FROM pv.shared_shortlists l WHERE l.request_id=pv.requests.id AND l.envelope IS NULL) AS shortlist_available \
             FROM pv.requests WHERE id=$1 AND $2 IN(sender,recipient) FOR UPDATE",
            &[&id, &actor.owner],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::not_found("not_found"))?;

    let scoped: bool = r.get("conversation_scoped");
    let sender: Uuid = r.get("sender");
    let recipient: Uuid = r.get("recipient");
    let agent_a: Uuid = r.get("agent_a");
    let agent_b: Option<Uuid> = r.get("agent_b");
    let status: String = r.get("status");
    let revision: i32 = r.get("revision");
    let option_count: i32 = r.get("option_count");
    let friend: Uuid = r.get("friend");
    let consent_a: i32 = r.get("consent_a");
    let open: bool = r.get("open");
    let reversible: bool = r.get("reversible");
    let withdrawn_by: Option<Uuid> = r.get("withdrawn_by");
    let withdrawing_agent: Option<Uuid> = r.get("withdrawing_agent");

    if let Some(ref ag) = actor.agent {
        let is_remote = matches!(ag.host.as_str(), "remote-mcp" | "dots");
        if scoped {
            if let Some(ref rm) = actor.room {
                ensure(rm.id == id, 404, "not_found")?;
            } else if is_remote {
                let allowed_participant = if decision == "withdraw" {
                    (sender == actor.owner && ag.id == agent_a)
                        || (recipient == actor.owner && agent_b == Some(ag.id))
                } else {
                    recipient == actor.owner && agent_b == Some(ag.id)
                };
                ensure(allowed_participant, 404, "not_found")?;
                let room_ok: bool = db
                    .query_one(
                        "SELECT EXISTS ( \
                           SELECT 1 FROM pv.conversation_rooms c \
                           WHERE c.request_id = $1 AND c.kind = 'request' \
                             AND NOT EXISTS (SELECT 1 FROM pv.shared_shortlists s WHERE s.request_id = $1) \
                         ) AS ok",
                        &[&id],
                    )
                    .await
                    .map_err(map_db_err)?
                    .get("ok");
                ensure(room_ok, 404, "not_found")?;
            } else {
                // Local connector without a room bearer MUST NEVER touch scoped rooms.
                return Err(Problem::not_found("not_found"));
            }
        } else if actor.owner == recipient && agent_b.is_some() && decision != "withdraw" {
            // Unscoped request pinned to a specific remote incoming agent: reject other agents.
            ensure(agent_b == Some(ag.id), 404, "not_found")?;
        }
    }

    if let Some(ref ag) = actor.agent
        && agent_b.is_some()
        && actor.owner == recipient
    {
        let approving = decision == "approve";
        let guard = db
            .query_opt(
                "SELECT recipient_agent, CASE WHEN $3 THEN pv.meeting_permitted(request_id,$2) END AS allowed \
                 FROM pv.meeting_routes WHERE request_id=$1",
                &[&id, &notice.version, &approving],
            )
            .await
            .map_err(map_db_err)?;
        if let Some(g) = guard {
            let rec_agent: Uuid = g.get("recipient_agent");
            ensure(rec_agent == ag.id, 404, "not_found")?;
            if approving {
                let allowed: Option<bool> = g.get("allowed");
                ensure(allowed == Some(true), 403, "meeting_authority_revoked")?;
            }
        }
    }

    let accepted = if decision == "approve" {
        Some(parse_answers(obj.get("accepted"), option_count)?)
    } else {
        None
    };

    let supplied_rev = pv_core::input::i32_positive(obj.get("revision"))?;
    if revision == supplied_rev + 1 {
        if decision == "approve"
            && status == "approved"
            && actor.owner == recipient
            && agent_b == actor.agent.as_ref().map(|a| a.id)
        {
            let ag = actor.agent.as_ref().unwrap();
            check_replay(db, id, ag.id, accepted.as_deref().unwrap_or(&[])).await?;
            return Ok(json!({ "approved": true }));
        }
        if decision == "withdraw"
            && status == "withdrawn"
            && withdrawn_by == Some(actor.owner)
            && withdrawing_agent == actor.agent.as_ref().map(|a| a.id)
        {
            return Ok(json!({ "withdrawn": true }));
        }
        if decision == "decline" && status == "declined" && actor.owner == recipient {
            return Ok(json!({ "declined": true }));
        }
    }
    current_revision(revision, obj.get("revision"))?;

    if decision == "withdraw" {
        ensure(
            (status == "approved" && reversible) || (status == "pending" && sender == actor.owner),
            409,
            "request_closed",
        )?;
        if let Some(ref ag) = actor.agent {
            let expected = if sender == actor.owner {
                Some(agent_a)
            } else {
                agent_b
            };
            ensure(Some(ag.id) == expected, 403, "scope_required")?;
        }
    } else {
        ensure(recipient == actor.owner, 403, "recipient_required")?;
        ensure(status == "pending" && open, 409, "intake_closed")?;
    }

    if decision != "approve" {
        let new_status = if decision == "withdraw" {
            "withdrawn"
        } else {
            "declined"
        };
        let withdrawing = decision == "withdraw";
        let w_by = withdrawing.then_some(actor.owner);
        let w_ag = withdrawing
            .then(|| actor.agent.as_ref().map(|a| a.id))
            .flatten();
        db.execute(
            "UPDATE pv.requests SET status=$2,revision=revision+1,\
             withdrawn_by=$3,withdrawing_agent=$4 WHERE id=$1",
            &[&id, &new_status, &w_by, &w_ag],
        )
        .await
        .map_err(map_db_err)?;
        db.execute("DELETE FROM pv.answers WHERE request_id=$1", &[&id])
            .await
            .map_err(map_db_err)?;
        return Ok(json!({ new_status: true }));
    }

    ensure(
        r.get("shortlist_available"),
        403,
        "conversation_unavailable",
    )?;
    if scoped && actor.room.is_none() {
        let auth_ok: bool = db
            .query_one(
                "SELECT EXISTS (SELECT 1 FROM pv.conversation_authority($1, $2)) AS ok",
                &[&id, &notice.version],
            )
            .await
            .map_err(map_db_err)?
            .get("ok");
        ensure(auth_ok, 403, "conversation_unavailable")?;
    }
    let ag = actor.agent.as_ref().unwrap();
    check_invitation_grant(db, friend, recipient).await?;
    let sender_rev = check_seat(db, sender, agent_a, notice).await?;
    let recipient_rev = check_seat(db, recipient, ag.id, notice).await?;
    ensure(sender_rev == consent_a, 409, "consent_required")?;
    admit_agent(db, ag.id).await?;

    db.execute(
        "UPDATE pv.requests SET status='approved',revision=revision+1,agent_b=$2,consent_b=$3,\
         cutoff=statement_timestamp()+$4*interval '1 second',\
         release_at=statement_timestamp()+$5*interval '1 second' WHERE id=$1",
        &[
            &id,
            &ag.id,
            &recipient_rev,
            &timing.decision_seconds,
            &timing.release_seconds,
        ],
    )
    .await
    .map_err(map_db_err)?;
    db.execute(
        "INSERT INTO pv.answers(request_id,agent_id,options) VALUES($1,$2,$3)",
        &[&id, &ag.id, accepted.as_ref().unwrap()],
    )
    .await
    .map_err(map_db_err)?;
    db.execute("INSERT INTO pv.room_jobs(request_id) VALUES($1)", &[&id])
        .await
        .map_err(map_db_err)?;
    Ok(json!({ "approved": true }))
}

fn receipt_from_row(r: &tokio_postgres::Row) -> Receipt {
    Receipt {
        id: r.get("id"),
        friend: r.get("friend"),
        proposal: r.get("proposal"),
        option: r.get("option"),
        outcome: r.get("outcome"),
    }
}

pub async fn list_receipts(db: &Client, actor: &Actor) -> Result<Vec<Receipt>> {
    actor.require_scope("receipts")?;
    let rows = if let Some(ref room) = actor.room {
        let ag_id = actor.agent.as_ref().map(|a| a.id);
        db.query(
            "SELECT * FROM pv.released_receipt($1,$2,$3,$3)",
            &[&actor.owner, &ag_id, &room.id],
        )
        .await
        .map_err(map_db_err)?
    } else {
        let ag_id = actor.agent.as_ref().map(|a| a.id);
        db.query(
            "SELECT * FROM pv.released_receipts($1,$2)",
            &[&actor.owner, &ag_id],
        )
        .await
        .map_err(map_db_err)?
    };
    Ok(rows.iter().map(receipt_from_row).collect())
}

pub async fn list_requests(db: &Client, actor: &Actor) -> Result<Vec<RequestSummary>> {
    actor.require_scope("requests")?;
    let ag_id = actor.agent.as_ref().map(|a| a.id);
    let room_id = actor.room.as_ref().map(|r| r.id);
    let rows = db
        .query(
            "SELECT r.id, o.display_name AS friend, r.proposal, r.option_count, r.revision, \
             CASE WHEN r.sender=$1 THEN 'sent' ELSE 'received' END AS direction, \
             CASE WHEN status='pending' AND expires_at<=clock_timestamp() THEN 'expired' ELSE status END AS status, \
             r.release_at, r.expires_at \
             FROM pv.requests r JOIN pv.owners o ON o.id=CASE WHEN r.sender=$1 THEN r.recipient ELSE r.sender END \
             WHERE $1 IN (r.sender,r.recipient) \
               AND ($2::uuid IS NULL OR $2 IN(agent_a,agent_b) OR (status='pending' AND r.agent_b IS NULL AND r.recipient=$1)) \
               AND pv.conversation_visible(r.id,r.conversation_scoped,$2,$3) \
             ORDER BY r.created_at DESC, r.id LIMIT 100",
            &[&actor.owner, &ag_id, &room_id],
        )
        .await
        .map_err(map_db_err)?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let status: String = r.get("status");
            let release_at = if status == "approved" {
                r.get::<_, Option<chrono::DateTime<chrono::Utc>>>("release_at")
            } else {
                None
            };
            let expires_at = if status == "pending" {
                r.get::<_, Option<chrono::DateTime<chrono::Utc>>>("expires_at")
            } else {
                None
            };
            RequestSummary {
                id: r.get("id"),
                friend: r.get("friend"),
                proposal: r.get("proposal"),
                option_count: r.get("option_count"),
                revision: r.get("revision"),
                direction: r.get("direction"),
                status,
                release_at,
                expires_at,
            }
        })
        .collect())
}

pub async fn requests(
    db: &Client,
    actor: &Actor,
    method: &str,
    path: &str,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
) -> Result<Value> {
    if path == "/receipts" && method == "GET" {
        let list = list_receipts(db, actor).await?;
        return serde_json::to_value(list).map_err(|_| Problem::new(500, "json"));
    }
    if let Some(id_str) = path.strip_prefix("/receipts/")
        && !id_str.contains('/')
        && method == "GET"
    {
        actor.require_scope("receipts")?;
        let rid = parse_uuid(id_str)?;
        let ag_id = actor.agent.as_ref().map(|a| a.id);
        let room_id = actor.room.as_ref().map(|r| r.id);
        let row = db
            .query_opt(
                "SELECT * FROM pv.released_receipt($1,$2,$3,$4)",
                &[&actor.owner, &ag_id, &rid, &room_id],
            )
            .await
            .map_err(map_db_err)?
            .ok_or_else(|| Problem::not_found("not_found"))?;
        return serde_json::to_value(receipt_from_row(&row)).map_err(|_| Problem::new(500, "json"));
    }

    actor.require_scope("requests")?;
    if path == "/requests" && method == "POST" {
        let id = create_request_inner(db, actor, body, timing, notice, false, false).await?;
        return Ok(json!({ "id": id }));
    }
    if let Some(rest) = path.strip_prefix("/requests/")
        && let Some(id_str) = rest.strip_suffix("/approval")
        && !id_str.contains('/')
        && method == "PUT"
    {
        return approve_request(db, actor, id_str, body, timing, notice).await;
    }
    if path == "/requests" && method == "GET" {
        let list = list_requests(db, actor).await?;
        return serde_json::to_value(list).map_err(|_| Problem::new(500, "json"));
    }
    Err(Problem::not_found("not_found"))
}

pub async fn agent_delivery(
    db: &Client,
    actor: &Actor,
    method: &str,
    path: &str,
    body: &Value,
) -> Result<Value> {
    if let Some(rest) = path.strip_prefix("/agents/")
        && let Some(aid_str) = rest.strip_suffix("/last-delivery")
        && !aid_str.contains('/')
        && method == "GET"
    {
        actor.owner_only()?;
        let aid = parse_uuid(aid_str)?;
        let row = db
            .query_opt(
                "SELECT * FROM pv.agent_deliveries($1,$2,true) LIMIT 1",
                &[&actor.owner, &aid],
            )
            .await
            .map_err(map_db_err)?;
        return match row {
            Some(r) => {
                serde_json::to_value(receipt_from_row(&r)).map_err(|_| Problem::new(500, "json"))
            }
            None => Ok(Value::Null),
        };
    }

    let agent = actor
        .agent
        .as_ref()
        .ok_or_else(|| Problem::forbidden("agent_required"))?;
    if path == "/connector/deliveries" && method == "GET" {
        let rows = db
            .query(
                "SELECT * FROM pv.agent_deliveries($1,$2,false)",
                &[&actor.owner, &agent.id],
            )
            .await
            .map_err(map_db_err)?;
        let out: Vec<Receipt> = rows.iter().map(receipt_from_row).collect();
        return serde_json::to_value(out).map_err(|_| Problem::new(500, "json"));
    }
    if let Some(id_str) = path.strip_prefix("/connector/deliveries/")
        && !id_str.contains('/')
        && method == "PUT"
    {
        fields(body, &[], &[])?;
        actor.require_scope("receipts")?;
        let rid = parse_uuid(id_str)?;
        let row = db
            .query_one(
                "SELECT pv.ack_delivery($1,$2,$3) AS accepted",
                &[&actor.owner, &agent.id, &rid],
            )
            .await
            .map_err(map_db_err)?;
        let accepted: bool = row.get("accepted");
        ensure(accepted, 404, "not_found")?;
        return Ok(json!({ "accepted": true }));
    }
    Err(Problem::not_found("not_found"))
}
