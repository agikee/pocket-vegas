use std::fs;
use std::path::Path;
use std::time::Instant;

use pv_core::crypto::digest_hex;
use pv_db::{DbRole, DbSettings, connect_live, product_root};

fn is_migration_file(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.len() < 9 || !name.ends_with(".sql") {
        return false;
    }
    bytes[0..3].iter().all(u8::is_ascii_digit)
        && bytes[3] == b'_'
        && bytes[4..bytes.len() - 4]
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b == b'_')
}

pub async fn run_migrate(settings: &DbSettings, migrations_dir: &Path) -> Result<(), String> {
    let mut no_timeout = settings.clone().with_no_timeouts();
    no_timeout.pg_config.application_name("pv-migrate");
    let conn = connect_live(&no_timeout).await?;
    let db = &conn.client;

    db.execute("SELECT pg_advisory_lock(317881142)", &[])
        .await
        .map_err(|e| format!("Failed to acquire migration lock: {e}"))?;

    let result = async {
        db.batch_execute(
            "CREATE SCHEMA IF NOT EXISTS pv;
             CREATE TABLE IF NOT EXISTS pv.migrations(
               name text PRIMARY KEY,
               hash text NOT NULL,
               applied_at timestamptz DEFAULT now()
             );",
        )
        .await
        .map_err(|e| format!("Failed to initialize pv.migrations: {e}"))?;

        let mut names: Vec<String> = fs::read_dir(migrations_dir)
            .map_err(|e| format!("Failed to read migrations directory: {e}"))?
            .filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| is_migration_file(n))
            .collect();
        names.sort();

        for name in names {
            let sql = fs::read_to_string(migrations_dir.join(&name))
                .map_err(|e| format!("Failed to read migration {name}: {e}"))?;
            let hash = digest_hex(&sql);
            let previous = db
                .query_opt("SELECT hash FROM pv.migrations WHERE name=$1", &[&name])
                .await
                .map_err(|e| format!("Failed to check migration {name}: {e}"))?;
            if let Some(row) = previous {
                let prev_hash: String = row.get(0);
                if prev_hash != hash {
                    return Err(format!("Applied migration changed: {name}"));
                }
                continue;
            }
            let start = Instant::now();
            db.batch_execute("BEGIN")
                .await
                .map_err(|e| format!("BEGIN failed: {e}"))?;
            if let Err(e) = db.batch_execute(&sql).await {
                let _ = db.batch_execute("ROLLBACK").await;
                return Err(format!("Migration {name} failed: {e}"));
            }
            if let Err(e) = db
                .execute(
                    "INSERT INTO pv.migrations(name,hash) VALUES($1,$2)",
                    &[&name, &hash],
                )
                .await
            {
                let _ = db.batch_execute("ROLLBACK").await;
                return Err(format!("Recording migration {name} failed: {e}"));
            }
            db.batch_execute("COMMIT")
                .await
                .map_err(|e| format!("COMMIT failed for {name}: {e}"))?;
            println!(
                "Applied {} in {} ms",
                name,
                start.elapsed().as_millis().max(1)
            );
        }
        Ok(())
    }
    .await;

    let _ = db
        .execute("SELECT pg_advisory_unlock(317881142)", &[])
        .await;
    result
}

pub async fn cli() -> Result<(), String> {
    let settings = DbSettings::for_role(DbRole::Admin)?;
    let dir = product_root().join("db/migrations");
    run_migrate(&settings, &dir).await
}
