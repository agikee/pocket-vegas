use deadpool_postgres::Pool;
use pv_core::error::{Result, ensure};
use serde_json::Value;

const PILOT_ROUTES: &[&str] = &[
    "/ops/signup-health",
    "/notice",
    "/health",
    "/signup",
    "/login",
    "/logout",
    "/pair",
    "/me",
    "/auth/google/start",
    "/auth/google/pending",
    "/auth/google/signup",
    "/auth/google/link",
    "/auth/password/start",
    "/auth/password/reset",
    "/me/deletion/start",
    "/me/deletion/confirm",
    "/auth/email/start",
    "/auth/email/open",
    "/auth/email/pending",
    "/me/handle",
    "/consent",
    "/connector/status",
    "/connector/delegation",
    "/people/lookup",
    "/friends",
    "/friends/resolve",
    "/agents",
];

fn is_hex_or_dash(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}

fn matches_pilot_record(path: &str) -> bool {
    let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    match parts.as_slice() {
        ["agents", id] if is_hex_or_dash(id) => true,
        ["agents", id, "pairing" | "hosted"] if is_hex_or_dash(id) => true,
        ["friends", id] if is_hex_or_dash(id) => true,
        ["friends", id, "access" | "field"] if is_hex_or_dash(id) => true,
        _ => false,
    }
}

pub fn check_pilot_route(path: &str, scoped: bool) -> Result<()> {
    ensure(
        !scoped && (PILOT_ROUTES.contains(&path) || matches_pilot_record(path)),
        404,
        "unavailable_in_pilot",
    )
}

pub fn check_pilot_body(path: &str, body: &Value) -> Result<()> {
    if path.starts_with("/agents")
        && let Some(obj) = body.as_object()
        && let Some(scopes) = obj.get("scopes").and_then(Value::as_array)
    {
        ensure(
            scopes
                .iter()
                .all(|s| matches!(s.as_str(), Some("friends" | "access"))),
            400,
            "unavailable_in_pilot",
        )?;
        if let Some(fields) = obj.get("accessFields").and_then(Value::as_array) {
            ensure(
                !fields.iter().any(|f| f.as_str() == Some("profile")),
                400,
                "unavailable_in_pilot",
            )?;
        }
    }
    Ok(())
}

pub async fn prune_pilot_logins(pool: &Pool) {
    if let Ok(db) = pool.get().await {
        let _ = db
            .execute(
                "WITH sessions AS ( \
                   DELETE FROM pv.sessions WHERE expires_at <= now() AND digest IN ( \
                     SELECT digest FROM pv.sessions WHERE expires_at <= now() ORDER BY expires_at LIMIT 32 \
                   ) \
                 ) DELETE FROM pv.auth_limits WHERE resets_at <= now() AND bucket IN ( \
                   SELECT bucket FROM pv.auth_limits WHERE resets_at <= now() ORDER BY resets_at LIMIT 64 \
                 )",
                &[],
            )
            .await;
    }
}
