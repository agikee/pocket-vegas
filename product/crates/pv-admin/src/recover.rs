use std::env;
use std::fs;
use std::path::Path;

use pv_db::{DbRole, DbSettings, connect_live, product_root};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_postgres::{Client, Row};
use url::Url;
use uuid::Uuid;

fn is_valid_clone_name(name: &str) -> bool {
    let Some(hex_part) = name.strip_prefix("pv_restore_") else {
        return false;
    };
    hex_part.len() == 32
        && hex_part
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn admin_settings_for_db(dbname: &str) -> Result<DbSettings, String> {
    if let Ok(url_str) = env::var("PV_ADMIN_DATABASE_URL")
        && !url_str.is_empty()
    {
        let mut parsed =
            Url::parse(&url_str).map_err(|_| "Invalid PV_ADMIN_DATABASE_URL".to_string())?;
        if parsed.path() != "/pocketvegas" {
            return Err("The admin URL must select the original pocketvegas database.".to_string());
        }
        parsed.set_path(&format!("/{dbname}"));
        let mut s = DbSettings::from_url(parsed.as_str())?;
        s = s
            .with_no_timeouts()
            .with_application_name("pv-account-recovery");
        return Ok(s);
    }
    let mut s = DbSettings::for_role(DbRole::Admin)?;
    s = s
        .with_database(dbname)
        .with_no_timeouts()
        .with_application_name("pv-account-recovery");
    Ok(s)
}

async fn transfer_owners(
    source: &Client,
    target: Option<&Client>,
    hasher: &mut Sha256,
) -> Result<(), String> {
    hasher.update(b"current_owners\n");
    source
        .batch_execute(
            "DECLARE evidence NO SCROLL CURSOR FOR \
             SELECT id, encode(sha256(convert_to(email,'UTF8')),'hex') AS email_digest, \
             password_hash, google_subject, \
             to_char(password_email_verified_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS verified_at, \
             to_char(suspended_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS suspended_at, \
             handle FROM pv.owners ORDER BY id",
        )
        .await
        .map_err(|e| format!("Cursor open failed: {e}"))?;

    loop {
        let rows: Vec<Row> = source
            .query("FETCH FORWARD 256 FROM evidence", &[])
            .await
            .map_err(|e| format!("Cursor fetch failed: {e}"))?;
        if rows.is_empty() {
            break;
        }
        let batch_vals: Vec<Value> = rows
            .iter()
            .map(|r| {
                let id: Uuid = r.get("id");
                let email_digest: String = r.get("email_digest");
                let password_hash: Option<String> = r.get("password_hash");
                let google_subject: Option<String> = r.get("google_subject");
                let verified_at: Option<String> = r.get("verified_at");
                let suspended_at: Option<String> = r.get("suspended_at");
                let handle: String = r.get("handle");
                json!({
                    "id": id.to_string(),
                    "email_digest": email_digest,
                    "password_hash": password_hash,
                    "google_subject": google_subject,
                    "verified_at": verified_at,
                    "suspended_at": suspended_at,
                    "handle": handle,
                })
            })
            .collect();
        let batch_json = serde_json::to_string(&batch_vals).map_err(|e| e.to_string())?;
        hasher.update(batch_json.as_bytes());
        hasher.update(b"\n");
        if let Some(t) = target {
            t.execute(
                "INSERT INTO pg_temp.current_owners \
                 SELECT * FROM jsonb_to_recordset($1::text::jsonb) AS batch(\
                 id uuid,email_digest text,password_hash text,google_subject text,\
                 verified_at timestamptz,suspended_at timestamptz,handle text)",
                &[&batch_json],
            )
            .await
            .map_err(|e| format!("Insert current_owners failed: {e}"))?;
        }
    }
    source
        .batch_execute("CLOSE evidence")
        .await
        .map_err(|e| format!("Cursor close failed: {e}"))?;
    Ok(())
}

async fn transfer_handles(
    source: &Client,
    target: Option<&Client>,
    hasher: &mut Sha256,
) -> Result<(), String> {
    hasher.update(b"current_handles\n");
    source
        .batch_execute(
            "DECLARE evidence NO SCROLL CURSOR FOR SELECT handle FROM pv.reserved_handles ORDER BY handle COLLATE \"C\"",
        )
        .await
        .map_err(|e| format!("Cursor open failed: {e}"))?;

    loop {
        let rows: Vec<Row> = source
            .query("FETCH FORWARD 256 FROM evidence", &[])
            .await
            .map_err(|e| format!("Cursor fetch failed: {e}"))?;
        if rows.is_empty() {
            break;
        }
        let batch_vals: Vec<Value> = rows
            .iter()
            .map(|r| {
                let handle: String = r.get("handle");
                json!({ "handle": handle })
            })
            .collect();
        let batch_json = serde_json::to_string(&batch_vals).map_err(|e| e.to_string())?;
        hasher.update(batch_json.as_bytes());
        hasher.update(b"\n");
        if let Some(t) = target {
            t.execute(
                "INSERT INTO pg_temp.current_handles \
                 SELECT * FROM jsonb_to_recordset($1::text::jsonb) AS batch(handle text)",
                &[&batch_json],
            )
            .await
            .map_err(|e| format!("Insert current_handles failed: {e}"))?;
        }
    }
    source
        .batch_execute("CLOSE evidence")
        .await
        .map_err(|e| format!("Cursor close failed: {e}"))?;
    Ok(())
}

fn sanitize_recovery_error(msg: String) -> String {
    const SAFE: [&str; 7] = [
        "Checkpoint differs from the current primary. Restore remains offline.",
        "Restore has no matching backup lineage.",
        "A current original primary is required.",
        "Expected an isolated restore database with runtime connections disabled",
        "Restored authority or queued work remains after quarantine",
        "Recovered account state or receipts differ from expected state",
        "Account identity mismatch",
    ];
    for s in SAFE {
        if msg.contains(s) {
            return s.to_string();
        }
    }
    "Recovery check failed. Verify the source, clone access and database configuration.".to_string()
}

pub async fn run_recover(args: &[String]) -> Result<String, String> {
    let mode = args.first().map(String::as_str).unwrap_or("");
    let opening =
        mode == "open" && args.len() == 3 && is_valid_clone_name(&args[1]) && is_hex64(&args[2]);
    let checkpointing = mode == "checkpoint" && args.len() == 1;
    if !opening && !checkpointing {
        return Err(
            "Use recover-accounts checkpoint, or open <restore database> <current checkpoint>."
                .to_string(),
        );
    }

    let res = run_recover_inner(
        opening.then(|| (args[1].as_str(), args[2].as_str())),
        &product_root().join("db/restore-quarantine.sql"),
    )
    .await;

    res.map_err(sanitize_recovery_error)
}

async fn run_recover_inner(
    open_args: Option<(&str, &str)>,
    quarantine_sql_path: &Path,
) -> Result<String, String> {
    let source_settings = admin_settings_for_db("pocketvegas")?;
    let source_conn = connect_live(&source_settings).await?;
    let source = &source_conn.client;

    source
        .batch_execute(
            "BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL row_security=off; SET LOCAL search_path=pg_catalog,pg_temp",
        )
        .await
        .map_err(|e| e.to_string())?;

    let origin_row = source
        .query_opt(
            "SELECT current_database() AS db, pg_is_in_recovery() AS replica, r.lineage, \
             s.system_identifier::text AS cluster, d.oid::text AS database_id, \
             left(pg_walfile_name(pg_current_wal_lsn()),8) AS timeline \
             FROM pv.recovery_origin r, pg_control_system() s, pg_database d \
             WHERE d.datname=current_database() AND r.source_database=d.oid AND r.source_cluster=s.system_identifier::text",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?;

    let Some(origin) = origin_row else {
        return Err("A current original primary is required.".to_string());
    };
    let db_name: String = origin.get("db");
    let replica: bool = origin.get("replica");
    let lineage: Uuid = origin.get("lineage");
    let cluster: String = origin.get("cluster");
    let database_id: String = origin.get("database_id");
    let timeline: String = origin.get("timeline");
    if db_name != "pocketvegas" || replica {
        return Err("A current original primary is required.".to_string());
    }

    source
        .batch_execute("LOCK TABLE pv.owners, pv.reserved_handles IN SHARE MODE")
        .await
        .map_err(|e| e.to_string())?;

    let origin_json = json!({
        "db": db_name,
        "replica": replica,
        "lineage": lineage.to_string(),
        "cluster": cluster,
        "database_id": database_id,
        "timeline": timeline,
    });
    let mut hasher = Sha256::new();
    hasher.update(origin_json.to_string().as_bytes());
    hasher.update(b"\n");

    let target_conn = if let Some((clone, _)) = open_args {
        let target_settings = admin_settings_for_db(clone)?;
        let tc = connect_live(&target_settings).await?;
        let t = &tc.client;
        t.batch_execute(
            "BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL row_security=off; \
             SET LOCAL search_path=pg_catalog,pg_temp; SET LOCAL log_parameter_max_length=0; \
             SET LOCAL log_parameter_max_length_on_error=0",
        )
        .await
        .map_err(|e| e.to_string())?;
        t.execute("SELECT pv.assert_restore_isolated()", &[])
            .await
            .map_err(|e| e.to_string())?;
        let restored = t
            .query_opt(
                "SELECT current_database() AS db, lineage FROM pv.recovery_origin WHERE source_cluster=$1",
                &[&cluster],
            )
            .await
            .map_err(|e| e.to_string())?;
        let Some(rrow) = restored else {
            return Err("Restore has no matching backup lineage.".to_string());
        };
        let rdb: String = rrow.get("db");
        let rlineage: Uuid = rrow.get("lineage");
        if rdb != clone || rlineage != lineage {
            return Err("Restore has no matching backup lineage.".to_string());
        }
        t.batch_execute(
            "CREATE TEMP TABLE current_owners (id uuid PRIMARY KEY,email_digest text NOT NULL,\
             password_hash text,google_subject text,verified_at timestamptz,suspended_at timestamptz,handle text NOT NULL) ON COMMIT DROP;\
             CREATE TEMP TABLE current_handles(handle text PRIMARY KEY) ON COMMIT DROP",
        )
        .await
        .map_err(|e| e.to_string())?;
        Some(tc)
    } else {
        None
    };

    let target_client = target_conn.as_ref().map(|c| &c.client);
    transfer_owners(source, target_client, &mut hasher).await?;
    transfer_handles(source, target_client, &mut hasher).await?;

    let has_allowance: Option<String> = source
        .query_one(
            "SELECT to_regclass('pv.model_allowance')::text AS relation",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?
        .get("relation");

    let mut allowance: Option<(i32, String, i32)> = None;
    if has_allowance.is_some() {
        source
            .batch_execute("LOCK TABLE pv.model_allowance IN SHARE MODE")
            .await
            .map_err(|e| e.to_string())?;
        let row = source
            .query_opt(
                "SELECT daily_turn_limit, usage_day::text AS usage_day, reserved FROM pv.model_allowance WHERE singleton",
                &[],
            )
            .await
            .map_err(|e| e.to_string())?;
        let Some(r) = row else {
            return Err("Missing model budget state".to_string());
        };
        let limit: i32 = r.get("daily_turn_limit");
        let usage_day: String = r.get("usage_day");
        let reserved: i32 = r.get("reserved");
        let ajson = json!({
            "daily_turn_limit": limit,
            "usage_day": usage_day,
            "reserved": reserved,
        });
        hasher.update(ajson.to_string().as_bytes());
        hasher.update(b"\n");
        allowance = Some((limit, usage_day, reserved));
    }

    let actual = hex::encode(hasher.finalize());
    let Some((clone, expected_checkpoint)) = open_args else {
        return Ok(actual);
    };
    if actual != expected_checkpoint {
        return Err(
            "Checkpoint differs from the current primary. Restore remains offline.".to_string(),
        );
    }

    let t = target_client.expect("target open");
    let quarantine_sql = fs::read_to_string(quarantine_sql_path).map_err(|e| e.to_string())?;
    t.batch_execute(&quarantine_sql)
        .await
        .map_err(|e| e.to_string())?;

    let target_has_allowance: Option<String> = t
        .query_one(
            "SELECT to_regclass('pv.model_allowance')::text AS relation",
            &[],
        )
        .await
        .map_err(|e| e.to_string())?
        .get("relation");
    if target_has_allowance.is_some() {
        if let Some((limit, usage_day, reserved)) = allowance {
            t.execute(
                "UPDATE pv.model_allowance SET daily_turn_limit=$1, usage_day=$2::text::date, reserved=$3 WHERE singleton",
                &[&limit, &usage_day, &reserved],
            )
            .await
            .map_err(|e| e.to_string())?;
        } else {
            t.execute(
                "UPDATE pv.model_allowance SET daily_turn_limit=0 WHERE singleton",
                &[],
            )
            .await
            .map_err(|e| e.to_string())?;
        }
    }

    t.execute(
        "UPDATE pv.recovery_origin SET source_database=(SELECT oid FROM pg_database WHERE datname=current_database())",
        &[],
    )
    .await
    .map_err(|e| e.to_string())?;
    t.batch_execute(&format!(
        "GRANT CONNECT ON DATABASE {clone} TO pv_api,pv_decision,pv_room"
    ))
    .await
    .map_err(|e| e.to_string())?;

    source
        .query_one("SELECT 1", &[])
        .await
        .map_err(|e| e.to_string())?;
    t.batch_execute("COMMIT").await.map_err(|e| e.to_string())?;

    Ok(
        "Account changes reconciled, receipts verified and restored runtime connections enabled."
            .to_string(),
    )
}
