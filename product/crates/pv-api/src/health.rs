use chrono::{DateTime, Utc};
use deadpool_postgres::{Object, Pool};
use http::HeaderMap;
use pv_core::crypto::constant_time_eq_str;
use pv_core::error::{Result, ensure};
use serde_json::{Value, json};

use crate::email_verification::EmailVerificationConfig;

pub fn verify_operator(configured_token: Option<&str>, headers: &HeaderMap) -> Result<()> {
    let auth = headers
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let ok = configured_token
        .is_some_and(|tok| tok.len() >= 32 && constant_time_eq_str(&format!("Bearer {tok}"), auth));
    ensure(ok, 404, "not_found")
}

pub async fn signup_health(
    pool: &Pool,
    verification: Option<&EmailVerificationConfig>,
    configured_token: Option<&str>,
    headers: &HeaderMap,
) -> Result<(u16, Value)> {
    verify_operator(configured_token, headers)?;
    let sender = match verification {
        Some(v) if v.mailer.is_some() => "configured",
        Some(_) => "missing",
        None => "development",
    };
    let mut database = false;
    let mut schema = false;
    let mut delivery = Value::Null;

    for attempt in 0..2 {
        match pool.get().await {
            Ok(db) => {
                if let Err(err) = db.execute("SELECT 1", &[]).await {
                    let _ = Object::take(db);
                    if attempt == 1 {
                        eprintln!("signup_health ping error: {err}");
                    }
                    continue;
                }
                database = true;
                match db
                    .query_one(
                        "SELECT h.current_schema, h.last_accepted, h.last_uncertain, h.last_rejected, \
                         to_regprocedure('pv.take_auth_attempt(text[],integer[])') IS NOT NULL AS auth_limits_ready \
                         FROM pv.signup_operator_health() h",
                        &[],
                    )
                    .await
                {
                    Ok(row) => {
                        let cs: bool = row.get("current_schema");
                        let al: bool = row.get("auth_limits_ready");
                        schema = cs && al;
                        let la: Option<DateTime<Utc>> = row.get("last_accepted");
                        let lu: Option<DateTime<Utc>> = row.get("last_uncertain");
                        let lr: Option<DateTime<Utc>> = row.get("last_rejected");
                        delivery = json!({
                            "lastAccepted": la,
                            "lastUncertain": lu,
                            "lastRejected": lr,
                        });
                        break;
                    }
                    Err(err) => {
                        let _ = Object::take(db);
                        if attempt == 1 {
                            eprintln!("signup_health query error: {err}");
                        }
                    }
                }
            }
            Err(err) => {
                if attempt == 1 {
                    eprintln!("signup_health pool error: {err}");
                }
            }
        }
    }
    let ready = database && schema && sender != "missing";
    let status = if ready { 200 } else { 503 };
    Ok((
        status,
        json!({
            "ready": ready,
            "checks": { "database": database, "schema": schema, "sender": sender },
            "delivery": delivery,
        }),
    ))
}

pub async fn room_health(
    pool: &Pool,
    configured_token: Option<&str>,
    headers: &HeaderMap,
) -> Result<(u16, Value)> {
    verify_operator(configured_token, headers)?;
    let mut row_opt = None;
    for attempt in 0..2 {
        match pool.get().await {
            Ok(db) => {
                match db
                    .query_one("SELECT * FROM pv.room_operator_health()", &[])
                    .await
                {
                    Ok(row) => {
                        row_opt = Some(row);
                        break;
                    }
                    Err(err) => {
                        let _ = Object::take(db);
                        if attempt == 1 {
                            eprintln!("room_health query error: {err}");
                        }
                    }
                }
            }
            Err(err) => {
                if attempt == 1 {
                    eprintln!("room_health pool error: {err}");
                }
            }
        }
    }
    let Some(row) = row_opt else {
        return Ok((
            503,
            json!({ "ready": false, "checks": { "database": false } }),
        ));
    };
    let worker: bool = row.get("worker_ready");
    let live_processor: bool = row.get("live_worker_ready");
    let queue: bool = row.get("queue_ready");
    let completions: bool = row.get("completion_ready");
    let completed: i64 = row.get("completed");
    let failed: i64 = row.get("failed");
    let missed: i64 = row.get("missed");
    let turn_limit: i32 = row.get("turn_limit");
    let reserved: i32 = row.get("reserved");
    let budget = reserved < turn_limit;
    let ready = worker && live_processor && queue && completions && budget;
    let status = if ready { 200 } else { 503 };
    Ok((
        status,
        json!({
            "ready": ready,
            "checks": {
                "worker": worker,
                "liveProcessor": live_processor,
                "queue": queue,
                "completions": completions,
                "budget": budget,
            },
            "totals": {
                "completed": completed,
                "failed": failed,
                "missed": missed,
            },
            "budget": {
                "reserved": reserved,
                "dailyTurns": turn_limit,
            },
        }),
    ))
}
