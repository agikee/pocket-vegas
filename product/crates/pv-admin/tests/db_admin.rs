use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::time::Instant;

use pv_db::{DbRole, DbSettings, product_root, verify_role};
use uuid::Uuid;

struct TempPg {
    dir: PathBuf,
    port: u16,
    root: PathBuf,
}

impl TempPg {
    fn start() -> Self {
        Self::start_on(55481)
    }

    fn start_on(port: u16) -> Self {
        let root = product_root();
        let short = &Uuid::new_v4().simple().to_string()[..8];
        let dir = PathBuf::from(format!("/tmp/pv-db-{short}"));
        fs::create_dir_all(&dir).unwrap();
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

#[tokio::test]
async fn schema_038_custom_dump_restore_and_quarantine_drill() {
    let pg = TempPg::start_on(55482);

    let m = pg.run_admin(&["migrate"]);
    assert!(
        m.status.success(),
        "migrate failed: {}",
        String::from_utf8_lossy(&m.stderr)
    );

    let admin_pool = pg
        .settings(DbRole::Admin, "pocketvegas")
        .build_pool()
        .unwrap();
    let admin = admin_pool.get().await.unwrap();

    // 1. Seed rich schema-038 state across migrations 001..=038 BEFORE backup.
    let alice_id: Uuid = admin
        .query_one(
            "INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle,default_invite,default_profile_fields) \
             VALUES('Alice One','alice@example.invalid','s1:alice_old:00','openai-decisions-3',true,'alice_one',true,ARRAY['cuisine','budget']) RETURNING id",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    let bob_id: Uuid = admin
        .query_one(
            "INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle,default_invite,default_profile_fields) \
             VALUES('Bob Two','bob@example.invalid','s1:bob_pw:00','openai-decisions-3',true,'bob_two',true,ARRAY['cuisine','dining_preferences']) RETURNING id",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    let carol_id: Uuid = admin
        .query_one(
            "INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle,default_invite,default_profile_fields) \
             VALUES('Carol Three','carol@example.invalid','s1:carol_pw:00','openai-decisions-3',true,'carol_three',true,ARRAY['budget']) RETURNING id",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    let carol_practice_id: Uuid = admin
        .query_one(
            "INSERT INTO pv.owners(display_name,email,password_hash,google_subject,consent_version,consent_allowed,handle,practice_for) \
             VALUES('Practice Partner','practice-carol@example.invalid',NULL,NULL,'openai-decisions-3',true,'pv_practice_carol_01',$1) RETURNING id",
            &[&carol_id],
        )
        .await
        .unwrap()
        .get(0);
    let dave_id: Uuid = admin
        .query_one(
            "INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle,default_invite,default_profile_fields) \
             VALUES('Dave Four','dave@example.invalid','s1:dave_pw:00','openai-decisions-3',true,'dave_four',true,ARRAY['pv_free_busy']) RETURNING id",
            &[],
        )
        .await
        .unwrap()
        .get(0);

    // Local + Remote MCP agents, meeting keys, RFC 7591 OAuth client, hosted grant, and pairing code.
    let alice_local: Uuid = admin
        .query_one(
            "INSERT INTO pv.agents(owner_id,name,host,scopes,token_hash,linked_at) \
             VALUES($1,'Alice Codex','codex',ARRAY['friends','requests','receipts'],'tok_alice_local',now()) RETURNING id",
            &[&alice_id],
        )
        .await
        .unwrap()
        .get(0);
    let _alice_pairing: Uuid = admin
        .query_one(
            "INSERT INTO pv.agents(owner_id,name,host,scopes,pairing_hash,pairing_until) \
             VALUES($1,'Alice Windsurf','windsurf',ARRAY['requests','receipts'],'pair_alice_ws',now()+interval '10 minutes') RETURNING id",
            &[&alice_id],
        )
        .await
        .unwrap()
        .get(0);
    let bob_remote: Uuid = admin
        .query_one(
            "INSERT INTO pv.agents(owner_id,name,host,scopes,linked_at) \
             VALUES($1,'Bob Remote MCP','remote-mcp',ARRAY['friends','requests','receipts'],now()) RETURNING id",
            &[&bob_id],
        )
        .await
        .unwrap()
        .get(0);
    let carol_local: Uuid = admin
        .query_one(
            "INSERT INTO pv.agents(owner_id,name,host,scopes,token_hash,linked_at) \
             VALUES($1,'Carol Cursor','cursor',ARRAY['requests','receipts'],'tok_carol_local',now()) RETURNING id",
            &[&carol_id],
        )
        .await
        .unwrap()
        .get(0);
    let dave_local: Uuid = admin
        .query_one(
            "INSERT INTO pv.agents(owner_id,name,host,scopes,token_hash,linked_at) \
             VALUES($1,'Dave Claude','claude-code',ARRAY['requests','receipts'],'tok_dave_local',now()) RETURNING id",
            &[&dave_id],
        )
        .await
        .unwrap()
        .get(0);

    let pub32: Vec<u8> = vec![0x42u8; 32];
    for agent_id in [alice_local, carol_local, dave_local] {
        admin
            .execute(
                "INSERT INTO pv.meeting_keys(agent,public_key) VALUES($1,$2)",
                &[&agent_id, &pub32],
            )
            .await
            .unwrap();
    }
    for (owner_id, agent_id) in [
        (alice_id, alice_local),
        (bob_id, bob_remote),
        (carol_id, carol_local),
        (dave_id, dave_local),
    ] {
        admin
            .execute(
                "UPDATE pv.owners SET incoming_agent=$2 WHERE id=$1",
                &[&owner_id, &agent_id],
            )
            .await
            .unwrap();
        admin
            .execute(
                "INSERT INTO pv.sessions(digest,owner_id,expires_at) VALUES($1,$2,now()+interval '7 days')",
                &[&format!("sess_{}", owner_id.simple()), &owner_id],
            )
            .await
            .unwrap();
    }

    // RFC 7591 OAuth client + hosted grant (035/036).
    admin
        .execute(
            "INSERT INTO pv.oauth_clients(client_id,client_name,redirect_uris) \
             VALUES('dcr_client_038','Remote MCP Test',ARRAY['https://client.example/callback'])",
            &[],
        )
        .await
        .unwrap();
    admin
        .execute(
            "INSERT INTO pv.hosted_grants(agent,client_id,resource,access_hash,access_until,refresh_hash,refresh_until) \
             VALUES($1,'dcr_client_038','http://127.0.0.1:4410/mcp','acc_hash_038',now()+interval '1 hour','ref_hash_038',now()+interval '7 days')",
            &[&bob_remote],
        )
        .await
        .unwrap();

    // Active auth flows using migration 038 expanded destinations + account action link + signup invitation.
    admin
        .execute(
            "INSERT INTO pv.google_auth_flows(digest,entry,destination) \
             VALUES('gflow_038','signup','agents/link/cursor')",
            &[],
        )
        .await
        .unwrap();
    admin
        .execute(
            "INSERT INTO pv.signup_email_links(digest,email,audience,destination) \
             VALUES('elink_038','invitee@example.invalid','http://127.0.0.1:4410','friends/add/@alice_one')",
            &[],
        )
        .await
        .unwrap();
    admin
        .execute(
            "INSERT INTO pv.account_action_links(digest,owner_id,purpose,audience) \
             VALUES('alink_038',$1,'password','http://127.0.0.1:4410')",
            &[&alice_id],
        )
        .await
        .unwrap();
    let inv = pg.run_admin(&["signup-invite", "issue"]);
    assert!(inv.status.success());

    // Friendships & grants (inheriting defaults + custom fields + pending friendship).
    let f_alice_dave: Uuid = admin
        .query_one(
            "INSERT INTO pv.friendships(sender,recipient,state) VALUES($1,$2,'accepted') RETURNING id",
            &[&alice_id, &dave_id],
        )
        .await
        .unwrap()
        .get(0);
    let f_alice_bob: Uuid = admin
        .query_one(
            "INSERT INTO pv.friendships(sender,recipient,state) VALUES($1,$2,'accepted') RETURNING id",
            &[&alice_id, &bob_id],
        )
        .await
        .unwrap()
        .get(0);
    let f_alice_carol: Uuid = admin
        .query_one(
            "INSERT INTO pv.friendships(sender,recipient,state) VALUES($1,$2,'accepted') RETURNING id",
            &[&alice_id, &carol_id],
        )
        .await
        .unwrap()
        .get(0);
    let f_bob_dave: Uuid = admin
        .query_one(
            "INSERT INTO pv.friendships(sender,recipient,state) VALUES($1,$2,'pending') RETURNING id",
            &[&bob_id, &dave_id],
        )
        .await
        .unwrap()
        .get(0);

    for (fid, o1, o2, lim) in [
        (f_alice_dave, alice_id, dave_id, 50i32),
        (f_alice_bob, alice_id, bob_id, 20i32),
        (f_alice_carol, alice_id, carol_id, 10i32),
    ] {
        for owner_id in [o1, o2] {
            admin
                .execute(
                    "INSERT INTO pv.grants(friendship,owner_id,invite,profile_fields,profile_inherits_default,daily_limit) \
                     VALUES($1,$2,true,ARRAY['cuisine','budget'],true,$3)",
                    &[&fid, &owner_id, &lim],
                )
                .await
                .unwrap();
        }
    }

    // Historical released receipts: one surviving (alice <-> dave), one shared with soon-deleted carol.
    let keep_proposal = Uuid::new_v4();
    let req_hist_keep: Uuid = admin
        .query_one(
            "INSERT INTO pv.requests(friend,sender,recipient,agent_a,agent_b,proposal,option_count,status,consent_a,consent_b,key,expires_at,cutoff,release_at) \
             VALUES($1,$2,$3,$4,$5,$6,3,'approved',1,1,$7,now()-interval '3 minutes',now()-interval '2 minutes',now()-interval '1 minute') RETURNING id",
            &[&f_alice_dave, &alice_id, &dave_id, &alice_local, &dave_local, &keep_proposal, &Uuid::new_v4()],
        )
        .await
        .unwrap()
        .get(0);
    admin
        .execute(
            "INSERT INTO pv.receipts(id,outcome,option) VALUES($1,'agreed',2)",
            &[&req_hist_keep],
        )
        .await
        .unwrap();
    admin
        .execute(
            "DELETE FROM pv.decision_jobs WHERE request_id=$1",
            &[&req_hist_keep],
        )
        .await
        .unwrap();

    let req_hist_delete: Uuid = admin
        .query_one(
            "INSERT INTO pv.requests(friend,sender,recipient,agent_a,agent_b,proposal,option_count,status,consent_a,consent_b,key,expires_at,cutoff,release_at) \
             VALUES($1,$2,$3,$4,$5,$6,3,'approved',1,1,$7,now()-interval '3 minutes',now()-interval '2 minutes',now()-interval '1 minute') RETURNING id",
            &[&f_alice_carol, &alice_id, &carol_id, &alice_local, &carol_local, &Uuid::new_v4(), &Uuid::new_v4()],
        )
        .await
        .unwrap()
        .get(0);
    admin
        .execute(
            "INSERT INTO pv.receipts(id,outcome,option) VALUES($1,'agreed',1)",
            &[&req_hist_delete],
        )
        .await
        .unwrap();
    admin
        .execute(
            "DELETE FROM pv.decision_jobs WHERE request_id=$1",
            &[&req_hist_delete],
        )
        .await
        .unwrap();

    // Pending shared shortlist with sealed envelope (034) + conversation room/seat + pinned delegate_seats (029).
    let req_shortlist: Uuid = admin
        .query_one(
            "INSERT INTO pv.requests(friend,sender,recipient,agent_a,agent_b,proposal,option_count,status,consent_a,consent_b,key,conversation_scoped,expires_at) \
             VALUES($1,$2,$3,$4,$5,$6,4,'pending',1,1,$7,true,now()+interval '10 minutes') RETURNING id",
            &[&f_alice_dave, &alice_id, &dave_id, &alice_local, &dave_local, &Uuid::new_v4(), &Uuid::new_v4()],
        )
        .await
        .unwrap()
        .get(0);
    admin
        .execute(
            "INSERT INTO pv.conversation_rooms(request_id,kind,notice,consent_b,incoming_rev,grant_rev,sender_rev,receiver_rev) \
             VALUES($1,'request','openai-decisions-3',1,1,1,1,1)",
            &[&req_shortlist],
        )
        .await
        .unwrap();
    let bind_a = "1".repeat(64);
    let tok_a = "2".repeat(64);
    admin
        .execute(
            "INSERT INTO pv.conversation_seats(request_id,side,agent,binding_hash,nonce,token_hash,expires_at) \
             VALUES($1,'sender',$2,$3,'nonce_shortlist',$4,now()+interval '1 hour')",
            &[&req_shortlist, &alice_local, &bind_a, &tok_a],
        )
        .await
        .unwrap();
    let sealed_env: Vec<u8> = vec![0xABu8; 100];
    let env_digest: Vec<u8> = vec![0xCDu8; 32];
    let route_ver = "a".repeat(64);
    admin
        .execute(
            "INSERT INTO pv.shared_shortlists(request_id,route_version,envelope_digest,envelope) \
             VALUES($1,$2,$3,$4)",
            &[&req_shortlist, &route_ver, &env_digest, &sealed_env],
        )
        .await
        .unwrap();
    admin
        .execute(
            "UPDATE pv.delegate_seats SET public_key='ephemeral_delegate_pub' WHERE request_id=$1",
            &[&req_shortlist],
        )
        .await
        .unwrap();
    admin
        .execute(
            "INSERT INTO pv.answers(request_id,agent_id,options) VALUES($1,$2,ARRAY[1,2])",
            &[&req_shortlist, &alice_local],
        )
        .await
        .unwrap();

    // Pending Remote <-> Local numbered request (037) with active room_job + decision_job.
    let req_remote_local: Uuid = admin
        .query_one(
            "INSERT INTO pv.requests(friend,sender,recipient,agent_a,agent_b,proposal,option_count,status,consent_a,consent_b,key,conversation_scoped,expires_at,cutoff,release_at) \
             VALUES($1,$2,$3,$4,$5,$6,3,'approved',1,1,$7,true,now()+interval '10 minutes',now()+interval '5 minutes',now()+interval '6 minutes') RETURNING id",
            &[&f_alice_bob, &bob_id, &alice_id, &bob_remote, &alice_local, &Uuid::new_v4(), &Uuid::new_v4()],
        )
        .await
        .unwrap()
        .get(0);
    admin
        .execute(
            "INSERT INTO pv.conversation_rooms(request_id,kind,notice,consent_b,incoming_rev,grant_rev,sender_rev,receiver_rev) \
             VALUES($1,'request','openai-decisions-3',1,1,1,1,1)",
            &[&req_remote_local],
        )
        .await
        .unwrap();
    let bind_b = "3".repeat(64);
    let tok_b = "4".repeat(64);
    admin
        .execute(
            "INSERT INTO pv.conversation_seats(request_id,side,agent,binding_hash,nonce,token_hash,expires_at) \
             VALUES($1,'receiver',$2,$3,'nonce_rl',$4,now()+interval '1 hour')",
            &[&req_remote_local, &alice_local, &bind_b, &tok_b],
        )
        .await
        .unwrap();
    admin
        .execute(
            "INSERT INTO pv.answers(request_id,agent_id,options) VALUES($1,$2,ARRAY[2,3]),($1,$3,ARRAY[1,2])",
            &[&req_remote_local, &bob_remote, &alice_local],
        )
        .await
        .unwrap();
    admin
        .execute(
            "INSERT INTO pv.decision_jobs(request_id,cutoff) VALUES($1,now()+interval '5 minutes') ON CONFLICT DO NOTHING",
            &[&req_remote_local],
        )
        .await
        .unwrap();
    admin
        .execute(
            "INSERT INTO pv.room_jobs(request_id,expects_opening,opening_key) VALUES($1,true,'opening_pub_038')",
            &[&req_remote_local],
        )
        .await
        .unwrap();

    // Pending meeting route with sealed envelope + unfinished command.
    let req_meeting: Uuid = admin
        .query_one(
            "INSERT INTO pv.requests(friend,sender,recipient,agent_a,agent_b,proposal,option_count,status,consent_a,consent_b,key,conversation_scoped,expires_at) \
             VALUES($1,$2,$3,$4,$5,$6,3,'pending',1,1,$7,true,now()+interval '10 minutes') RETURNING id",
            &[&f_alice_dave, &dave_id, &alice_id, &dave_local, &alice_local, &Uuid::new_v4(), &Uuid::new_v4()],
        )
        .await
        .unwrap()
        .get(0);
    admin
        .execute(
            "INSERT INTO pv.meeting_routes(request_id,recipient_agent,envelope,envelope_digest,consent_b,notice,incoming_rev,grant_rev,sender_rev,receiver_rev) \
             VALUES($1,$2,$3,$4,1,'openai-decisions-3',1,1,1,1)",
            &[&req_meeting, &alice_local, &sealed_env, &env_digest],
        )
        .await
        .unwrap();
    admin
        .execute(
            "INSERT INTO pv.commands(id,owner_id,agent_id,fingerprint,intent) \
             VALUES($1,$2,$3,'fp_038','{}'::jsonb)",
            &[&Uuid::new_v4(), &alice_id, &alice_local],
        )
        .await
        .unwrap();

    // Seed pre-backup model allowance.
    admin
        .execute(
            "UPDATE pv.model_allowance SET daily_turn_limit=64, reserved=11 WHERE singleton",
            &[],
        )
        .await
        .unwrap();

    // Verify stale checkpoint taken BEFORE post-backup mutations.
    let stale_cp =
        String::from_utf8_lossy(&pg.run_admin(&["recover-accounts", "checkpoint"]).stdout)
            .trim()
            .to_string();
    assert_eq!(stale_cp.len(), 64);

    // 2. Take a real PostgreSQL custom-format logical backup (`pg_dump -Fc`).
    let dump_path = pg.dir.join("backup_schema_038.dump");
    let t_dump = Instant::now();
    let dump_out = Command::new("pg_dump")
        .args([
            "--host",
            &pg.dir.join("socket").to_string_lossy(),
            "--port",
            &pg.port.to_string(),
            "--username",
            "pv_admin",
            "--format=custom",
            "--file",
            &dump_path.to_string_lossy(),
            "pocketvegas",
        ])
        .output()
        .expect("spawn pg_dump");
    let dump_ms = t_dump.elapsed().as_millis();
    assert!(
        dump_out.status.success(),
        "pg_dump -Fc failed: {}",
        String::from_utf8_lossy(&dump_out.stderr)
    );
    let dump_bytes = fs::metadata(&dump_path).unwrap().len();
    assert!(dump_bytes > 0);

    let list_out = Command::new("pg_restore")
        .args(["--list", &dump_path.to_string_lossy()])
        .output()
        .expect("spawn pg_restore --list");
    assert!(list_out.status.success());
    let toc_entries = String::from_utf8_lossy(&list_out.stdout)
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with(';'))
        .count();
    assert!(
        toc_entries > 50,
        "expected full schema TOC, got {toc_entries}"
    );

    // 3. Apply post-backup mutations on primary:
    //    - Alice password reset + handle rename (retiring alice_one)
    //    - Bob suspended
    //    - Carol deleted (cascading carol_practice and req_hist_delete)
    //    - Model allowance updated to live ceiling/reservation (48 / 19)
    admin
        .execute(
            "UPDATE pv.owners SET password_hash='s1:alice_new:99', handle='alice_renamed' WHERE id=$1",
            &[&alice_id],
        )
        .await
        .unwrap();
    admin
        .execute(
            "INSERT INTO pv.reserved_handles(handle) VALUES('alice_one') ON CONFLICT DO NOTHING",
            &[],
        )
        .await
        .unwrap();
    let susp = pg.run_admin(&["moderate-owner", "suspend", &bob_id.to_string()]);
    assert!(susp.status.success());
    admin
        .execute("SELECT pv.erase_owner_records($1)", &[&carol_id])
        .await
        .unwrap();
    let practice_left: i64 = admin
        .query_one(
            "SELECT count(*) FROM pv.owners WHERE id=$1",
            &[&carol_practice_id],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(practice_left, 0, "practice partner must cascade on erasure");
    admin
        .execute(
            "UPDATE pv.model_allowance SET daily_turn_limit=48, reserved=19 WHERE singleton",
            &[],
        )
        .await
        .unwrap();

    // 4. Create isolated restore database and restore using real `pg_restore`.
    let clone_name = format!("pv_restore_{}", Uuid::new_v4().simple());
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

    let t_restore = Instant::now();
    let restore_out = Command::new("pg_restore")
        .args([
            "--exit-on-error",
            "--host",
            &pg.dir.join("socket").to_string_lossy(),
            "--port",
            &pg.port.to_string(),
            "--username",
            "pv_admin",
            "--dbname",
            &clone_name,
            &dump_path.to_string_lossy(),
        ])
        .output()
        .expect("spawn pg_restore");
    let restore_ms = t_restore.elapsed().as_millis();
    assert!(
        restore_out.status.success(),
        "pg_restore failed: {}",
        String::from_utf8_lossy(&restore_out.stderr)
    );

    // 5. Runtime connections MUST be blocked BEFORE quarantine.
    for role in [DbRole::Api, DbRole::Decision, DbRole::Room] {
        let pool = pg.settings(role, &clone_name).build_pool().unwrap();
        assert!(
            pool.get().await.is_err(),
            "runtime role {role:?} must be blocked before quarantine"
        );
    }

    // Stale checkpoint MUST be rejected and keep runtime connections blocked.
    let bad_open = pg.run_admin(&["recover-accounts", "open", &clone_name, &stale_cp]);
    assert!(!bad_open.status.success());
    assert!(
        String::from_utf8_lossy(&bad_open.stderr)
            .contains("Checkpoint differs from the current primary")
    );
    assert!(
        pg.settings(DbRole::Api, &clone_name)
            .build_pool()
            .unwrap()
            .get()
            .await
            .is_err(),
        "runtime role must stay blocked after rejected checkpoint"
    );

    // 6. Fresh checkpoint reconciles, quarantines, and opens the clone.
    let fresh_cp =
        String::from_utf8_lossy(&pg.run_admin(&["recover-accounts", "checkpoint"]).stdout)
            .trim()
            .to_string();
    assert_eq!(fresh_cp.len(), 64);
    assert_ne!(fresh_cp, stale_cp);

    let t_recover = Instant::now();
    let open_out = pg.run_admin(&["recover-accounts", "open", &clone_name, &fresh_cp]);
    let recover_ms = t_recover.elapsed().as_millis();
    assert!(
        open_out.status.success(),
        "recover-accounts open failed: {}",
        String::from_utf8_lossy(&open_out.stderr)
    );

    // 7. Verify runtime roles work and EVERY schema-038 quarantine + reconciliation postcondition holds.
    for role in [DbRole::Api, DbRole::Decision, DbRole::Room] {
        let pool = pg.settings(role, &clone_name).build_pool().unwrap();
        verify_role(&pool, role).await.expect("role check ok");
    }

    let clone_admin_pool = pg
        .settings(DbRole::Admin, &clone_name)
        .build_pool()
        .unwrap();
    let clone_admin = clone_admin_pool.get().await.unwrap();

    for (label, sql) in [
        ("sessions", "SELECT count(*) FROM pv.sessions"),
        ("hosted_grants", "SELECT count(*) FROM pv.hosted_grants"),
        ("oauth_clients", "SELECT count(*) FROM pv.oauth_clients"),
        (
            "google_auth_flows",
            "SELECT count(*) FROM pv.google_auth_flows",
        ),
        (
            "signup_email_links",
            "SELECT count(*) FROM pv.signup_email_links",
        ),
        (
            "account_action_links",
            "SELECT count(*) FROM pv.account_action_links",
        ),
        (
            "active_invites",
            "SELECT count(*) FROM pv.signup_invitations WHERE revoked_at IS NULL",
        ),
        (
            "live_agents",
            "SELECT count(*) FROM pv.agents WHERE revoked_at IS NULL OR token_hash IS NOT NULL OR pairing_hash IS NOT NULL OR pairing_until IS NOT NULL",
        ),
        ("meeting_keys", "SELECT count(*) FROM pv.meeting_keys"),
        (
            "active_conv_seats",
            "SELECT count(*) FROM pv.conversation_seats WHERE revoked_at IS NULL",
        ),
        ("delegate_seats", "SELECT count(*) FROM pv.delegate_seats"),
        (
            "live_owners_authority",
            "SELECT count(*) FROM pv.owners WHERE consent_allowed OR incoming_agent IS NOT NULL OR default_invite OR cardinality(default_profile_fields)>0",
        ),
        (
            "live_grants_authority",
            "SELECT count(*) FROM pv.grants WHERE invite OR cardinality(profile_fields)>0 OR profile_inherits_default OR daily_limit>1",
        ),
        (
            "pending_friendships",
            "SELECT count(*) FROM pv.friendships WHERE state='pending'",
        ),
        (
            "meeting_envelopes",
            "SELECT count(*) FROM pv.meeting_routes WHERE envelope IS NOT NULL",
        ),
        (
            "shortlist_envelopes",
            "SELECT count(*) FROM pv.shared_shortlists WHERE envelope IS NOT NULL",
        ),
        ("answers", "SELECT count(*) FROM pv.answers"),
        ("decision_jobs", "SELECT count(*) FROM pv.decision_jobs"),
        ("room_jobs", "SELECT count(*) FROM pv.room_jobs"),
        (
            "open_commands",
            "SELECT count(*) FROM pv.commands WHERE finished_at IS NULL",
        ),
        (
            "live_meeting_routes",
            "SELECT count(*) FROM pv.live_meeting_routes",
        ),
        (
            "conversation_destinations",
            "SELECT count(*) FROM pv.conversation_destinations",
        ),
    ] {
        let n: i64 = clone_admin.query_one(sql, &[]).await.unwrap().get(0);
        assert_eq!(n, 0, "expected zero rows for {label}, got {n}");
    }

    // Verify shortlist row digest is retained (preventing replay/resurrection) while envelope is NULL.
    let shortlist_rows: i64 = clone_admin
        .query_one(
            "SELECT count(*) FROM pv.shared_shortlists WHERE request_id=$1 AND envelope IS NULL AND octet_length(envelope_digest)=32",
            &[&req_shortlist],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(shortlist_rows, 1);

    // Verify all in-flight requests were withdrawn and pending friendship declined.
    for req_id in [req_shortlist, req_remote_local, req_meeting] {
        let st: String = clone_admin
            .query_one("SELECT status FROM pv.requests WHERE id=$1", &[&req_id])
            .await
            .unwrap()
            .get(0);
        assert_eq!(st, "withdrawn", "request {req_id} must be withdrawn");
    }
    let f_state: String = clone_admin
        .query_one(
            "SELECT state FROM pv.friendships WHERE id=$1",
            &[&f_bob_dave],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(f_state, "declined");

    // Verify owners' default_profile_revision bumped on quarantine.
    let alice_def_rev: i32 = clone_admin
        .query_one(
            "SELECT default_profile_revision FROM pv.owners WHERE id=$1",
            &[&alice_id],
        )
        .await
        .unwrap()
        .get(0);
    assert!(alice_def_rev >= 2);

    // Verify model_allowance preserved primary's live ceiling and reservations (48 / 19).
    let allow = clone_admin
        .query_one(
            "SELECT daily_turn_limit, reserved FROM pv.model_allowance WHERE singleton",
            &[],
        )
        .await
        .unwrap();
    let limit: i32 = allow.get("daily_turn_limit");
    let reserved: i32 = allow.get("reserved");
    assert_eq!((limit, reserved), (48, 19));

    // Verify reconciled password reset, handle rename, reserved handle, suspension, and deletions.
    let alice_row = clone_admin
        .query_one(
            "SELECT password_hash, handle FROM pv.owners WHERE id=$1",
            &[&alice_id],
        )
        .await
        .unwrap();
    assert_eq!(
        alice_row
            .get::<_, Option<String>>("password_hash")
            .as_deref(),
        Some("s1:alice_new:99")
    );
    assert_eq!(alice_row.get::<_, String>("handle"), "alice_renamed");
    let reserved_old: i64 = clone_admin
        .query_one(
            "SELECT count(*) FROM pv.reserved_handles WHERE handle='alice_one'",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(reserved_old, 1);

    let bob_susp: bool = clone_admin
        .query_one(
            "SELECT suspended_at IS NOT NULL FROM pv.owners WHERE id=$1",
            &[&bob_id],
        )
        .await
        .unwrap()
        .get(0);
    assert!(bob_susp);

    let deleted_present: i64 = clone_admin
        .query_one(
            "SELECT count(*) FROM pv.owners WHERE id IN ($1,$2)",
            &[&carol_id, &carol_practice_id],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(deleted_present, 0);

    // Verify surviving historical 5-field receipt is intact & readable via pv_api least-privilege function,
    // and deleted owner's receipt is absent from both pv.receipts and pv_api.
    let clone_api = pg.settings(DbRole::Api, &clone_name).build_pool().unwrap();
    let api_conn = clone_api.get().await.unwrap();
    let kept = api_conn
        .query_one(
            "SELECT id, friend, proposal, option, outcome FROM pv.released_receipt($1, NULL, $2, NULL)",
            &[&alice_id, &req_hist_keep],
        )
        .await
        .unwrap();
    assert_eq!(kept.get::<_, Uuid>("id"), req_hist_keep);
    assert_eq!(kept.get::<_, String>("friend"), "Dave Four");
    assert_eq!(kept.get::<_, Uuid>("proposal"), keep_proposal);
    assert_eq!(kept.get::<_, Option<i32>>("option"), Some(2));
    assert_eq!(kept.get::<_, String>("outcome"), "agreed");
    let gone_api = api_conn
        .query_opt(
            "SELECT id FROM pv.released_receipt($1, NULL, $2, NULL)",
            &[&alice_id, &req_hist_delete],
        )
        .await
        .unwrap();
    assert!(gone_api.is_none());
    let gone_admin: i64 = clone_admin
        .query_one(
            "SELECT count(*) FROM pv.receipts WHERE id=$1",
            &[&req_hist_delete],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(gone_admin, 0);

    eprintln!(
        "SCHEMA_038_DRILL dump_ms={dump_ms} dump_bytes={dump_bytes} toc_entries={toc_entries} restore_ms={restore_ms} recover_ms={recover_ms}"
    );
}

#[tokio::test]
async fn admin_status_readonly_fresh_populated_and_zero_pii() {
    let pg = TempPg::start_on(55489);

    let m = pg.run_admin(&["migrate"]);
    assert!(
        m.status.success(),
        "migrate failed: {}",
        String::from_utf8_lossy(&m.stderr)
    );

    // 1. Unknown flag cleanly returns exit != 0
    let bad = pg.run_admin(&["status", "--bogus"]);
    assert!(!bad.status.success());
    assert!(String::from_utf8_lossy(&bad.stderr).contains("Unknown status argument: --bogus"));

    // 2. Freshly migrated schema-038 DB
    let fresh_json_out = pg.run_admin(&["status", "--json"]);
    assert!(
        fresh_json_out.status.success(),
        "status --json failed: {}",
        String::from_utf8_lossy(&fresh_json_out.stderr)
    );
    let fresh: serde_json::Value = serde_json::from_slice(&fresh_json_out.stdout).unwrap();
    let expected_migrations = fs::read_dir(pg.root.join("db/migrations"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().ends_with(".sql"))
        .count() as i64;
    assert_eq!(fresh["schema"]["migrationCount"], expected_migrations);
    assert_eq!(
        fresh["schema"]["latestMigration"],
        "038_auth_destinations.sql"
    );
    assert_eq!(fresh["runtimeRoles"]["apiCanLogin"], true);
    assert_eq!(fresh["runtimeRoles"]["decisionCanLogin"], true);
    assert_eq!(fresh["runtimeRoles"]["roomCanLogin"], true);
    assert_eq!(fresh["owners"]["total"], 0);
    assert_eq!(fresh["owners"]["suspended"], 0);
    assert_eq!(fresh["agents"]["total"], 0);
    assert_eq!(fresh["agents"]["linked"], 0);
    assert_eq!(fresh["agents"]["verified"], 0);
    assert_eq!(fresh["agents"]["revoked"], 0);
    assert_eq!(fresh["friendships"]["accepted"], 0);
    assert_eq!(fresh["friendships"]["pending"], 0);
    assert_eq!(fresh["decisions"]["openRequests"], 0);
    assert_eq!(fresh["decisions"]["releasedReceipts"], 0);
    assert_eq!(fresh["oauthClients"]["active"], 0);
    assert_eq!(fresh["modelAllowance"]["dailyTurns"], 256);
    assert_eq!(fresh["modelAllowance"]["reservedTurns"], 0);
    assert_eq!(fresh["modelAllowance"]["remainingTurns"], 256);
    assert_eq!(fresh["modelAllowance"]["day"].as_str().unwrap().len(), 10);

    let fresh_text_out = pg.run_admin(&["status"]);
    assert!(fresh_text_out.status.success());
    let fresh_text = String::from_utf8_lossy(&fresh_text_out.stdout);
    assert!(fresh_text.contains("038_auth_destinations.sql"));
    assert!(fresh_text.contains("pv_api=enabled"));
    assert!(!fresh_text.contains('—'));

    // 3. Populate synthetic data with PII/secret markers and verify exact counts + zero PII leakage
    let admin_pool = pg
        .settings(DbRole::Admin, "pocketvegas")
        .build_pool()
        .unwrap();
    let admin = admin_pool.get().await.unwrap();

    let alice_id: Uuid = admin
        .query_one(
            "INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle) \
             VALUES('Status Alice','status-alice@example.invalid','s1:aa:00','openai-decisions-3',true,'status_alice') RETURNING id",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    let bob_id: Uuid = admin
        .query_one(
            "INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle,suspended_at) \
             VALUES('Status Bob','status-bob@example.invalid','s1:bb:00','openai-decisions-3',true,'status_bob',now()) RETURNING id",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    let carol_id: Uuid = admin
        .query_one(
            "INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle) \
             VALUES('Status Carol','status-carol@example.invalid','s1:cc:00','openai-decisions-3',true,'status_carol') RETURNING id",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    // Synthetic practice partner must not inflate real owner count
    admin
        .execute(
            "INSERT INTO pv.owners(display_name,email,password_hash,google_subject,consent_version,consent_allowed,handle,practice_for) \
             VALUES('Practice Peer','practice-status@example.invalid',NULL,NULL,'openai-decisions-3',true,'pv_practice_status_01',$1)",
            &[&alice_id],
        )
        .await
        .unwrap();

    let ag_verified: Uuid = admin
        .query_one(
            "INSERT INTO pv.agents(owner_id,name,host,scopes,token_hash,linked_at) \
             VALUES($1,'Alice Codex SecretName','codex',ARRAY['friends','requests','receipts'],'tok_secret_hash_status_1',now()) RETURNING id",
            &[&alice_id],
        )
        .await
        .unwrap()
        .get(0);
    admin
        .execute(
            "INSERT INTO pv.agent_checks(agent) VALUES($1)",
            &[&ag_verified],
        )
        .await
        .unwrap();
    let ag_unverified: Uuid = admin
        .query_one(
            "INSERT INTO pv.agents(owner_id,name,host,scopes,linked_at) \
             VALUES($1,'Carol Remote SecretName','remote-mcp',ARRAY['friends','requests','receipts'],now()) RETURNING id",
            &[&carol_id],
        )
        .await
        .unwrap()
        .get(0);
    admin
        .execute(
            "INSERT INTO pv.agents(owner_id,name,host,scopes,linked_at,revoked_at) \
             VALUES($1,'Revoked Cursor SecretName','cursor',ARRAY['requests','receipts'],now(),now())",
            &[&bob_id],
        )
        .await
        .unwrap();

    let f_acc: Uuid = admin
        .query_one(
            "INSERT INTO pv.friendships(sender,recipient,state) VALUES($1,$2,'accepted') RETURNING id",
            &[&alice_id, &carol_id],
        )
        .await
        .unwrap()
        .get(0);
    admin
        .execute(
            "INSERT INTO pv.friendships(sender,recipient,state) VALUES($1,$2,'pending')",
            &[&alice_id, &bob_id],
        )
        .await
        .unwrap();

    // 1 open pending request + 1 released receipt
    admin
        .execute(
            "INSERT INTO pv.requests(friend,sender,recipient,agent_a,agent_b,proposal,option_count,status,consent_a,key,expires_at) \
             VALUES($1,$2,$3,$4,$5,$6,3,'pending',1,$7,now()+interval '10 minutes')",
            &[
                &f_acc,
                &alice_id,
                &carol_id,
                &ag_verified,
                &ag_unverified,
                &Uuid::new_v4(),
                &Uuid::new_v4(),
            ],
        )
        .await
        .unwrap();
    let req_done: Uuid = admin
        .query_one(
            "INSERT INTO pv.requests(friend,sender,recipient,agent_a,agent_b,proposal,option_count,status,consent_a,consent_b,key,expires_at,cutoff,release_at) \
             VALUES($1,$2,$3,$4,$5,$6,3,'approved',1,1,$7,now()-interval '3 minutes',now()-interval '2 minutes',now()-interval '1 minute') RETURNING id",
            &[
                &f_acc,
                &alice_id,
                &carol_id,
                &ag_verified,
                &ag_unverified,
                &Uuid::new_v4(),
                &Uuid::new_v4(),
            ],
        )
        .await
        .unwrap()
        .get(0);
    admin
        .execute(
            "INSERT INTO pv.receipts(id,outcome,option) VALUES($1,'agreed',2)",
            &[&req_done],
        )
        .await
        .unwrap();

    admin
        .execute(
            "INSERT INTO pv.oauth_clients(client_id,client_name,redirect_uris) \
             VALUES('dcr_status_038','dcr_secret_client_name',ARRAY['https://client.example/cb'])",
            &[],
        )
        .await
        .unwrap();
    admin
        .execute(
            "UPDATE pv.model_allowance \
             SET daily_turn_limit=100, usage_day=(clock_timestamp() AT TIME ZONE 'UTC')::date, reserved=17 \
             WHERE singleton",
            &[],
        )
        .await
        .unwrap();

    let pop_json_out = pg.run_admin(&["status", "--json"]);
    assert!(pop_json_out.status.success());
    let pop_json_str = String::from_utf8_lossy(&pop_json_out.stdout);
    let pop: serde_json::Value = serde_json::from_str(&pop_json_str).unwrap();
    assert_eq!(pop["owners"]["total"], 3);
    assert_eq!(pop["owners"]["suspended"], 1);
    assert_eq!(pop["agents"]["total"], 3);
    assert_eq!(pop["agents"]["linked"], 2);
    assert_eq!(pop["agents"]["verified"], 1);
    assert_eq!(pop["agents"]["revoked"], 1);
    assert_eq!(pop["friendships"]["accepted"], 1);
    assert_eq!(pop["friendships"]["pending"], 1);
    assert_eq!(pop["decisions"]["openRequests"], 1);
    assert_eq!(pop["decisions"]["releasedReceipts"], 1);
    assert_eq!(pop["oauthClients"]["active"], 1);
    assert_eq!(pop["modelAllowance"]["dailyTurns"], 100);
    assert_eq!(pop["modelAllowance"]["reservedTurns"], 17);
    assert_eq!(pop["modelAllowance"]["remainingTurns"], 83);

    let pop_text_out = pg.run_admin(&["status"]);
    assert!(pop_text_out.status.success());
    let pop_text = String::from_utf8_lossy(&pop_text_out.stdout);
    assert!(!pop_text.contains('—'));
    assert!(pop_text.contains("Owners: 3 total, 1 suspended"));
    assert!(pop_text.contains("Agents: 3 total, 2 linked, 1 verified, 1 revoked"));
    assert!(pop_text.contains("Friendships: 1 accepted, 1 pending"));
    assert!(pop_text.contains("Decisions: 1 open requests, 1 released receipts"));
    assert!(pop_text.contains("OAuth clients: 1 active"));
    assert!(pop_text.contains("17 reserved / 100 daily turns (83 remaining)"));

    for forbidden in [
        "status-alice@example.invalid",
        "status-bob@example.invalid",
        "status-carol@example.invalid",
        "status_alice",
        "status_bob",
        "status_carol",
        "tok_secret_hash_status_1",
        "Alice Codex SecretName",
        "Carol Remote SecretName",
        "dcr_secret_client_name",
    ] {
        assert!(
            !pop_json_str.contains(forbidden),
            "JSON output leaked sensitive string: {forbidden}"
        );
        assert!(
            !pop_text.contains(forbidden),
            "Text output leaked sensitive string: {forbidden}"
        );
    }
}
