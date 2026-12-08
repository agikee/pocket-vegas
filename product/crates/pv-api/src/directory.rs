use std::collections::HashMap;

use chrono::{DateTime, Utc};
use pv_core::crypto::{digest_hex, random_token};
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{
    bool_val, choice, current_revision, fields, is_token43, parse_handle, string_val, strings_set,
    uuid_str,
};
use pv_core::model_provider::Notice;
use pv_core::readiness::{
    ReadinessAgent, ReadinessFriend, ReadinessGrant, ReadinessPeer, ReadinessState,
    agent_host_capabilities, owner_next_action, supports_agent_action,
};
use pv_core::types::{Actor, PublicAgent};
use pv_db::map_db_err;
use serde_json::{Value, json};
use tokio_postgres::{Client, Row};
use uuid::Uuid;

use crate::admission::charge_owner;

pub const SCOPES: [&str; 4] = ["friends", "access", "requests", "receipts"];
pub const HOSTS: [&str; 12] = pv_core::input::SUPPORTED_HOSTS;
pub const GRANT_FIELDS: [&str; 1] = ["invite"];

const READINESS_COLUMNS: &str = "c.verified_at, \
    a.isolation_checked_at>now()-interval '90 seconds' AS protected_live, \
    EXISTS(SELECT FROM pv.meeting_keys k WHERE k.agent=a.id) AS source_ready";

pub struct RelationshipRow {
    pub id: Uuid,
    pub sender: Uuid,
    pub recipient: Uuid,
    pub state: String,
    pub revision: i32,
    pub peer_id: Uuid,
    pub peer_name: String,
    pub peer_handle: String,
    pub practice_for: Option<Uuid>,
}

fn grant_json(g: Option<&Row>) -> Value {
    match g {
        Some(r) => json!({
            "invite": r.get::<_, bool>("invite"),
            "revision": r.get::<_, i32>("revision"),
        }),
        None => json!({ "invite": false, "revision": 0 }),
    }
}

pub async fn relationship(
    db: &Client,
    owner: Uuid,
    id_str: &str,
    lock: bool,
) -> Result<RelationshipRow> {
    let id = pv_core::input::parse_uuid(id_str)?;
    relationship_uuid(db, owner, id, lock).await
}

pub async fn relationship_uuid(
    db: &Client,
    owner: Uuid,
    id: Uuid,
    lock: bool,
) -> Result<RelationshipRow> {
    let lock_sql = if lock { " FOR UPDATE OF f" } else { "" };
    let r = db
        .query_opt(
            &format!(
                "SELECT f.*, peer.id AS peer_id, peer.display_name AS peer_name, \
                 peer.handle AS peer_handle, peer.practice_for \
                 FROM pv.friendships f JOIN pv.owners peer ON peer.id=CASE WHEN f.sender=$1 THEN f.recipient ELSE f.sender END \
                 WHERE f.id=$2 AND $1 IN(f.sender,f.recipient){lock_sql}"
            ),
            &[&owner, &id],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::not_found("not_found"))?;
    Ok(RelationshipRow {
        id: r.get("id"),
        sender: r.get("sender"),
        recipient: r.get("recipient"),
        state: r.get("state"),
        revision: r.get("revision"),
        peer_id: r.get("peer_id"),
        peer_name: r.get("peer_name"),
        peer_handle: r.get("peer_handle"),
        practice_for: r.get("practice_for"),
    })
}

async fn describe(db: &Client, owner: Uuid, f: &RelationshipRow) -> Result<Value> {
    let rows = db
        .query("SELECT * FROM pv.grants WHERE friendship=$1", &[&f.id])
        .await
        .map_err(map_db_err)?;
    let out_g = rows.iter().find(|g| g.get::<_, Uuid>("owner_id") == owner);
    let in_g = rows
        .iter()
        .find(|g| g.get::<_, Uuid>("owner_id") == f.peer_id);
    Ok(json!({
        "id": f.id,
        "peer": { "id": f.peer_id, "name": f.peer_name, "handle": f.peer_handle },
        "direction": if f.sender == owner { "sent" } else { "received" },
        "state": f.state,
        "revision": f.revision,
        "outgoing": grant_json(out_g),
        "incoming": grant_json(in_g),
    }))
}

pub async fn find_person(db: &Client, actor: &Actor, body: &Value) -> Result<Value> {
    actor.require_scope("friends")?;
    let obj = fields(body, &["handle"], &[])?;
    let h = parse_handle(obj.get("handle"), false)?;
    let person = db
        .query_opt(
            "SELECT display_name AS name, handle FROM pv.owners WHERE practice_for IS NULL AND handle=$1 AND id<>$2",
            &[&h, &actor.owner],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::not_found("not_found"))?;
    Ok(json!({
        "name": person.get::<_, String>("name"),
        "handle": person.get::<_, String>("handle"),
    }))
}

