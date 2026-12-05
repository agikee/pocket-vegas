use std::collections::BTreeSet;

use chrono::{DateTime, Utc};
use deadpool_postgres::Pool;
use http::HeaderMap;
use pv_core::crypto::{digest_hex, encode_password, random_token, verify_password};
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{
    bool_val, current_revision, fields, is_profile_key, is_token43, is_valid_email, parse_handle,
    string_val, uuid_str,
};
use pv_core::model_provider::Notice;
use pv_core::types::{
    Actor, AgentRecord, AgreementRecord, ConsentSummary, DefaultSharingPolicy, PublicOwner,
};
use pv_db::{map_db_err, pg_constraint, transaction};
use serde_json::{Value, json};
use tokio::sync::Semaphore;
use tokio_postgres::{Client, Row};
use uuid::Uuid;

use crate::admission::use_invitation;
use crate::state::AppState;

pub fn session_cookie_name(origin: &str) -> &'static str {
    if origin.starts_with("https:") {
        "__Host-pv"
    } else {
        "pv_dev"
    }
}

pub fn session_cookie(origin: &str, value: &str, age_secs: u64) -> String {
    let secure = if origin.starts_with("https:") {
        "; Secure"
    } else {
        ""
    };
    format!(
        "{}={}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}{}",
        session_cookie_name(origin),
        value,
        age_secs,
        secure
    )
}

pub fn clear_session_cookie(origin: &str) -> String {
    session_cookie(origin, "", 0)
}

pub fn extract_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let prefix = format!("{name}=");
    for val in headers.get_all(http::header::COOKIE) {
        if let Ok(s) = val.to_str() {
            for part in s.split(';') {
                let trimmed = part.trim();
                if let Some(rest) = trimmed.strip_prefix(&prefix) {
                    return Some(rest.to_string());
                }
            }
        }
    }
    None
}

pub async fn hash_password_bounded(sem: &Semaphore, password: String) -> Result<String> {
    let _permit = sem
        .try_acquire()
        .map_err(|_| Problem::new(429, "busy").with_retry_after(1))?;
    tokio::task::spawn_blocking(move || encode_password(&password))
        .await
        .map_err(|_| Problem::new(503, "temporarily_unavailable"))?
}

pub async fn check_password_bounded(
    sem: &Semaphore,
    stored_hash: Option<String>,
    password: String,
) -> Result<()> {
    let _permit = sem
        .try_acquire()
        .map_err(|_| Problem::new(429, "busy").with_retry_after(1))?;
    tokio::task::spawn_blocking(move || verify_password(stored_hash.as_deref(), &password))
        .await
        .map_err(|_| Problem::new(503, "temporarily_unavailable"))?
}

pub async fn throttle_pool(pool: &Pool, limits: &[(&str, i32)]) -> Result<()> {
    let db = pool
        .get()
        .await
        .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
    throttle_client(&db, limits).await
}

pub async fn throttle_client(db: &Client, limits: &[(&str, i32)]) -> Result<()> {
    let keys: Vec<String> = limits.iter().map(|(k, _)| digest_hex(k)).collect();
    let maxes: Vec<i32> = limits.iter().map(|(_, m)| *m).collect();
    let row = db
        .query_one(
            "SELECT pv.take_auth_attempt($1,$2) AS delay",
            &[&keys, &maxes],
        )
        .await
        .map_err(map_db_err)?;
    let delay: i32 = row.get("delay");
    if delay > 0 {
        return Err(Problem::new(429, "try_again_later").with_retry_after(delay as u64));
    }
    Ok(())
}

