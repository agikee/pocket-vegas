use chrono::Utc;
use pv_core::crypto::digest_hex;
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::is_token43;
use pv_db::map_db_err;
use tokio_postgres::Client;
use uuid::Uuid;

pub fn invitation_digest(code: Option<&str>) -> Result<String> {
    let s = code.ok_or_else(|| Problem::forbidden("invalid_invitation"))?;
    ensure(is_token43(s), 403, "invalid_invitation")?;
    Ok(digest_hex(s))
}

pub async fn check_invitation(db: &Client, hash: &str) -> Result<()> {
    let found = db
        .query_opt(
            "SELECT 1 FROM pv.signup_invitations WHERE digest=$1 AND used_at IS NULL \
             AND revoked_at IS NULL AND expires_at>clock_timestamp()",
            &[&hash],
        )
        .await
        .map_err(map_db_err)?;
    ensure(found.is_some(), 403, "invalid_invitation")
}

pub async fn use_invitation(db: &Client, hash: &str, email: &str, consume: bool) -> Result<()> {
    let email_hash = digest_hex(email);
    let ok = db
        .query_opt(
            "UPDATE pv.signup_invitations SET email_digest=$2, \
             used_at=CASE WHEN $3 THEN clock_timestamp() ELSE NULL END \
             WHERE digest=$1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at>clock_timestamp() \
             AND (email_digest IS NULL OR email_digest=$2) RETURNING id",
            &[&hash, &email_hash, &consume],
        )
        .await
        .map_err(map_db_err)?;
    ensure(ok.is_some(), 403, "invalid_invitation")
}

pub async fn charge_owner(db: &Client, owner_id: Uuid, operation: &str) -> Result<()> {
    let usage = db
        .query_opt(
            "INSERT INTO pv.owner_daily_usage(owner_id,operation,day,hits) \
             VALUES($1,$2,(clock_timestamp() AT TIME ZONE 'UTC')::date,1) \
             ON CONFLICT(owner_id,operation) DO UPDATE SET day=excluded.day, \
             hits=CASE WHEN owner_daily_usage.day<>excluded.day THEN 1 ELSE owner_daily_usage.hits+1 END \
             WHERE owner_daily_usage.day<>excluded.day OR owner_daily_usage.hits<\
             (SELECT ceiling FROM pv.owner_daily_limits WHERE operation=$2) RETURNING hits",
            &[&owner_id, &operation],
        )
        .await
        .map_err(map_db_err)?;
    if usage.is_none() {
        let now_secs = Utc::now().timestamp().max(0) as u64;
        let retry_after = 86_400 - (now_secs % 86_400);
        return Err(
            Problem::new(429, format!("{operation}_daily_limit")).with_retry_after(retry_after)
        );
    }
    Ok(())
}