pub async fn resolve_friend(db: &Client, actor: &Actor, body: &Value) -> Result<Value> {
    actor.require_scope("friends")?;
    let obj = fields(body, &["query"], &[])?;
    let query = string_val(obj.get("query"), 1, 70)?;
    let by_handle = query.starts_with('@');
    let param = if by_handle {
        parse_handle(Some(&Value::String(query)), false)?
    } else {
        query
    };
    let cond = if by_handle {
        "p.handle=$2"
    } else {
        "(lower(p.display_name)=lower($2) OR lower(split_part(p.display_name,' ',1))=lower($2))"
    };
    let rows = db
        .query(
            &format!(
                "SELECT f.id, p.display_name AS name, p.handle FROM pv.friendships f \
                 JOIN pv.owners p ON p.id=CASE WHEN f.sender=$1 THEN f.recipient ELSE f.sender END \
                 WHERE p.practice_for IS NULL AND $1 IN (f.sender,f.recipient) AND f.state='accepted' \
                 AND {cond} ORDER BY p.handle"
            ),
            &[&actor.owner, &param],
        )
        .await
        .map_err(map_db_err)?;
    let matches: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.get::<_, Uuid>("id"),
                "name": r.get::<_, String>("name"),
                "handle": r.get::<_, String>("handle"),
            })
        })
        .collect();
    Ok(json!({ "matches": matches }))
}

