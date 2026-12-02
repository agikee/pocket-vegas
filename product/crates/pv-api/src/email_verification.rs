use std::sync::Arc;

use deadpool_postgres::Pool;
use http::HeaderMap;
use pv_core::crypto::{digest_hex, hmac_sha256_b64url};
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{choice, fields, is_token43, is_valid_strict_email, string_val};
use pv_db::{map_db_err, transaction};
use serde_json::{Value, json};
use tokio_postgres::Client;
use url::Url;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::admission::use_invitation;
use crate::auth::{extract_cookie, throttle_pool};
use crate::resend::{MailMessage, MailOutcome, Mailer, ResendMailer};

pub fn email_cookie_name(origin: &str) -> &'static str {
    if origin.starts_with("https:") {
        "__Host-pv-email"
    } else {
        "pv_email_dev"
    }
}

pub fn email_cookie(origin: &str, value: &str) -> String {
    let max_age = if value.is_empty() { 0 } else { 1800 };
    let secure = if origin.starts_with("https:") {
        "; Secure"
    } else {
        ""
    };
    format!(
        "{}={}; Path=/; HttpOnly; SameSite=Strict; Max-Age={}{}",
        email_cookie_name(origin),
        value,
        max_age,
        secure
    )
}

pub struct EmailVerificationConfig {
    pub origin: String,
    pub mailer: Option<Arc<dyn Mailer>>,
    pub api_key: Zeroizing<String>,
    pub limit: i32,
    pub audience: String,
    pub invitation_required: bool,
}

impl EmailVerificationConfig {
    #[allow(clippy::too_many_arguments)]
    pub fn from_settings(
        origin: &str,
        mode: &str,
        invitation_required: bool,
        api_key: Option<&str>,
        from: Option<&str>,
        required: bool,
        daily_limit: i32,
        custom_mailer: Option<Arc<dyn Mailer>>,
    ) -> Result<Option<Self>> {
        let local = Url::parse(origin)
            .ok()
            .and_then(|u| {
                u.host_str()
                    .map(|h| matches!(h, "localhost" | "127.0.0.1" | "[::1]"))
            })
            .unwrap_or(false);
        if local
            && api_key.is_none_or(|s| s.is_empty())
            && from.is_none_or(|s| s.is_empty())
            && !required
            && custom_mailer.is_none()
        {
            return Ok(None);
        }
        ensure(daily_limit >= 1, 500, "invalid_email_daily_limit")?;
        let invited = if invitation_required { "invited" } else { "" };
        let audience_json =
            serde_json::to_string(&(origin, mode, invited)).expect("tuple serialize");
        let audience = digest_hex(&audience_json);
        let mailer: Option<Arc<dyn Mailer>> = custom_mailer.or_else(|| {
            ResendMailer::new(api_key, from, None).map(|m| Arc::new(m) as Arc<dyn Mailer>)
        });
        Ok(Some(Self {
            origin: origin.to_string(),
            mailer,
            api_key: Zeroizing::new(api_key.unwrap_or("").to_string()),
            limit: daily_limit,
            audience,
            invitation_required,
        }))
    }

    pub fn link_token(&self, nonce: &str) -> Result<String> {
        let msg = format!("signup:{}:{nonce}", self.audience);
        hmac_sha256_b64url(self.api_key.as_bytes(), msg.as_bytes())
    }
}

pub async fn reserve_email(db: &Client, limit: i32) -> Result<bool> {
    let bucket = digest_hex("signup-email-daily");
    let row = db
        .query_opt(
            "INSERT INTO pv.auth_limits(bucket,hits,resets_at) \
             VALUES($1,1,((now() AT TIME ZONE 'UTC')::date+1)::timestamp AT TIME ZONE 'UTC') \
             ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN auth_limits.resets_at<=now() THEN 1 ELSE auth_limits.hits+1 END, \
             resets_at=excluded.resets_at WHERE auth_limits.resets_at<=now() OR auth_limits.hits<$2 RETURNING hits",
            &[&bucket, &limit],
        )
        .await
        .map_err(map_db_err)?;
    Ok(row.is_some())
}

pub struct PendingEmailLink {
    pub email: String,
    pub destination: String,
    pub invite_digest: Option<String>,
    pub draft_id: String,
}

async fn lookup_link(
    db: &Client,
    config: &EmailVerificationConfig,
    secret: Option<&str>,
) -> Result<PendingEmailLink> {
    let s = secret
        .filter(|v| is_token43(v))
        .ok_or_else(|| Problem::new(410, "email_link_expired"))?;
    let hash = digest_hex(s);
    let row = db
        .query_opt(
            "SELECT email, destination, invite_digest FROM pv.signup_email_links \
             WHERE digest=$1 AND audience=$2 AND expires_at>clock_timestamp()",
            &[&hash, &config.audience],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::new(410, "email_link_expired"))?;
    let invite_digest: Option<String> = row.get("invite_digest");
    ensure(
        !config.invitation_required || invite_digest.is_some(),
        410,
        "email_link_expired",
    )?;
    Ok(PendingEmailLink {
        email: row.get("email"),
        destination: row.get("destination"),
        invite_digest,
        draft_id: digest_hex(&format!("email-draft:{s}")),
    })
}

