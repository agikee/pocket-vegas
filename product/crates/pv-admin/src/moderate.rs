use pv_core::input::parse_uuid;
use pv_db::{DbRole, DbSettings, pg_constraint};

pub async fn run_moderate(args: &[String]) -> Result<String, String> {
    if args.len() != 2 || !matches!(args[0].as_str(), "suspend" | "reinstate") {
        return Err("Usage: pv-admin moderate-owner suspend|reinstate OWNER_UUID".to_string());
    }
    let action = args[0].as_str();
    let owner_id = parse_uuid(&args[1]).map_err(|_| "Invalid owner UUID".to_string())?;
    let settings = DbSettings::for_role(DbRole::Admin)?;
    let pool = settings.build_pool()?;

    for attempt in 1..=3 {
        let client = pool
            .get()
            .await
            .map_err(|e| format!("Database connection failed: {e}"))?;
        match client
            .query_one(
                "SELECT pv.set_owner_suspension($1,$2) AS changed",
                &[&owner_id, &(action == "suspend")],
            )
            .await
        {
            Ok(row) => {
                let changed: Option<bool> = row.get("changed");
                let Some(changed) = changed else {
                    return Err("Owner ID was not found".to_string());
                };
                let state = if action == "suspend" {
                    "suspended"
                } else {
                    "active"
                };
                return Ok(if changed {
                    format!("Owner is now {state}")
                } else {
                    format!("Owner is already {state}")
                });
            }
            Err(err) => {
                let retryable = pg_constraint(&err)
                    .map(|(code, _)| matches!(code, "40P01" | "40001"))
                    .unwrap_or(false);
                if attempt >= 3 || !retryable {
                    return Err(match pg_constraint(&err) {
                        Some((code, _)) => format!("Moderation failed ({code})"),
                        None => "Moderation failed".to_string(),
                    });
                }
            }
        }
    }
    Err("Moderation failed".to_string())
}