pub async fn friends(
    db: &Client,
    actor: &Actor,
    method: &str,
    id: Option<&str>,
    action: Option<&str>,
    body: &Value,
) -> Result<Value> {
    if matches!(action, Some("access") | Some("field")) && method == "PUT" {
        actor.require_scope("access")?;
        if let Some(a) = &actor.agent {
            let id_uuid = id.map(pv_core::input::parse_uuid).transpose()?;
            ensure(
                a.access_friend == id_uuid && a.access_fields.iter().any(|f| f == "invite"),
                403,
                "delegation_limit",
            )?;
        }
    } else {
        actor.require_scope("friends")?;
    }

    if id.is_none() && method == "GET" {
        let rows = db
            .query(
                "SELECT f.*, p.id AS peer_id, p.display_name AS peer_name, p.handle AS peer_handle \
                 FROM pv.friendships f JOIN pv.owners p ON p.id=CASE WHEN f.sender=$1 THEN f.recipient ELSE f.sender END \
                 WHERE p.practice_for IS NULL AND $1 IN(f.sender,f.recipient) AND f.state<>'declined' \
                 ORDER BY p.display_name, f.id",
                &[&actor.owner],
            )
            .await
            .map_err(map_db_err)?;
        let fids: Vec<Uuid> = rows.iter().map(|r| r.get("id")).collect();
        let grants = db
            .query(
                "SELECT * FROM pv.grants WHERE friendship=ANY($1::uuid[])",
                &[&fids],
            )
            .await
            .map_err(map_db_err)?;
        let by_owner: HashMap<(Uuid, Uuid), &Row> = grants
            .iter()
            .map(|g| ((g.get("friendship"), g.get("owner_id")), g))
            .collect();
        let list: Vec<Value> = rows
            .iter()
            .map(|f| {
                let fid: Uuid = f.get("id");
                let sender: Uuid = f.get("sender");
                let peer_id: Uuid = f.get("peer_id");
                json!({
                    "id": fid,
                    "peer": {
                        "id": peer_id,
                        "name": f.get::<_, String>("peer_name"),
                        "handle": f.get::<_, String>("peer_handle"),
                    },
                    "direction": if sender == actor.owner { "sent" } else { "received" },
                    "state": f.get::<_, String>("state"),
                    "revision": f.get::<_, i32>("revision"),
                    "outgoing": grant_json(by_owner.get(&(fid, actor.owner)).copied()),
                    "incoming": grant_json(by_owner.get(&(fid, peer_id)).copied()),
                })
            })
            .collect();
        return Ok(Value::Array(list));
    }

    if id.is_none() && method == "POST" {
        let obj = fields(body, &[], &["shareCode", "handle"])?;
        ensure(
            obj.contains_key("shareCode") != obj.contains_key("handle"),
            400,
            "invalid_input",
        )?;
        let peer_row = if obj.contains_key("handle") {
            let h = parse_handle(obj.get("handle"), false)?;
            db.query_opt(
                "SELECT id FROM pv.owners WHERE practice_for IS NULL AND handle=$1",
                &[&h],
            )
            .await
            .map_err(map_db_err)?
        } else {
            let sc = uuid_str(obj.get("shareCode"))?;
            db.query_opt(
                "SELECT id FROM pv.owners WHERE practice_for IS NULL AND share_code=$1",
                &[&sc],
            )
            .await
            .map_err(map_db_err)?
        };
        let peer_id: Uuid = peer_row
            .map(|r| r.get("id"))
            .filter(|pid| *pid != actor.owner)
            .ok_or_else(|| Problem::not_found("not_found"))?;

        let mut pair = [actor.owner.to_string(), peer_id.to_string()];
        pair.sort();
        let lock_key = format!("{}/{}", pair[0], pair[1]);
        db.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,1))",
            &[&lock_key],
        )
        .await
        .map_err(map_db_err)?;

        let existing = db
            .query_opt(
                "SELECT id, state FROM pv.friendships \
                 WHERE least(sender,recipient)=least($1::uuid,$2::uuid) \
                 AND greatest(sender,recipient)=greatest($1::uuid,$2::uuid) FOR UPDATE",
                &[&actor.owner, &peer_id],
            )
            .await
            .map_err(map_db_err)?;
        let fid = if let Some(ex) = existing {
            let st: String = ex.get("state");
            ensure(st != "declined", 409, "request_closed")?;
            ex.get("id")
        } else {
            charge_owner(db, actor.owner, "friend").await?;
            db.query_one(
                "INSERT INTO pv.friendships(sender,recipient) VALUES($1,$2) RETURNING id",
                &[&actor.owner, &peer_id],
            )
            .await
            .map_err(map_db_err)?
            .get("id")
        };
        let rel = relationship_uuid(db, actor.owner, fid, false).await?;
        return describe(db, actor.owner, &rel).await;
    }

    let id_str = id.ok_or_else(|| Problem::not_found("not_found"))?;
    let f = relationship(db, actor.owner, id_str, method != "GET").await?;

    if action.is_none() && method == "PUT" {
        let obj = fields(body, &["decision", "revision"], &["invite"])?;
        let decision = choice(obj.get("decision"), &["accepted", "declined"])?;
        let mut explicit_invite: Option<bool> = None;
        if let Some(inv) = obj.get("invite") {
            ensure(decision == "accepted", 400, "invalid_input")?;
            let val = bool_val(Some(inv))?;
            if val && let Some(a) = &actor.agent {
                actor.require_scope("access")?;
                ensure(
                    a.access_friend == Some(f.id) && a.access_fields.iter().any(|k| k == "invite"),
                    403,
                    "delegation_limit",
                )?;
            }
            explicit_invite = Some(val);
        }
        ensure(f.recipient == actor.owner, 403, "recipient_required")?;
        current_revision(f.revision, obj.get("revision"))?;
        ensure(f.state == "pending", 409, "request_closed")?;
        db.execute(
            "UPDATE pv.friendships SET state=$2,revision=revision+1 WHERE id=$1",
            &[&f.id, &decision],
        )
        .await
        .map_err(map_db_err)?;
        if decision == "accepted" {
            let defaults = db
                .query(
                    "SELECT id, default_invite, default_profile_fields \
                     FROM pv.owners WHERE id IN ($1, $2) ORDER BY id FOR SHARE",
                    &[&f.sender, &f.recipient],
                )
                .await
                .map_err(map_db_err)?;
            let find_default = |uid: Uuid| -> (bool, Vec<String>) {
                defaults
                    .iter()
                    .find(|r| r.get::<_, Uuid>("id") == uid)
                    .map(|r| (r.get("default_invite"), r.get("default_profile_fields")))
                    .unwrap_or((true, vec![]))
            };
            let (sender_invite, sender_fields) = find_default(f.sender);
            let (recipient_default_invite, recipient_fields) = find_default(f.recipient);
            let recipient_invite = explicit_invite.unwrap_or(recipient_default_invite);
            db.execute(
                "INSERT INTO pv.grants(friendship,owner_id,invite,profile_fields,profile_inherits_default) \
                 VALUES($1,$2,$3,$4,true),($1,$5,$6,$7,true)",
                &[
                    &f.id,
                    &f.sender,
                    &sender_invite,
                    &sender_fields,
                    &f.recipient,
                    &recipient_invite,
                    &recipient_fields,
                ],
            )
            .await
            .map_err(map_db_err)?;
        }
        let updated = relationship_uuid(db, actor.owner, f.id, false).await?;
        return describe(db, actor.owner, &updated).await;
    }

    if action == Some("field") && method == "PUT" {
        ensure(f.state == "accepted", 404, "not_found")?;
        let obj = fields(body, &["revision", "field", "enabled"], &[])?;
        let field = choice(obj.get("field"), &GRANT_FIELDS)?;
        let enabled = bool_val(obj.get("enabled"))?;
        if let Some(a) = &actor.agent {
            ensure(
                a.access_fields.iter().any(|k| k == field),
                403,
                "delegation_limit",
            )?;
        }
        let before = db
            .query_one(
                "SELECT * FROM pv.grants WHERE friendship=$1 AND owner_id=$2 FOR UPDATE",
                &[&f.id, &actor.owner],
            )
            .await
            .map_err(map_db_err)?;
        current_revision(before.get("revision"), obj.get("revision"))?;
        let cur: bool = before.get(field);
        if cur != enabled {
            db.execute(
                &format!(
                    "UPDATE pv.grants SET {field}=$3,revision=revision+1 WHERE friendship=$1 AND owner_id=$2"
                ),
                &[&f.id, &actor.owner, &enabled],
            )
            .await
            .map_err(map_db_err)?;
        }
        return Ok(json!({ "saved": true }));
    }

    ensure(
        f.state == "accepted" && action == Some("access"),
        404,
        "not_found",
    )?;
    if method == "GET" {
        return describe(db, actor.owner, &f).await;
    }
    ensure(method == "PUT", 404, "not_found")?;
    let obj = fields(body, &["invite", "revision"], &[])?;
    let before = db
        .query_one(
            "SELECT * FROM pv.grants WHERE friendship=$1 AND owner_id=$2 FOR UPDATE",
            &[&f.id, &actor.owner],
        )
        .await
        .map_err(map_db_err)?;
    current_revision(before.get("revision"), obj.get("revision"))?;
    let invite_val = bool_val(obj.get("invite"))?;
    let prev_invite: bool = before.get("invite");
    if let Some(a) = &actor.agent
        && invite_val != prev_invite
    {
        ensure(
            a.access_friend == Some(f.id) && a.access_fields.iter().any(|k| k == "invite"),
            403,
            "delegation_limit",
        )?;
    }
    if prev_invite != invite_val {
        db.execute(
            "UPDATE pv.grants SET invite=$3,revision=revision+1 WHERE friendship=$1 AND owner_id=$2",
            &[&f.id, &actor.owner, &invite_val],
        )
        .await
        .map_err(map_db_err)?;
    }
    if let Some(a) = &actor.agent
        && !a.scopes.iter().any(|s| s == "friends")
    {
        return Ok(json!({ "saved": true }));
    }
    describe(db, actor.owner, &f).await
}