pub struct VerifiedSignupProof {
    pub email: String,
    pub destination: String,
    pub invite_digest: Option<String>,
    secret_hash: String,
    audience: String,
}

impl VerifiedSignupProof {
    pub async fn consume(&self, db: &Client) -> Result<()> {
        let lock_key = format!("signup-email:{}", self.email);
        db.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
            &[&lock_key],
        )
        .await
        .map_err(map_db_err)?;
        if let Some(ref ih) = self.invite_digest {
            use_invitation(db, ih, &self.email, true).await?;
        }
        let deleted = db
            .query_opt(
                "DELETE FROM pv.signup_email_links WHERE digest=$1 AND audience=$2 AND expires_at>clock_timestamp() RETURNING digest",
                &[&self.secret_hash, &self.audience],
            )
            .await
            .map_err(map_db_err)?;
        ensure(deleted.is_some(), 410, "email_link_expired")?;
        db.execute(
            "DELETE FROM pv.signup_email_links WHERE email=$1",
            &[&self.email],
        )
        .await
        .map_err(map_db_err)?;
        Ok(())
    }
}

pub async fn signup_proof(
    pool: &Pool,
    config: &EmailVerificationConfig,
    headers: &HeaderMap,
    draft_id: Option<&str>,
) -> Result<VerifiedSignupProof> {
    let draft = draft_id.ok_or_else(|| Problem::forbidden("email_verification_required"))?;
    let secret = extract_cookie(headers, email_cookie_name(&config.origin));
    let db = pool
        .get()
        .await
        .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
    let pending = lookup_link(&db, config, secret.as_deref()).await?;
    ensure(draft == pending.draft_id, 409, "email_account_changed")?;
    Ok(VerifiedSignupProof {
        email: pending.email,
        destination: pending.destination,
        invite_digest: pending.invite_digest,
        secret_hash: digest_hex(secret.as_deref().unwrap_or("")),
        audience: config.audience.clone(),
    })
}

