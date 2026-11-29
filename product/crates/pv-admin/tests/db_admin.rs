use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

use pv_db::{DbRole, DbSettings, product_root, verify_role};
use uuid::Uuid;

struct TempPg {
    dir: PathBuf,
    port: u16,
    root: PathBuf,
}

impl TempPg {
    fn start() -> Self {
        let root = product_root();
        let short = &Uuid::new_v4().simple().to_string()[..8];
        let dir = PathBuf::from(format!("/tmp/pv-db-{short}"));
        fs::create_dir_all(&dir).unwrap();
        let port = 55481;
        let out = Command::new("python3")
            .args(["bin/local-db.py", "up"])
            .current_dir(&root)
            .env("PV_STATE_DIR", &dir)
            .env("PV_DB_PORT", port.to_string())
            .output()
            .expect("spawn local-db.py");
        assert!(
            out.status.success(),
            "local-db.py up failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        Self { dir, port, root }
    }

    fn settings(&self, role: DbRole, dbname: &str) -> DbSettings {
        DbSettings::for_socket(self.dir.join("socket"), self.port, role, dbname)
    }

    fn run_admin(&self, args: &[&str]) -> std::process::Output {
        Command::new(env!("CARGO_BIN_EXE_pv-admin"))
            .args(args)
            .current_dir(&self.root)
            .env("PV_STATE_DIR", &self.dir)
            .env("PV_DB_PORT", self.port.to_string())
            .env("PV_PRINT_INVITE", "1")
            .env_remove("PV_ADMIN_DATABASE_URL")
            .env_remove("PV_API_DATABASE_URL")
            .output()
            .expect("spawn pv-admin")
    }
}

impl Drop for TempPg {
    fn drop(&mut self) {
        let _ = Command::new("python3")
            .args(["bin/local-db.py", "stop"])
            .current_dir(&self.root)
            .env("PV_STATE_DIR", &self.dir)
            .env("PV_DB_PORT", self.port.to_string())
            .output();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
async fn migrate_roles_moderation_invites_and_recovery() {
    let pg = TempPg::start();

    // 1. Migrate twice (idempotent)
    let m1 = pg.run_admin(&["migrate"]);
    assert!(
        m1.status.success(),
        "migrate 1 failed: {}",
        String::from_utf8_lossy(&m1.stderr)
    );
    let m2 = pg.run_admin(&["migrate"]);
    assert!(
        m2.status.success(),
        "migrate 2 failed: {}",
        String::from_utf8_lossy(&m2.stderr)
    );

    // 2. Verify all 3 restricted roles + reject admin on api role check
    for role in [DbRole::Api, DbRole::Decision, DbRole::Room] {
        let pool = pg.settings(role, "pocketvegas").build_pool().unwrap();
        verify_role(&pool, role).await.expect("role check ok");
    }
    let admin_pool = pg
        .settings(DbRole::Admin, "pocketvegas")
        .build_pool()
        .unwrap();
    assert!(verify_role(&admin_pool, DbRole::Api).await.is_err());

    // 3. Issue and revoke signup invitation
    let inv = pg.run_admin(&["signup-invite", "issue"]);
    assert!(
        inv.status.success(),
        "invite issue failed: {}",
        String::from_utf8_lossy(&inv.stderr)
    );
    let code = String::from_utf8_lossy(&inv.stdout).trim().to_string();
    assert_eq!(code.len(), 43);
    let stderr = String::from_utf8_lossy(&inv.stderr);
    let invite_id = stderr
        .split_whitespace()
        .nth(2)
        .expect("invite id in stderr");
    let rev = pg.run_admin(&["signup-invite", "revoke", invite_id]);
    assert!(rev.status.success());
    assert!(String::from_utf8_lossy(&rev.stdout).contains("Invitation revoked."));

    // 4. Insert synthetic owner & verify moderate-owner suspend/reinstate
    let admin = admin_pool.get().await.unwrap();
    let owner_id: Uuid = admin
        .query_one(
            "INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle) \
             VALUES('Test Owner','test@example.invalid','s1:00:00','openai-decisions-3',true,'test_owner_1') RETURNING id",
            &[],
        )
        .await
        .unwrap()
        .get(0);

    let s1 = pg.run_admin(&["moderate-owner", "suspend", &owner_id.to_string()]);
    assert!(s1.status.success());
    assert!(String::from_utf8_lossy(&s1.stdout).contains("Owner is now suspended"));
    let s2 = pg.run_admin(&["moderate-owner", "suspend", &owner_id.to_string()]);
    assert!(s2.status.success());
    assert!(String::from_utf8_lossy(&s2.stdout).contains("Owner is already suspended"));
    let r1 = pg.run_admin(&["moderate-owner", "reinstate", &owner_id.to_string()]);
    assert!(r1.status.success());
    assert!(String::from_utf8_lossy(&r1.stdout).contains("Owner is now active"));

    // 5. Recovery checkpoint & isolated clone reconciliation
    let cp_out = pg.run_admin(&["recover-accounts", "checkpoint"]);
    assert!(
        cp_out.status.success(),
        "checkpoint failed: {}",
        String::from_utf8_lossy(&cp_out.stderr)
    );
    let checkpoint = String::from_utf8_lossy(&cp_out.stdout).trim().to_string();
    assert_eq!(checkpoint.len(), 64);

    // Dump pocketvegas and restore into an isolated pv_restore_<32hex> clone
    let clone_name = format!("pv_restore_{}", Uuid::new_v4().simple());
    let dump = Command::new("pg_dump")
        .args([
            "--host",
            &pg.dir.join("socket").to_string_lossy(),
            "--port",
            &pg.port.to_string(),
            "--username",
            "pv_admin",
            "--format=plain",
            "pocketvegas",
        ])
        .output()
        .unwrap();
    assert!(dump.status.success());

    let postgres_pool = pg.settings(DbRole::Admin, "postgres").build_pool().unwrap();
    let pconn = postgres_pool.get().await.unwrap();
    pconn
        .batch_execute(&format!(
            "CREATE DATABASE {clone_name} WITH ALLOW_CONNECTIONS false"
        ))
        .await
        .unwrap();
    pconn
        .batch_execute(&format!(
            "REVOKE CONNECT ON DATABASE {clone_name} FROM PUBLIC, pv_api, pv_decision, pv_room; \
             ALTER DATABASE {clone_name} WITH ALLOW_CONNECTIONS true;"
        ))
        .await
        .unwrap();

    let restore = Command::new("psql")
        .args([
            "-X",
            "-v",
            "ON_ERROR_STOP=1",
            "-h",
            &pg.dir.join("socket").to_string_lossy(),
            "-p",
            &pg.port.to_string(),
            "-U",
            "pv_admin",
            "-d",
            &clone_name,
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    use std::io::Write;
    restore
        .stdin
        .as_ref()
        .unwrap()
        .write_all(&dump.stdout)
        .unwrap();
    let restore_out = restore.wait_with_output().unwrap();
    assert!(
        restore_out.status.success(),
        "psql restore failed: {}",
        String::from_utf8_lossy(&restore_out.stderr)
    );

    // Suspend owner AFTER snapshot -> old checkpoint must be rejected!
    let _ = pg.run_admin(&["moderate-owner", "suspend", &owner_id.to_string()]);
    let bad_open = pg.run_admin(&["recover-accounts", "open", &clone_name, &checkpoint]);
    assert!(!bad_open.status.success());
    assert!(
        String::from_utf8_lossy(&bad_open.stderr)
            .contains("Checkpoint differs from the current primary")
    );

    // Fresh checkpoint reconciles suspension onto clone and enables runtime connections
    let cp2 = String::from_utf8_lossy(&pg.run_admin(&["recover-accounts", "checkpoint"]).stdout)
        .trim()
        .to_string();
    let good_open = pg.run_admin(&["recover-accounts", "open", &clone_name, &cp2]);
    assert!(
        good_open.status.success(),
        "recover open failed: {}",
        String::from_utf8_lossy(&good_open.stderr)
    );

    let clone_api = pg.settings(DbRole::Api, &clone_name).build_pool().unwrap();
    let row = clone_api
        .get()
        .await
        .unwrap()
        .query_one(
            "SELECT suspended_at IS NOT NULL AS suspended FROM pv.owners WHERE id=$1",
            &[&owner_id],
        )
        .await
        .unwrap();
    let suspended: bool = row.get("suspended");
    assert!(suspended, "post-backup suspension must be reconciled");
}