pub async fn delegation(db: &Client, actor: &Actor) -> Result<Value> {
    let a = actor
        .agent
        .as_ref()
        .ok_or_else(|| Problem::forbidden("agent_required"))?;
    let Some(friend_id) = a.access_friend else {
        return Ok(json!({ "id": a.id, "target": Value::Null }));
    };
    if !a.scopes.iter().any(|s| s == "access") {
        return Ok(json!({ "id": a.id, "target": Value::Null }));
    }
    let friend = relationship_uuid(db, actor.owner, friend_id, false).await?;
    let g = db
        .query_opt(
            "SELECT * FROM pv.grants WHERE friendship=$1 AND owner_id=$2",
            &[&friend.id, &actor.owner],
        )
        .await
        .map_err(map_db_err)?;
    let Some(g) = g else {
        return Ok(json!({ "id": a.id, "target": Value::Null }));
    };
    if friend.state != "accepted" {
        return Ok(json!({ "id": a.id, "target": Value::Null }));
    }
    let edits_profile = a.access_fields.iter().any(|f| f == "profile")
        && agent_host_capabilities(&a.host).native_chat;

    let mut peer = serde_json::Map::new();
    peer.insert("name".into(), Value::from(friend.peer_name));
    if edits_profile {
        peer.insert("handle".into(), Value::from(friend.peer_handle));
    }

    let mut outgoing = serde_json::Map::new();
    outgoing.insert("revision".into(), Value::from(g.get::<_, i32>("revision")));
    if a.access_fields.iter().any(|k| k == "invite") {
        outgoing.insert("invite".into(), Value::from(g.get::<_, bool>("invite")));
    }

    let mut target = serde_json::Map::new();
    target.insert("id".into(), Value::from(friend.id.to_string()));
    target.insert("state".into(), Value::from(friend.state));
    target.insert("peer".into(), Value::Object(peer));
    target.insert("outgoing".into(), Value::Object(outgoing));
    if edits_profile {
        target.insert("profileEditing".into(), Value::from(true));
    }
    Ok(json!({ "id": a.id, "target": Value::Object(target) }))
}