#[allow(clippy::too_many_arguments)]
pub async fn email_route(
    pool: &Pool,
    config: Option<&EmailVerificationConfig>,
    method: &str,
    path: &str,
    headers: &HeaderMap,
    body: &Value,
    remote: &str,
    invite_hash: Option<&str>,
) -> Result<(u16, Value, Vec<String>)> {
    let cfg = config.ok_or_else(|| Problem::not_found("not_found"))?;
    if path == "/auth/email/start" && method == "POST" {
        let mailer = cfg
            .mailer
            .as_ref()
            .ok_or_else(|| Problem::new(503, "email_unavailable"))?;
        let obj = fields(body, &["email", "destination"], &[])?;
        let email = string_val(obj.get("email"), 3, 254)?.to_ascii_lowercase();
        ensure(is_valid_strict_email(&email), 400, "invalid_input")?;
        let dest = choice(
            obj.get("destination"),
            &[
                "desk",
                "agents/link",
                "agents/link/dots",
                "agents/link/remote-mcp",
            ],
        )?
        .to_string();

        let ip_k = format!("email-start-ip:{remote}");
        let em_k = format!("email-start-address:{email}");
        throttle_pool(pool, &[(&ip_k, 15), (&em_k, 5)]).await?;

        let email_c = email.clone();
        let dest_c = dest.clone();
        let inv_opt = invite_hash.map(str::to_string);
        let reserved: Option<(String, String, bool)> = transaction(pool, async |db| {
            db.execute(
                "DELETE FROM pv.signup_email_links WHERE digest IN \
                 (SELECT digest FROM pv.signup_email_links WHERE expires_at<=now() ORDER BY expires_at LIMIT 64)",
                &[],
            )
            .await
            .map_err(map_db_err)?;
            let lock_key = format!("signup-email:{email_c}");
            db.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
                &[&lock_key],
            )
            .await
            .map_err(map_db_err)?;
            if let Some(ref ih) = inv_opt {
                use_invitation(db, ih, &email_c, false).await?;
            }
            let cooldown_key = digest_hex(&format!("signup-email-cooldown:{email_c}"));
            let ready = db
                .query_opt(
                    "INSERT INTO pv.auth_limits(bucket,hits,resets_at) VALUES($1,1,now()+interval '1 minute') \
                     ON CONFLICT(bucket) DO UPDATE SET resets_at=excluded.resets_at \
                     WHERE auth_limits.resets_at<=now() RETURNING hits",
                    &[&cooldown_key],
                )
                .await
                .map_err(map_db_err)?;
            if ready.is_none() {
                return Ok(None);
            }
            let exists = db
                .query_opt("SELECT 1 FROM pv.owners WHERE email=$1", &[&email_c])
                .await
                .map_err(map_db_err)?;
            if exists.is_some() {
                return Ok(None);
            }
            let pending = db
                .query_opt(
                    "SELECT digest, retry_nonce FROM pv.signup_email_links \
                     WHERE email=$1 AND audience=$2 AND invite_digest IS NOT DISTINCT FROM $3 \
                       AND destination=$4 AND NOT delivered AND retry_nonce IS NOT NULL \
                       AND expires_at>clock_timestamp()+interval '10 seconds' \
                     ORDER BY expires_at DESC LIMIT 1",
                    &[&email_c, &cfg.audience, &inv_opt, &dest_c],
                )
                .await
                .map_err(map_db_err)?;
            if let Some(p) = pending {
                let pdig: String = p.get("digest");
                let rnonce: Uuid = p.get("retry_nonce");
                let secret = cfg.link_token(&rnonce.to_string())?;
                if digest_hex(&secret) == pdig {
                    return Ok(Some((secret, pdig, true)));
                }
            }
            let allowed = reserve_email(db, cfg.limit).await?;
            ensure(allowed, 429, "email_capacity")?;
            let nonce = Uuid::new_v4();
            let secret = cfg.link_token(&nonce.to_string())?;
            let hash = digest_hex(&secret);
            db.execute(
                "INSERT INTO pv.signup_email_links(digest,email,audience,destination,invite_digest,retry_nonce) \
                 VALUES($1,$2,$3,$4,$5,$6)",
                &[&hash, &email_c, &cfg.audience, &dest_c, &inv_opt, &nonce],
            )
            .await
            .map_err(map_db_err)?;
            Ok(Some((secret, hash, false)))
        })
        .await?;

        if let Some((secret, hash, previous_attempt)) = reserved {
            let url = format!("{}/#signup/verify/{secret}", cfg.origin);
            let msg = MailMessage {
                to: email,
                subject: "Verify your email for PocketVegas".to_string(),
                text: format!(
                    "Use this link to verify your email and choose your PocketVegas password:\n\n{url}\n\nThis link expires in 30 minutes. If you didn’t request it, you can ignore this email."
                ),
                idempotency_key: format!("signup/{hash}"),
            };
            let outcome = mailer.send(&msg).await;
            let hash_c = hash.clone();
            transaction(pool, async |db| {
                let col = match outcome {
                    MailOutcome::Accepted => "last_accepted",
                    MailOutcome::Rejected => "last_rejected",
                    MailOutcome::Uncertain => "last_uncertain",
                };
                db.execute(
                    &format!(
                        "UPDATE pv.signup_email_health SET {col}=clock_timestamp() WHERE singleton"
                    ),
                    &[],
                )
                .await
                .map_err(map_db_err)?;
                if outcome == MailOutcome::Accepted {
                    db.execute(
                        "UPDATE pv.signup_email_links SET delivered=true WHERE digest=$1",
                        &[&hash_c],
                    )
                    .await
                    .map_err(map_db_err)?;
                } else if outcome == MailOutcome::Rejected && !previous_attempt {
                    db.execute(
                        "DELETE FROM pv.signup_email_links WHERE digest=$1 AND NOT delivered",
                        &[&hash_c],
                    )
                    .await
                    .map_err(map_db_err)?;
                }
                Ok(())
            })
            .await?;
            ensure(
                outcome != MailOutcome::Rejected,
                503,
                "email_delivery_failed",
            )?;
        }
        return Ok((202, json!({ "requested": true }), vec![]));
    }

    if path == "/auth/email/open" && method == "POST" {
        let obj = fields(body, &["token"], &[])?;
        let tok = obj.get("token").and_then(Value::as_str);
        let db = pool
            .get()
            .await
            .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
        lookup_link(&db, cfg, tok).await?;
        return Ok((
            200,
            json!({ "opened": true }),
            vec![email_cookie(&cfg.origin, tok.unwrap_or(""))],
        ));
    }

    ensure(
        path == "/auth/email/pending" && method == "GET",
        404,
        "not_found",
    )?;
    let secret = extract_cookie(headers, email_cookie_name(&cfg.origin));
    let db = pool
        .get()
        .await
        .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
    let p = lookup_link(&db, cfg, secret.as_deref()).await?;
    Ok((
        200,
        json!({ "email": p.email, "destination": p.destination, "draftId": p.draft_id }),
        vec![],
    ))
}