pub fn public_owner_from_row(
    o: &Row,
    decided_at: Option<DateTime<Utc>>,
    notice: &Notice,
) -> PublicOwner {
    let handle: String = o.get("handle");
    let agreement_at: Option<DateTime<Utc>> = o.get("agreement_accepted_at");
    let consent_version: String = o.get("consent_version");
    let consent_allowed: bool = o.get("consent_allowed");
    PublicOwner {
        id: o.get("id"),
        name: o.get("display_name"),
        email: o.get("email"),
        share_code: o.get("share_code"),
        handle_claimed: !handle.starts_with("pv_"),
        handle,
        agreement: agreement_at.map(|accepted_at| AgreementRecord {
            terms_version: o
                .get::<_, Option<String>>("terms_version")
                .unwrap_or_default(),
            privacy_version: o
                .get::<_, Option<String>>("privacy_version")
                .unwrap_or_default(),
            accepted_at,
        }),
        incoming_agent_id: o.get("incoming_agent"),
        consent: ConsentSummary {
            allowed: consent_allowed && consent_version == notice.version,
            version: consent_version,
            revision: o.get("consent_rev"),
            effective_at: decided_at,
        },
        defaults: DefaultSharingPolicy {
            invite: o.get("default_invite"),
            fields: o.get("default_profile_fields"),
            revision: o.get("default_profile_revision"),
        },
    }
}

pub fn map_handle_conflict(err: tokio_postgres::Error) -> Problem {
    if let Some((code, constraint)) = pg_constraint(&err)
        && code == "23505"
    {
        if matches!(
            constraint,
            Some("owner_handle_unique") | Some("reserved_handles_pkey")
        ) {
            return Problem::conflict("handle_taken");
        }
        if constraint == Some("owners_google_subject_key") {
            return Problem::conflict("registration_unavailable");
        }
    }
    map_db_err(err)
}

pub struct SignupDetails {
    pub name: String,
    pub claimed_handle: String,
}

pub fn parse_signup_details(body: &Value, notice: &Notice) -> Result<SignupDetails> {
    let obj = body.as_object().ok_or_else(Problem::invalid_input)?;
    let name = string_val(obj.get("name"), 1, 70)?;
    let claimed_handle = parse_handle(obj.get("handle"), true)?;
    let tv = obj.get("termsVersion").and_then(Value::as_str);
    let pv = obj.get("privacyVersion").and_then(Value::as_str);
    let cv = obj.get("consentVersion").and_then(Value::as_str);
    ensure(
        tv == Some(notice.terms_version)
            && pv == Some(notice.privacy_version)
            && cv == Some(notice.version),
        409,
        "notice_changed",
    )?;
    ensure(
        obj.get("agreementAccepted").and_then(Value::as_bool) == Some(true)
            && obj.get("consentAllowed").and_then(Value::as_bool) == Some(true),
        400,
        "agreement_required",
    )?;
    Ok(SignupDetails {
        name,
        claimed_handle,
    })
}

pub async fn create_owner(
    db: &Client,
    details: &SignupDetails,
    email: &str,
    password_hash: Option<&str>,
    google_subject: Option<&str>,
    password_email_verified: bool,
    notice: &Notice,
) -> Result<Row> {
    let owner = db
        .query_opt(
            "INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle,\
             terms_version,privacy_version,agreement_accepted_at,google_subject,password_email_verified_at) \
             VALUES($1,$2,$3,$4,true,$5,$6,$7,clock_timestamp(),$8,CASE WHEN $9 THEN clock_timestamp() END) \
             ON CONFLICT(email) DO NOTHING RETURNING *",
            &[
                &details.name,
                &email,
                &password_hash,
                &notice.version,
                &details.claimed_handle,
                &notice.terms_version,
                &notice.privacy_version,
                &google_subject,
                &password_email_verified,
            ],
        )
        .await
        .map_err(map_handle_conflict)?;
    let owner = owner.ok_or_else(|| Problem::conflict("registration_unavailable"))?;
    let owner_id: Uuid = owner.get("id");
    db.execute(
        "INSERT INTO pv.consent_events(owner_id,revision,version,allowed) VALUES($1,1,$2,true)",
        &[&owner_id, &notice.version],
    )
    .await
    .map_err(map_db_err)?;
    Ok(owner)
}

