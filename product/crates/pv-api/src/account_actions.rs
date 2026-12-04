use http::HeaderMap;
use pv_core::crypto::{digest_hex, random_token};
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{fields, is_token43, is_valid_strict_email, string_val};
use pv_db::{map_db_err, transaction};
use serde_json::{Value, json};
use tokio_postgres::Client;
use uuid::Uuid;

use crate::auth::{
    clear_session_cookie, hash_password_bounded, identify, throttle_client, throttle_pool,
};
use crate::email_verification::{EmailVerificationConfig, reserve_email};
use crate::resend::{MailMessage, MailOutcome};
use crate::state::AppState;

async fn reserve_action_link(
    db: &Client,
    owner_id: Uuid,
    owner_email: &str,
    purpose: &str,
    config: &EmailVerificationConfig,
) -> Result<Option<MailMessage>> {
    db.execute(
        "DELETE FROM pv.account_action_links WHERE digest IN \
         (SELECT digest FROM pv.account_action_links WHERE expires_at<=now() ORDER BY expires_at LIMIT 64)",
        &[],
    )
    .await
    .map_err(map_db_err)?;
    let recent = db
        .query_opt(
            "SELECT 1 FROM pv.account_action_links WHERE owner_id=$1 AND purpose=$2 \
             AND created_at>clock_timestamp()-interval '1 minute'",
            &[&owner_id, &purpose],
        )
        .await
        .map_err(map_db_err)?;
    if recent.is_some() {
        return Ok(None);
    }
    if !reserve_email(db, config.limit).await? {
        ensure(purpose == "password", 429, "email_capacity")?;
        return Ok(None);
    }
    let secret = random_token();
    let hash = digest_hex(&secret);
    db.execute(
        "INSERT INTO pv.account_action_links(owner_id,purpose,digest,audience) VALUES($1,$2,$3,$4)",
        &[&owner_id, &purpose, &hash, &config.audience],
    )
    .await
    .map_err(map_db_err)?;
    let is_password = purpose == "password";
    let url = format!(
        "{}{}{}",
        config.origin,
        if is_password {
            "/#password/reset/"
        } else {
            "/#account/delete/"
        },
        secret
    );
    Ok(Some(MailMessage {
        to: owner_email.to_string(),
        idempotency_key: format!("{purpose}/{hash}"),
        subject: if is_password {
            "Reset your PocketVegas password".to_string()
        } else {
            "Confirm your PocketVegas account deletion".to_string()
        },
        text: format!(
            "{}\n\n{url}\n\nThis link expires in 20 minutes. If you didn’t request it, you can ignore this email.",
            if is_password {
                "Choose a new password for PocketVegas."
            } else {
                "Sign in to the same PocketVegas account and confirm to permanently delete it."
            }
        ),
    }))
}

async fn lookup_action_link(
    db: &Client,
    config: &EmailVerificationConfig,
    purpose: &str,
    secret: Option<&str>,
) -> Result<Uuid> {
    let s = secret
        .filter(|v| is_token43(v))
        .ok_or_else(|| Problem::new(410, "email_link_expired"))?;
    let hash = digest_hex(s);
    let row = db
        .query_opt(
            "SELECT owner_id FROM pv.account_action_links WHERE digest=$1 \
             AND audience=$2 AND purpose=$3 AND expires_at>clock_timestamp()",
            &[&hash, &config.audience, &purpose],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::new(410, "email_link_expired"))?;
    Ok(row.get("owner_id"))
}