pub fn public_agent_from_row(
    a: &Row,
    pairing_code: Option<String>,
    plugin_url: Option<String>,
) -> PublicAgent {
    let host: String = a.get("host");
    let raw_scopes: Vec<String> = a.get("scopes");
    let scopes: Vec<String> = raw_scopes
        .into_iter()
        .filter(|s| supports_agent_action(&host, s))
        .collect();
    let revoked_at: Option<DateTime<Utc>> = a.get("revoked_at");
    let linked_at: Option<DateTime<Utc>> = a.get("linked_at");
    let pairing_until: Option<DateTime<Utc>> = a.get("pairing_until");
    let state = if revoked_at.is_some() {
        "revoked"
    } else if linked_at.is_some() {
        "linked"
    } else if pairing_until.is_some_and(|t| t > Utc::now()) {
        "pairing"
    } else {
        "expired"
    };
    let verified_at: Option<DateTime<Utc>> = a.try_get("verified_at").ok().flatten();
    let isolation_verified: bool = a
        .try_get::<_, Option<bool>>("protected_live")
        .ok()
        .flatten()
        .unwrap_or(false);
    let source_ready: bool = a
        .try_get::<_, Option<bool>>("source_ready")
        .ok()
        .flatten()
        .unwrap_or(false);

    PublicAgent {
        id: a.get("id"),
        name: a.get("name"),
        scopes,
        access_friend: a.get("access_friend"),
        access_fields: a.get("access_fields"),
        revision: a.get("revision"),
        host: host.clone(),
        verified_at,
        isolation_verified,
        source_ready,
        state: state.to_string(),
        pairing_code,
        plugin_url: if host == "dots" { plugin_url } else { None },
    }
}

pub async fn agent_next_action(
    db: &Client,
    actor: &Actor,
    intent: &str,
    protected_launch: bool,
    notice: &Notice,
) -> Result<Value> {
    let a_ref = actor
        .agent
        .as_ref()
        .filter(|_| actor.room.is_none())
        .ok_or_else(|| Problem::forbidden("paired_connection_required"))?;
    let row = db
        .query_opt(
            &format!(
                "SELECT a.*, {READINESS_COLUMNS}, \
                 (o.consent_allowed AND o.consent_version=$2) AS consent_current \
                 FROM pv.agents a JOIN pv.owners o ON o.id=a.owner_id \
                 LEFT JOIN pv.agent_checks c ON c.agent=a.id \
                 WHERE a.id=$1 AND a.owner_id=$3 AND a.revoked_at IS NULL"
            ),
            &[&a_ref.id, &notice.version, &actor.owner],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::forbidden("paired_connection_required"))?;

    let mut pub_agent = public_agent_from_row(&row, None, None);
    let consent_current: bool = row.get("consent_current");
    let raw_scopes: Vec<String> = row.get("scopes");
    let directory_delegated = raw_scopes.iter().any(|s| s == "friends");
    let caps = agent_host_capabilities(&pub_agent.host);
    let is_hosted_decision = matches!(pub_agent.host.as_str(), "remote-mcp" | "dots");
    let protected_live = pub_agent.isolation_verified;
    let can_coordinate = (!caps.native_chat || protected_live)
        && (is_hosted_decision || !caps.hosted)
        && consent_current
        && raw_scopes.iter().any(|s| s == "requests")
        && raw_scopes.iter().any(|s| s == "receipts");
    pub_agent.isolation_verified = if caps.hosted {
        false
    } else {
        protected_launch && protected_live
    };

    let mut readiness_friends = Vec::new();
    if intent == "friend" && directory_delegated && can_coordinate {
        let list_val = friends(db, actor, "GET", None, None, &json!({})).await?;
        if let Some(arr) = list_val.as_array() {
            for item in arr {
                let fid = item["id"]
                    .as_str()
                    .and_then(|s| Uuid::parse_str(s).ok())
                    .unwrap_or_default();
                readiness_friends.push(ReadinessFriend {
                    id: fid,
                    state: item["state"].as_str().unwrap_or("").to_string(),
                    direction: item["direction"].as_str().unwrap_or("").to_string(),
                    peer: ReadinessPeer {
                        name: item["peer"]["name"].as_str().unwrap_or("").to_string(),
                        handle: item["peer"]["handle"].as_str().map(str::to_string),
                    },
                    incoming: ReadinessGrant {
                        invite: item["incoming"]["invite"].as_bool().unwrap_or(false),
                    },
                    can_route_meeting: None,
                    can_route_conversation: None,
                });
            }
        }
        if is_hosted_decision {
            for peer in readiness_friends
                .iter_mut()
                .filter(|f| f.state == "accepted" && f.incoming.invite)
            {
                let avail: bool = db
                    .query_one(
                        "SELECT EXISTS(SELECT FROM pv.conversation_destination($1,$2,$3)) AS available",
                        &[&pub_agent.id, &peer.id, &notice.version],
                    )
                    .await
                    .map_err(map_db_err)?
                    .get("available");
                peer.can_route_conversation = Some(avail);
            }
        } else if pub_agent.source_ready
            && let Some(peer) = readiness_friends
                .iter_mut()
                .find(|f| f.state == "accepted" && f.incoming.invite)
        {
            let avail: bool = db
                .query_one(
                    "SELECT EXISTS(SELECT FROM pv.lock_meeting_route($1,$2,$3)) AS available",
                    &[&pub_agent.id, &peer.id, &notice.version],
                )
                .await
                .map_err(map_db_err)?
                .get("available");
            peer.can_route_meeting = Some(avail);
        }
    }

    let verified_at = pub_agent.verified_at.map(|t| t.to_rfc3339()).or_else(|| {
        (caps.hosted && pub_agent.state == "linked").then(|| "authenticated".to_string())
    });

    let state = ReadinessState {
        agents: vec![ReadinessAgent {
            id: pub_agent.id,
            name: pub_agent.name,
            host: pub_agent.host,
            state: pub_agent.state,
            verified_at,
            scopes: pub_agent.scopes,
            isolation_verified: pub_agent.isolation_verified,
            source_ready: pub_agent.source_ready,
        }],
        friends: readiness_friends,
        directory_delegated: Some(directory_delegated),
        consent_allowed: consent_current,
        onboarding_mode: false,
        has_results: false,
    };
    let next = owner_next_action(&state, intent);
    serde_json::to_value(next).map_err(|_| Problem::new(500, "json"))
}