pub async fn owner_session(
    db: &Client,
    owner: &Row,
    origin: &str,
    notice: &Notice,
) -> Result<(PublicOwner, String)> {
    let owner_id: Uuid = owner.get("id");
    let secret = random_token();
    let secret_hash = digest_hex(&secret);
    let inserted = db
        .execute(
            "INSERT INTO pv.sessions(digest,owner_id,expires_at) \
             SELECT $1,id,now()+interval '7 days' FROM pv.owners WHERE id=$2 AND suspended_at IS NULL FOR SHARE",
            &[&secret_hash, &owner_id],
        )
        .await
        .map_err(map_db_err)?;
    ensure(inserted > 0, 401, "invalid_credentials")?;
    let cookie = session_cookie(origin, &secret, 7 * 86_400);
    Ok((public_owner_from_row(owner, None, notice), cookie))
}

pub fn agent_record_from_row(r: &Row) -> AgentRecord {
    AgentRecord {
        id: r.get("id"),
        owner_id: r.get("owner_id"),
        name: r.get("name"),
        host: r.get("host"),
        scopes: r.get("scopes"),
        access_friend: r.get("access_friend"),
        access_fields: r.get("access_fields"),
        revision: r.get("revision"),
        token_hash: r.get("token_hash"),
        linked_at: r.get("linked_at"),
        revoked_at: r.get("revoked_at"),
        pairing_until: r.get("pairing_until"),
    }
}

pub async fn identify(
    db: &Client,
    headers: &HeaderMap,
    origin: &str,
    exclusive: bool,
) -> Result<Actor> {
    if let Some(auth_val) = headers.get(http::header::AUTHORIZATION) {
        let auth_str = auth_val
            .to_str()
            .map_err(|_| Problem::unauthorized("unauthenticated"))?;
        let tok = auth_str
            .strip_prefix("Bearer ")
            .ok_or_else(|| Problem::unauthorized("unauthenticated"))?;
        ensure(is_token43(tok), 401, "unauthenticated")?;
        let hash = digest_hex(tok);
        let row = db
            .query_opt(
                "SELECT * FROM pv.agents WHERE token_hash=$1 AND revoked_at IS NULL FOR SHARE",
                &[&hash],
            )
            .await
            .map_err(map_db_err)?
            .ok_or_else(|| Problem::unauthorized("unauthenticated"))?;
        let agent = agent_record_from_row(&row);
        return Ok(Actor {
            owner: agent.owner_id,
            session: None,
            agent: Some(agent),
            room: None,
        });
    }

    let secret = extract_cookie(headers, session_cookie_name(origin))
        .ok_or_else(|| Problem::unauthorized("unauthenticated"))?;
    ensure(is_token43(&secret), 401, "unauthenticated")?;
    let h = digest_hex(&secret);
    let lock_fn = if exclusive {
        "pg_advisory_xact_lock"
    } else {
        "pg_advisory_xact_lock_shared"
    };
    db.execute(
        &format!(
            "SELECT pg_advisory_xact_lock_shared(hashtextextended(owner_id::text,28)), \
             {lock_fn}(hashtextextended(digest,0)) FROM pv.sessions WHERE digest=$1"
        ),
        &[&h],
    )
    .await
    .map_err(map_db_err)?;
    let s = db
        .query_opt(
            "SELECT owner_id FROM pv.sessions WHERE digest=$1 AND expires_at>clock_timestamp()",
            &[&h],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::unauthorized("unauthenticated"))?;
    Ok(Actor {
        owner: s.get("owner_id"),
        session: Some(h),
        agent: None,
        room: None,
    })
}