pub async fn account_action(
    state: &AppState,
    method: &str,
    path: &str,
    headers: &HeaderMap,
    body: &Value,
    remote: &str,
) -> Result<(u16, Value, Vec<String>)> {
    ensure(method == "POST", 404, "not_found")?;
    ensure(
        !headers.contains_key(http::header::AUTHORIZATION),
        403,
        "owner_required",
    )?;
    let cfg = state
        .email
        .as_ref()
        .filter(|c| c.mailer.is_some())
        .ok_or_else(|| Problem::new(503, "email_unavailable"))?;
    let mailer = cfg.mailer.as_ref().unwrap().clone();

    if path == "/auth/password/start" {
        let obj = fields(body, &["email"], &[])?;
        let email = string_val(obj.get("email"), 3, 254)?.to_ascii_lowercase();
        ensure(is_valid_strict_email(&email), 400, "invalid_input")?;
        let ip_k = format!("reset-ip:{remote}");
        let em_k = format!("reset-email:{email}");
        throttle_pool(&state.pool, &[(&ip_k, 30), (&em_k, 5)]).await?;

        let email_c = email.clone();
        let mail = transaction(&state.pool, async |db| {
            let owner = db
                .query_opt(
                    "SELECT id, email FROM pv.owners WHERE email=$1 AND suspended_at IS NULL \
                     AND password_hash IS NOT NULL \
                     AND (password_email_verified_at IS NOT NULL OR google_subject IS NOT NULL) FOR UPDATE",
                    &[&email_c],
                )
                .await
                .map_err(map_db_err)?;
            match owner {
                Some(o) => {
                    let oid: Uuid = o.get("id");
                    let omail: String = o.get("email");
                    reserve_action_link(db, oid, &omail, "password", cfg).await
                }
                None => Ok(None),
            }
        })
        .await?;

        if let Some(m) = mail {
            let pool_clone = state.pool.clone();
            tokio::spawn(async move {
                let outcome = mailer.send(&m).await;
                if outcome == MailOutcome::Rejected
                    && let Some(hash) = m.idempotency_key.split('/').nth(1)
                    && let Ok(db) = pool_clone.get().await
                {
                    let _ = db
                        .execute(
                            "DELETE FROM pv.account_action_links WHERE digest=$1",
                            &[&hash],
                        )
                        .await;
                }
            });
        }
        return Ok((202, json!({ "requested": true }), vec![]));
    }

    if path == "/auth/password/reset" {
        let obj = fields(body, &["token", "password"], &[])?;
        let tok = obj.get("token").and_then(Value::as_str).map(str::to_string);
        let password = obj
            .get("password")
            .and_then(Value::as_str)
            .ok_or_else(Problem::invalid_input)?
            .to_string();
        let ip_k = format!("reset-confirm:{remote}");
        throttle_pool(&state.pool, &[(&ip_k, 60)]).await?;

        let reset_owner_id = transaction(&state.pool, async |db| {
            let id = lookup_action_link(db, cfg, "password", tok.as_deref()).await?;
            // Serialize all reset links for one owner before allocating scrypt memory.
            db.execute("SELECT id FROM pv.owners WHERE id=$1 FOR UPDATE", &[&id])
                .await
                .map_err(map_db_err)?;
            lookup_action_link(db, cfg, "password", tok.as_deref()).await?;
            let encoded = hash_password_bounded(&state.hash_semaphore, password).await?;
            let hash = digest_hex(tok.as_deref().unwrap_or(""));
            let reset: bool = db
                .query_one(
                    "SELECT pv.reset_confirmed_password($1,$2,$3) AS reset",
                    &[&hash, &cfg.audience, &encoded],
                )
                .await
                .map_err(map_db_err)?
                .get("reset");
            ensure(reset, 410, "email_link_expired")?;
            Ok(id)
        })
        .await?;
        state.events.revoke_owner(reset_owner_id);

        return Ok((
            200,
            json!({ "reset": true }),
            vec![clear_session_cookie(&state.origin)],
        ));
    }

    if path == "/me/deletion/start" {
        fields(body, &[], &[])?;
        let hdrs = headers.clone();
        let mail = transaction(&state.pool, async |db| {
            let actor = identify(db, &hdrs, &state.origin, false).await?;
            actor.owner_only()?;
            let owner = db
                .query_opt(
                    "SELECT id, email FROM pv.owners WHERE id=$1 FOR UPDATE",
                    &[&actor.owner],
                )
                .await
                .map_err(map_db_err)?
                .ok_or_else(|| Problem::unauthorized("unauthenticated"))?;
            let k = format!("deletion-start:{}", actor.owner);
            throttle_client(db, &[(&k, 5)]).await?;
            let oid: Uuid = owner.get("id");
            let omail: String = owner.get("email");
            reserve_action_link(db, oid, &omail, "deletion", cfg).await
        })
        .await?;

        if let Some(m) = mail {
            let outcome = mailer.send(&m).await;
            if outcome == MailOutcome::Rejected {
                if let Some(hash) = m.idempotency_key.split('/').nth(1)
                    && let Ok(db) = state.pool.get().await
                {
                    let _ = db
                        .execute(
                            "DELETE FROM pv.account_action_links WHERE digest=$1",
                            &[&hash],
                        )
                        .await;
                }
                return Err(Problem::new(503, "email_delivery_failed"));
            }
        }
        return Ok((202, json!({ "requested": true }), vec![]));
    }

    ensure(path == "/me/deletion/confirm", 404, "not_found")?;
    let obj = fields(body, &["token"], &[])?;
    let tok = obj.get("token").and_then(Value::as_str).map(str::to_string);
    let hdrs = headers.clone();
    let deleted_owner_id = transaction(&state.pool, async |db| {
        let actor = identify(db, &hdrs, &state.origin, true).await?;
        actor.owner_only()?;
        let target_owner = lookup_action_link(db, cfg, "deletion", tok.as_deref()).await?;
        ensure(
            target_owner == actor.owner,
            403,
            "deletion_account_mismatch",
        )?;
        let hash = digest_hex(tok.as_deref().unwrap_or(""));
        let session = actor.session.as_deref().unwrap_or("");
        let erased: bool = db
            .query_one(
                "SELECT pv.erase_confirmed_owner($1,$2,$3) AS erased",
                &[&session, &hash, &cfg.audience],
            )
            .await
            .map_err(map_db_err)?
            .get("erased");
        ensure(erased, 410, "email_link_expired")?;
        Ok(actor.owner)
    })
    .await?;
    state.events.revoke_owner(deleted_owner_id);

    Ok((
        200,
        json!({ "deleted": true }),
        vec![clear_session_cookie(&state.origin)],
    ))
}