async fn clear_incoming(db: &Client, owner: Uuid, agent: Uuid) -> Result<()> {
    db.execute(
        "UPDATE pv.owners SET incoming_agent=NULL,incoming_rev=incoming_rev+1 \
         WHERE id=$1 AND incoming_agent=$2",
        &[&owner, &agent],
    )
    .await
    .map_err(map_db_err)?;
    Ok(())
}

pub async fn agents(
    db: &Client,
    actor: &Actor,
    method: &str,
    id: Option<&str>,
    body: &Value,
    plugin_url: Option<&str>,
) -> Result<Value> {
    actor.owner_only()?;
    if method == "GET" && id.is_none() {
        let rows = db
            .query(
                &format!(
                    "SELECT a.*, {READINESS_COLUMNS} FROM pv.agents a \
                     LEFT JOIN pv.agent_checks c ON c.agent=a.id \
                     WHERE owner_id=$1 AND revoked_at IS NULL ORDER BY name, id"
                ),
                &[&actor.owner],
            )
            .await
            .map_err(map_db_err)?;
        let out: Vec<PublicAgent> = rows
            .iter()
            .map(|r| public_agent_from_row(r, None, None))
            .collect();
        return serde_json::to_value(out).map_err(|_| Problem::new(500, "json"));
    }

    let existing: Option<Row> = if let Some(id_str) = id {
        let aid = pv_core::input::parse_uuid(id_str)?;
        let a = db
            .query_opt(
                "SELECT * FROM pv.agents WHERE id=$1 AND owner_id=$2 AND revoked_at IS NULL FOR UPDATE",
                &[&aid, &actor.owner],
            )
            .await
            .map_err(map_db_err)?
            .ok_or_else(|| Problem::not_found("not_found"))?;
        if method == "DELETE" {
            let obj = fields(body, &["revision"], &[])?;
            current_revision(a.get("revision"), obj.get("revision"))?;
            db.execute(
                "UPDATE pv.agents SET token_hash=NULL,pairing_hash=NULL,revoked_at=clock_timestamp(),revision=revision+1 WHERE id=$1",
                &[&aid],
            )
            .await
            .map_err(map_db_err)?;
            let host: String = a.get("host");
            if matches!(host.as_str(), "remote-mcp" | "dots" | "muse") {
                db.execute("DELETE FROM pv.hosted_grants WHERE agent=$1", &[&aid])
                    .await
                    .map_err(map_db_err)?;
            }
            clear_incoming(db, actor.owner, aid).await?;
            return Ok(json!({ "disconnected": true }));
        }
        Some(a)
    } else {
        None
    };

    ensure(
        (id.is_none() && method == "POST") || (id.is_some() && method == "PUT"),
        404,
        "not_found",
    )?;
    let obj = if existing.is_some() {
        fields(
            body,
            &["name", "scopes", "revision"],
            &["accessFriend", "accessFields"],
        )?
    } else {
        fields(
            body,
            &["name", "scopes"],
            &["accessFriend", "accessFields", "host"],
        )?
    };

    if let Some(ref a) = existing {
        current_revision(a.get("revision"), obj.get("revision"))?;
    }
    let host = if let Some(ref a) = existing {
        a.get::<_, String>("host")
    } else {
        match obj.get("host") {
            Some(v) => choice(Some(v), &HOSTS)?.to_string(),
            None => "generic".to_string(),
        }
    };
    let name = string_val(obj.get("name"), 1, 60)?;
    let caps: Vec<String> = strings_set(obj.get("scopes"), &SCOPES)?
        .into_iter()
        .filter(|k| supports_agent_action(&host, k))
        .collect();
    let target: Option<Uuid> = match obj.get("accessFriend") {
        None | Some(Value::Null) => None,
        other => Some(uuid_str(other)?),
    };
    let allowed_fields_pool: Vec<&str> = if agent_host_capabilities(&host).native_chat {
        vec!["invite", "profile"]
    } else {
        vec!["invite"]
    };
    let allowed = match obj.get("accessFields") {
        None => vec![],
        other => strings_set(other, &allowed_fields_pool)?,
    };
    let has_access = caps.iter().any(|k| k == "access");
    ensure(
        if has_access {
            target.is_some() && !allowed.is_empty()
        } else {
            target.is_none() && allowed.is_empty()
        },
        400,
        "invalid_input",
    )?;
    if let Some(tid) = target {
        let friend = relationship_uuid(db, actor.owner, tid, false).await?;
        ensure(
            friend.state == "accepted" && friend.practice_for.is_none(),
            400,
            "invalid_input",
        )?;
    }

    if let Some(a) = existing {
        let aid: Uuid = a.get("id");
        if !caps.iter().any(|k| k == "requests") || !caps.iter().any(|k| k == "receipts") {
            clear_incoming(db, actor.owner, aid).await?;
        }
        let updated = db
            .query_one(
                "UPDATE pv.agents SET name=$2,scopes=$3,access_friend=$4,access_fields=$5,revision=revision+1 \
                 WHERE id=$1 RETURNING *,(SELECT verified_at FROM pv.agent_checks WHERE agent=$1) AS verified_at",
                &[&aid, &name, &caps, &target, &allowed],
            )
            .await
            .map_err(map_db_err)?;
        let out = public_agent_from_row(&updated, None, None);
        return serde_json::to_value(out).map_err(|_| Problem::new(500, "json"));
    }

    let code = random_token();
    let code_hash = digest_hex(&code);
    let inserted = db
        .query_one(
            "INSERT INTO pv.agents(owner_id,name,scopes,access_friend,access_fields,pairing_hash,host,pairing_until) \
             VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+interval '10 minutes') RETURNING *",
            &[&actor.owner, &name, &caps, &target, &allowed, &code_hash, &host],
        )
        .await
        .map_err(map_db_err)?;
    let out = public_agent_from_row(&inserted, Some(code), plugin_url.map(str::to_string));
    serde_json::to_value(out).map_err(|_| Problem::new(500, "json"))
}