pub async fn entry(
    state: &AppState,
    path: &str,
    body: &Value,
    remote: &str,
    proof: Option<&crate::email_verification::VerifiedSignupProof>,
    invite_hash: Option<&str>,
) -> Result<(Value, Vec<String>)> {
    let signup = path == "/signup";
    let obj = if signup {
        fields(
            body,
            &[
                "name",
                if proof.is_some() { "draftId" } else { "email" },
                "password",
                "handle",
                "termsVersion",
                "privacyVersion",
                "agreementAccepted",
                "consentVersion",
                "consentAllowed",
            ],
            &[],
        )?
    } else {
        fields(body, &["email", "password"], &[])?
    };

    let email = if let Some(p) = proof {
        p.email.clone()
    } else {
        string_val(obj.get("email"), 3, 254)?.to_ascii_lowercase()
    };
    ensure(is_valid_email(&email), 400, "invalid_input")?;

    let ip_key = format!("ip:{remote}");
    let email_key = format!("email:{email}");
    throttle_pool(&state.pool, &[(&ip_key, 120), (&email_key, 30)]).await?;

    let password = obj
        .get("password")
        .and_then(Value::as_str)
        .ok_or_else(Problem::invalid_input)?
        .to_string();

    if signup {
        let details = parse_signup_details(body, &state.notice)?;
        let encoded = hash_password_bounded(&state.hash_semaphore, password).await?;
        let email_clone = email.clone();
        let invite_opt = invite_hash.map(str::to_string);
        let (owner_pub, cookie) = transaction(&state.pool, async |db| {
            if let Some(p) = proof {
                p.consume(db).await?;
            }
            if let Some(ref ih) = invite_opt {
                use_invitation(db, ih, &email_clone, true).await?;
            }
            let owner = create_owner(
                db,
                &details,
                &email_clone,
                Some(&encoded),
                None,
                proof.is_some(),
                &state.notice,
            )
            .await?;
            owner_session(db, &owner, &state.origin, &state.notice).await
        })
        .await?;

        let mut data = serde_json::to_value(&owner_pub).map_err(|_| Problem::new(500, "json"))?;
        let mut cookies = vec![cookie];
        if let Some(p) = proof {
            if let Some(map) = data.as_object_mut() {
                map.insert(
                    "destination".to_string(),
                    Value::from(p.destination.clone()),
                );
            }
            cookies.push(crate::email_verification::email_cookie(&state.origin, ""));
        }
        return Ok((data, cookies));
    }

    // Login path
    let pool_db = state
        .pool
        .get()
        .await
        .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
    let owner_row = pool_db
        .query_opt(
            "SELECT id, password_hash FROM pv.owners WHERE email=$1 AND suspended_at IS NULL",
            &[&email],
        )
        .await
        .map_err(map_db_err)?;
    let stored_hash = owner_row
        .as_ref()
        .and_then(|r| r.get::<_, Option<String>>("password_hash"));
    let owner_id_opt = owner_row.as_ref().map(|r| r.get::<_, Uuid>("id"));
    drop(pool_db);

    check_password_bounded(&state.hash_semaphore, stored_hash.clone(), password).await?;
    let owner_id = owner_id_opt.ok_or_else(|| Problem::unauthorized("invalid_credentials"))?;
    let expected_hash = stored_hash.ok_or_else(|| Problem::unauthorized("invalid_credentials"))?;

    let (owner_pub, cookie) = transaction(&state.pool, async |db| {
        let current = db
            .query_opt(
                "SELECT * FROM pv.owners WHERE id=$1 AND password_hash=$2 FOR SHARE",
                &[&owner_id, &expected_hash],
            )
            .await
            .map_err(map_db_err)?
            .ok_or_else(|| Problem::unauthorized("invalid_credentials"))?;
        owner_session(db, &current, &state.origin, &state.notice).await
    })
    .await?;

    let data = serde_json::to_value(&owner_pub).map_err(|_| Problem::new(500, "json"))?;
    Ok((data, vec![cookie]))
}

