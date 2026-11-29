use std::env;
use std::io::Write;
use std::process::{Command, Stdio};

use chrono::{DateTime, SecondsFormat, Utc};
use pv_core::crypto::{digest_hex, random_token};
use pv_core::input::parse_uuid;
use pv_db::{DbRole, DbSettings};
use uuid::Uuid;

pub async fn run_signup_invite(args: &[String]) -> Result<(), String> {
    let action = args.first().map(String::as_str).unwrap_or("issue");
    let id = args.get(1);
    if !matches!(action, "issue" | "revoke")
        || (action == "issue" && id.is_some())
        || args.len() > 2
    {
        return Err("Use issue or revoke <invitation-id>".to_string());
    }
    if env::var("PV_API_DATABASE_URL").is_ok_and(|s| !s.is_empty())
        && env::var("PV_ADMIN_DATABASE_URL")
            .ok()
            .filter(|s| !s.is_empty())
            .is_none()
    {
        return Err(
            "Supply the matching PV_ADMIN_DATABASE_URL in your operator environment".to_string(),
        );
    }
    let settings = DbSettings::for_role(DbRole::Admin)?;
    let pool = settings.build_pool()?;
    let db = pool
        .get()
        .await
        .map_err(|e| format!("Database connection failed: {e}"))?;

    if action == "issue" {
        let code = random_token();
        let hash = digest_hex(&code);
        let row = db
            .query_one(
                "INSERT INTO pv.signup_invitations(digest) VALUES($1) RETURNING id, expires_at",
                &[&hash],
            )
            .await
            .map_err(|e| format!("Failed to issue invitation: {e}"))?;
        let invite_id: Uuid = row.get("id");
        let expires_at: DateTime<Utc> = row.get("expires_at");
        let iso = expires_at.to_rfc3339_opts(SecondsFormat::Millis, true);

        let print_stdout =
            env::var("PV_PRINT_INVITE").ok().as_deref() == Some("1") || !cfg!(target_os = "macos");
        if !print_stdout {
            let mut child = Command::new("pbcopy")
                .stdin(Stdio::piped())
                .spawn()
                .map_err(|e| format!("Failed to launch pbcopy: {e}"))?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin
                    .write_all(code.as_bytes())
                    .map_err(|e| format!("Failed to write to pbcopy: {e}"))?;
            }
            let status = child.wait().map_err(|e| format!("pbcopy failed: {e}"))?;
            if !status.success() {
                return Err("pbcopy exited with error".to_string());
            }
            println!("Invitation copied. ID {invite_id} expires {iso}");
        } else {
            eprintln!("Invitation ID {invite_id} expires {iso}");
            println!("{code}");
        }
    } else {
        let Some(raw_id) = id else {
            return Err("Use issue or revoke <invitation-id>".to_string());
        };
        let invite_id = parse_uuid(raw_id).map_err(|_| "Invalid invitation ID".to_string())?;
        let changed = db
            .execute(
                "UPDATE pv.signup_invitations SET revoked_at=now() WHERE id=$1 AND used_at IS NULL AND revoked_at IS NULL",
                &[&invite_id],
            )
            .await
            .map_err(|e| format!("Failed to revoke invitation: {e}"))?;
        if changed > 0 {
            println!("Invitation revoked.");
        } else {
            println!("No active invitation matched.");
        }
    }
    Ok(())
}