pub async fn renew_pairing(
    db: &Client,
    actor: &Actor,
    id_str: &str,
    body: &Value,
    plugin_url: Option<&str>,
) -> Result<Value> {
    actor.owner_only()?;
    let obj = fields(body, &["revision"], &[])?;
    let aid = pv_core::input::parse_uuid(id_str)?;
    let agent = db
        .query_opt(
            "SELECT * FROM pv.agents WHERE id=$1 AND owner_id=$2 AND revoked_at IS NULL FOR UPDATE",
            &[&aid, &actor.owner],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::not_found("not_found"))?;
    current_revision(agent.get("revision"), obj.get("revision"))?;
    let linked: Option<DateTime<Utc>> = agent.get("linked_at");
    ensure(linked.is_none(), 409, "already_linked")?;
    let host: String = agent.get("host");
    if matches!(host.as_str(), "remote-mcp" | "dots" | "muse") {
        db.execute("DELETE FROM pv.hosted_grants WHERE agent=$1", &[&aid])
            .await
            .map_err(map_db_err)?;
    }
    let code = random_token();
    let code_hash = digest_hex(&code);
    let updated = db
        .query_one(
            "UPDATE pv.agents SET pairing_hash=$2,pairing_until=clock_timestamp()+interval '10 minutes',\
             revision=revision+1 WHERE id=$1 RETURNING *",
            &[&aid, &code_hash],
        )
        .await
        .map_err(map_db_err)?;
    let out = public_agent_from_row(&updated, Some(code), plugin_url.map(str::to_string));
    serde_json::to_value(out).map_err(|_| Problem::new(500, "json"))
}