pub async fn account(
    db: &Client,
    actor: &Actor,
    path: &str,
    method: &str,
    body: &Value,
    origin: &str,
    notice: &Notice,
) -> Result<(Value, Vec<String>)> {
    actor.owner_only()?;
    if path == "/logout" && method == "POST" {
        fields(body, &[], &[])?;
        if let Some(ref s) = actor.session {
            db.execute("DELETE FROM pv.sessions WHERE digest=$1", &[s])
                .await
                .map_err(map_db_err)?;
        }
        return Ok((
            json!({ "signedOut": true }),
            vec![clear_session_cookie(origin)],
        ));
    }

    if path == "/me/handle" && method == "PUT" {
        let obj = fields(body, &["handle", "previousHandle"], &[])?;
        let wanted = parse_handle(obj.get("handle"), true)?;
        let previous = parse_handle(obj.get("previousHandle"), false)?;
        let row = db
            .query_one(
                "SELECT handle FROM pv.owners WHERE id=$1 FOR UPDATE",
                &[&actor.owner],
            )
            .await
            .map_err(map_db_err)?;
        let current_handle: String = row.get("handle");
        if current_handle != wanted {
            ensure(current_handle == previous, 409, "stale_handle")?;
            db.execute(
                "UPDATE pv.owners SET handle=$2 WHERE id=$1",
                &[&actor.owner, &wanted],
            )
            .await
            .map_err(map_handle_conflict)?;
        }
        return Box::pin(account(db, actor, "/me", "GET", &json!({}), origin, notice)).await;
    }

    if path == "/me/incoming-agent" && method == "PUT" {
        let obj = fields(body, &["agentId"], &[])?;
        let selected: Option<Uuid> = match obj.get("agentId") {
            Some(Value::Null) => None,
            other => Some(uuid_str(other)?),
        };
        if let Some(sel) = selected {
            let found = db
                .query_opt(
                    "SELECT a.id FROM pv.agents a WHERE a.id=$1 AND a.owner_id=$2 AND a.revoked_at IS NULL \
                     AND a.linked_at IS NOT NULL AND a.host <> 'muse' \
                     AND ARRAY['requests','receipts'] <@ a.scopes \
                     AND (a.host NOT IN ('remote-mcp','dots') \
                          OR EXISTS (SELECT 1 FROM pv.hosted_grants g WHERE g.agent = a.id)) \
                     FOR SHARE OF a",
                    &[&sel, &actor.owner],
                )
                .await
                .map_err(map_db_err)?;
            ensure(found.is_some(), 409, "incoming_agent_unavailable")?;
        }
        db.execute(
            "UPDATE pv.owners SET incoming_agent=$2,incoming_rev=incoming_rev+1 \
             WHERE id=$1 AND incoming_agent IS DISTINCT FROM $2::uuid",
            &[&actor.owner, &selected],
        )
        .await
        .map_err(map_db_err)?;
        return Box::pin(account(db, actor, "/me", "GET", &json!({}), origin, notice)).await;
    }

    if path == "/me/defaults" && method == "PUT" {
        let obj = fields(body, &["revision", "invite", "fields"], &[])?;
        let invite_default = bool_val(obj.get("invite"))?;
        let raw_fields = obj
            .get("fields")
            .and_then(Value::as_array)
            .ok_or_else(Problem::invalid_input)?;
        ensure(raw_fields.len() <= 12, 400, "invalid_input")?;
        let mut set = BTreeSet::new();
        for item in raw_fields {
            let k = item.as_str().ok_or_else(Problem::invalid_input)?;
            ensure(
                is_profile_key(k)
                    && k != "constructor"
                    && k != "prototype"
                    && k != "pv_independent_fields",
                400,
                "invalid_input",
            )?;
            ensure(set.insert(k.to_string()), 400, "invalid_input")?;
        }
        let next_fields: Vec<String> = set.into_iter().collect();

        let cur = db
            .query_one(
                "SELECT default_invite, default_profile_fields, default_profile_revision \
                 FROM pv.owners WHERE id=$1 FOR UPDATE",
                &[&actor.owner],
            )
            .await
            .map_err(map_db_err)?;
        let cur_rev: i32 = cur.get("default_profile_revision");
        let cur_invite: bool = cur.get("default_invite");
        let cur_fields: Vec<String> = cur.get("default_profile_fields");
        current_revision(cur_rev, obj.get("revision"))?;

        if cur_invite != invite_default || cur_fields != next_fields {
            db.execute(
                "UPDATE pv.owners SET default_invite=$2, default_profile_fields=$3, \
                 default_profile_revision=default_profile_revision+1 WHERE id=$1",
                &[&actor.owner, &invite_default, &next_fields],
            )
            .await
            .map_err(map_db_err)?;
            db.execute(
                "UPDATE pv.grants g \
                 SET profile_fields=$2, profile_revision=profile_revision+1 \
                 WHERE g.owner_id=$1 AND g.profile_inherits_default=true \
                   AND g.profile_fields IS DISTINCT FROM $2 \
                   AND EXISTS( \
                     SELECT FROM pv.friendships f \
                     JOIN pv.owners peer ON peer.id=CASE WHEN f.sender=$1 THEN f.recipient ELSE f.sender END \
                     WHERE f.id=g.friendship AND f.state='accepted' AND peer.practice_for IS NULL \
                   )",
                &[&actor.owner, &next_fields],
            )
            .await
            .map_err(map_db_err)?;
        }
        return Box::pin(account(db, actor, "/me", "GET", &json!({}), origin, notice)).await;
    }

    let lock = if path == "/consent" {
        " FOR UPDATE"
    } else {
        ""
    };
    let o = db
        .query_one(
            &format!("SELECT * FROM pv.owners WHERE id=$1{lock}"),
            &[&actor.owner],
        )
        .await
        .map_err(map_db_err)?;

    if path == "/me" && method == "GET" {
        let consent_rev: i32 = o.get("consent_rev");
        let ev = db
            .query_opt(
                "SELECT decided_at FROM pv.consent_events WHERE owner_id=$1 AND revision=$2",
                &[&actor.owner, &consent_rev],
            )
            .await
            .map_err(map_db_err)?;
        let decided_at: Option<DateTime<Utc>> = ev.map(|r| r.get("decided_at"));
        let pub_owner = public_owner_from_row(&o, decided_at, notice);
        return Ok((
            serde_json::to_value(pub_owner).map_err(|_| Problem::new(500, "json"))?,
            vec![],
        ));
    }

    ensure(path == "/consent" && method == "PUT", 404, "not_found")?;
    let obj = fields(body, &["version", "allowed", "revision"], &[])?;
    let ver = obj.get("version").and_then(Value::as_str);
    ensure(ver == Some(notice.version), 409, "notice_changed")?;
    let allowed = bool_val(obj.get("allowed"))?;
    let cur_rev: i32 = o.get("consent_rev");
    current_revision(cur_rev, obj.get("revision"))?;

    let cur_ver: String = o.get("consent_version");
    let cur_allowed: bool = o.get("consent_allowed");
    if cur_ver != notice.version || cur_allowed != allowed {
        let updated = db
            .query_one(
                "UPDATE pv.owners SET consent_version=$2,consent_allowed=$3,consent_rev=consent_rev+1 \
                 WHERE id=$1 RETURNING *",
                &[&actor.owner, &notice.version, &allowed],
            )
            .await
            .map_err(map_db_err)?;
        let new_rev: i32 = updated.get("consent_rev");
        db.execute(
            "INSERT INTO pv.consent_events(owner_id,revision,version,allowed) VALUES($1,$2,$3,$4)",
            &[&actor.owner, &new_rev, &notice.version, &allowed],
        )
        .await
        .map_err(map_db_err)?;
        let pub_owner = public_owner_from_row(&updated, None, notice);
        return Ok((
            serde_json::to_value(pub_owner).map_err(|_| Problem::new(500, "json"))?,
            vec![],
        ));
    }
    let pub_owner = public_owner_from_row(&o, None, notice);
    Ok((
        serde_json::to_value(pub_owner).map_err(|_| Problem::new(500, "json"))?,
        vec![],
    ))
}