pub async fn pair(db: &Client, body: &Value) -> Result<Value> {
    let obj = fields(body, &["code"], &["agentId", "host"])?;
    let code = obj
        .get("code")
        .and_then(Value::as_str)
        .filter(|s| is_token43(s))
        .ok_or_else(|| Problem::unauthorized("invalid_pairing"))?;
    let agent_id: Option<Uuid> = match obj.get("agentId") {
        None => None,
        other => Some(uuid_str(other)?),
    };
    let host: Option<&str> = match obj.get("host") {
        None => None,
        other => Some(choice(other, &HOSTS)?),
    };
    let secret = random_token();
    let code_hash = digest_hex(code);
    let secret_hash = digest_hex(&secret);
    let row = db
        .query_opt(
            "UPDATE pv.agents SET pairing_hash=NULL,pairing_until=NULL,linked_at=clock_timestamp(),\
             token_hash=$2,revision=revision+1 \
             WHERE pairing_hash=$1 AND pairing_until>clock_timestamp() AND revoked_at IS NULL \
             AND host NOT IN ('remote-mcp','dots','muse') \
             AND ($3::uuid IS NULL OR id=$3) AND ($4::text IS NULL OR host=$4) RETURNING *",
            &[&code_hash, &secret_hash, &agent_id, &host],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::unauthorized("invalid_pairing"))?;
    let owner_id: Uuid = row.get("owner_id");
    let paired_id: Uuid = row.get("id");
    let paired_scopes: Vec<String> = row.get("scopes");
    if paired_scopes.iter().any(|s| s == "requests")
        && paired_scopes.iter().any(|s| s == "receipts")
    {
        db.execute(
            "UPDATE pv.owners SET incoming_agent=$2,incoming_rev=incoming_rev+1 \
             WHERE id=$1 AND incoming_agent IS NULL",
            &[&owner_id, &paired_id],
        )
        .await
        .map_err(map_db_err)?;
    }
    let pub_agent = public_agent_from_row(&row, None, None);
    Ok(json!({
        "agent": pub_agent,
        "ownerId": owner_id,
        "token": secret,
    }))
}

pub async fn connection_status_readonly(db: &Client, actor: &Actor) -> Result<Value> {
    let a = actor
        .agent
        .as_ref()
        .ok_or_else(|| Problem::forbidden("agent_required"))?;
    let row = db
        .query_one(
            "SELECT o.handle, c.verified_at \
             FROM pv.owners o \
             LEFT JOIN pv.agent_checks c ON c.agent=$2 \
             WHERE o.id=$1",
            &[&actor.owner, &a.id],
        )
        .await
        .map_err(map_db_err)?;
    let verified_at: Option<DateTime<Utc>> = row.get("verified_at");
    Ok(json!({
        "id": a.id,
        "name": a.name,
        "host": a.host,
        "handle": row.get::<_, String>("handle"),
        "connected": true,
        "verifiedAt": verified_at.map(|t| t.to_rfc3339()),
    }))
}

pub async fn connection_status(db: &Client, actor: &Actor) -> Result<Value> {
    let a = actor
        .agent
        .as_ref()
        .ok_or_else(|| Problem::forbidden("agent_required"))?;
    db.execute(
        "INSERT INTO pv.agent_checks(agent) VALUES($1) ON CONFLICT DO NOTHING",
        &[&a.id],
    )
    .await
    .map_err(map_db_err)?;
    let owner = db
        .query_one("SELECT handle FROM pv.owners WHERE id=$1", &[&actor.owner])
        .await
        .map_err(map_db_err)?;
    Ok(json!({
        "id": a.id,
        "name": a.name,
        "host": a.host,
        "handle": owner.get::<_, String>("handle"),
        "connected": true,
    }))
}
