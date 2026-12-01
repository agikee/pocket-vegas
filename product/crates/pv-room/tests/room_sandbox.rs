use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pv_core::crypto::{digest_hex, random_token, seal_opening, seal_profile};
use pv_core::model_provider::OPENAI_PROVIDER;
use pv_core::room_policy::ModelTurnMessage;
use pv_db::{DbRole, DbSettings, product_root};
use pv_room::gateway::{GatewayFuture, ModelGateway};
use pv_room::supervisor::{RunRoomOptions, resolve_guest_bin, run_next_room};
use pv_room::worker::decide_due;
use serde_json::Value;
use tokio::sync::watch;
use tokio::time::Instant;
use uuid::Uuid;
use zeroize::Zeroizing;

struct TempCluster {
    dir: PathBuf,
    port: u16,
    root: PathBuf,
}

impl TempCluster {
    async fn start(port: u16) -> Self {
        let root = product_root();
        let short = &Uuid::new_v4().simple().to_string()[..8];
        let dir = PathBuf::from(format!("/tmp/pv-rm-{short}"));
        fs::create_dir_all(&dir).unwrap();
        let up = Command::new("python3")
            .args(["bin/local-db.py", "up"])
            .current_dir(&root)
            .env("PV_STATE_DIR", &dir)
            .env("PV_DB_PORT", port.to_string())
            .output()
            .unwrap();
        assert!(
            up.status.success(),
            "local-db up failed: {}",
            String::from_utf8_lossy(&up.stderr)
        );
        let c = Self { dir, port, root };
        // Apply migrations via pv-db / pv-admin binary or SQL directly:
        let admin_settings = c.settings(DbRole::Admin);
        let migrations = c.root.join("db/migrations");
        let conn = pv_db::connect_live(&admin_settings.with_no_timeouts())
            .await
            .unwrap();
        conn.client
            .batch_execute(
                "CREATE SCHEMA IF NOT EXISTS pv; \
                 CREATE TABLE IF NOT EXISTS pv.migrations(name text PRIMARY KEY, hash text NOT NULL, applied_at timestamptz DEFAULT now());",
            )
            .await
            .unwrap();
        let mut files: Vec<String> = fs::read_dir(&migrations)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| n.ends_with(".sql"))
            .collect();
        files.sort();
        for name in files {
            let sql = fs::read_to_string(migrations.join(&name)).unwrap();
            let hash = digest_hex(&sql);
            conn.client.batch_execute(&sql).await.unwrap();
            conn.client
                .execute(
                    "INSERT INTO pv.migrations(name,hash) VALUES($1,$2)",
                    &[&name, &hash],
                )
                .await
                .unwrap();
        }
        c
    }

    fn settings(&self, role: DbRole) -> DbSettings {
        DbSettings::for_socket(self.dir.join("socket"), self.port, role, "pocketvegas")
    }

    fn pg_dump_data(&self) -> String {
        let out = Command::new("pg_dump")
            .args([
                "--data-only",
                "--host",
                &self.dir.join("socket").to_string_lossy(),
                "--port",
                &self.port.to_string(),
                "--username",
                "pv_admin",
                "pocketvegas",
            ])
            .output()
            .unwrap();
        assert!(out.status.success());
        String::from_utf8_lossy(&out.stdout).into_owned()
    }
}

impl Drop for TempCluster {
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

struct ScriptedGateway {
    external: bool,
    recorded: Mutex<Vec<Value>>,
    replies: Vec<String>,
}

impl ModelGateway for ScriptedGateway {
    fn is_external_model(&self) -> bool {
        self.external
    }

    fn dispatch<'a>(&'a self, input: &'a [ModelTurnMessage; 2]) -> GatewayFuture<'a> {
        Box::pin(async move {
            let parsed: Value = serde_json::from_str(&input[1].content).unwrap();
            let mut rec = self.recorded.lock().unwrap();
            let idx = rec.len();
            rec.push(parsed);
            Ok(Zeroizing::new(self.replies[idx].clone()))
        })
    }
}

#[test]
fn guest_sandbox_selftest_enforces_isolation() {
    let guest_bin = resolve_guest_bin(None).expect("build pv-room-guest first");
    let out = if cfg!(target_os = "macos") {
        Command::new("/usr/bin/sandbox-exec")
            .args([
                "-p",
                "(version 1)(allow default)(deny network*)(deny file-write*)",
            ])
            .arg(&guest_bin)
            .arg("--selftest")
            .env_clear()
            .output()
            .unwrap()
    } else {
        Command::new(&guest_bin)
            .arg("--selftest")
            .env_clear()
            .output()
            .unwrap()
    };
    assert!(
        out.status.success(),
        "selftest failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(String::from_utf8_lossy(&out.stdout).contains("Guest sandbox self-test passed."));

    #[cfg(target_os = "linux")]
    {
        use std::os::unix::process::ExitStatusExt;
        let kill_out = Command::new(&guest_bin)
            .arg("--selftest-seccomp-kill")
            .env_clear()
            .output()
            .unwrap();
        assert_eq!(
            kill_out.status.signal(),
            Some(31),
            "expected SIGSYS (31) from strict seccomp allowlist, got {:?}",
            kill_out.status
        );
    }
}

#[tokio::test]
async fn room_containment_opening_profiles_and_budget() {
    let pg = TempCluster::start(55482).await;
    let admin = pg.settings(DbRole::Admin).build_pool().unwrap();
    let api = pg.settings(DbRole::Api).build_pool().unwrap();
    let decision = pg.settings(DbRole::Decision).build_pool().unwrap();
    let room_settings = pg.settings(DbRole::Room);

    let db = admin.get().await.unwrap();
    let owner_a: Uuid = db
        .query_one(
            "INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle) \
             VALUES('John','john@example.invalid','s1:00:00',$1,true,'john_room') RETURNING id",
            &[&OPENAI_PROVIDER.consent_version],
        )
        .await
        .unwrap()
        .get(0);
    let owner_b: Uuid = db
        .query_one(
            "INSERT INTO pv.owners(display_name,email,password_hash,consent_version,consent_allowed,handle) \
             VALUES('Jane','jane@example.invalid','s1:00:00',$1,true,'jane_room') RETURNING id",
            &[&OPENAI_PROVIDER.consent_version],
        )
        .await
        .unwrap()
        .get(0);
    let agent_a: Uuid = db
        .query_one(
            "INSERT INTO pv.agents(owner_id,name,scopes,host,linked_at,token_hash) \
             VALUES($1,'John Codex',ARRAY['requests','receipts'],'codex',now(),$2) RETURNING id",
            &[&owner_a, &digest_hex(&random_token())],
        )
        .await
        .unwrap()
        .get(0);
    let agent_b: Uuid = db
        .query_one(
            "INSERT INTO pv.agents(owner_id,name,scopes,host,linked_at,token_hash) \
             VALUES($1,'Jane Claude',ARRAY['requests','receipts'],'claude-code',now(),$2) RETURNING id",
            &[&owner_b, &digest_hex(&random_token())],
        )
        .await
        .unwrap()
        .get(0);
    db.execute(
        "UPDATE pv.owners SET incoming_agent=$2, incoming_rev=incoming_rev+1 WHERE id=$1",
        &[&owner_b, &agent_b],
    )
    .await
    .unwrap();

    let friend_id: Uuid = db
        .query_one(
            "INSERT INTO pv.friendships(sender,recipient,state) VALUES($1,$2,'accepted') RETURNING id",
            &[&owner_a, &owner_b],
        )
        .await
        .unwrap()
        .get(0);
    db.execute(
        "INSERT INTO pv.grants(friendship,owner_id,invite,profile_fields) VALUES \
         ($1,$2,false,ARRAY['cuisine']), \
         ($1,$3,true,ARRAY['budget','room_opening'])",
        &[&friend_id, &owner_a, &owner_b],
    )
    .await
    .unwrap();

    // Create approved conversation-scoped room with short deadline
    let req_id: Uuid = db
        .query_one(
            "INSERT INTO pv.requests(key,friend,proposal,option_count,sender,recipient,agent_a,agent_b,status,consent_a,consent_b,expires_at,cutoff,release_at,conversation_scoped) \
             VALUES(gen_random_uuid(),$1,gen_random_uuid(),3,$2,$3,$4,$5,'approved',1,1,clock_timestamp()+interval '60s',clock_timestamp()+interval '4s',clock_timestamp()+interval '4.2s',true) RETURNING id",
            &[&friend_id, &owner_a, &owner_b, &agent_a, &agent_b],
        )
        .await
        .unwrap()
        .get(0);
    db.execute(
        "INSERT INTO pv.conversation_rooms(request_id,kind,notice,consent_b,incoming_rev,grant_rev,sender_rev,receiver_rev) \
         VALUES($1,'meeting',$2,1,2,1,1,1)",
        &[&req_id, &OPENAI_PROVIDER.consent_version],
    )
    .await
    .unwrap();
    db.execute(
        "INSERT INTO pv.answers(request_id,agent_id,options) VALUES($1,$2,ARRAY[1,2]),($1,$3,ARRAY[2,3])",
        &[&req_id, &agent_a, &agent_b],
    )
    .await
    .unwrap();
    db.execute(
        "INSERT INTO pv.room_jobs(request_id,expects_opening) VALUES($1,true)",
        &[&req_id],
    )
    .await
    .unwrap();

    let marker = format!("HOSPITAL_PRIVATE_{}", Uuid::new_v4().simple());
    let cuisine_secret = format!("SUSHI_SECRET_{}", Uuid::new_v4().simple());
    let budget_secret = format!("BUDGET_SECRET_{}", Uuid::new_v4().simple());

    // Simulate connectors polling for room public keys and sending encrypted opening + profiles
    let api_clone = api.clone();
    let m_clone = marker.clone();
    let c_clone = cuisine_secret.clone();
    let b_clone = budget_secret.clone();
    let feeder = tokio::spawn(async move {
        let client = api_clone.get().await.unwrap();
        let hex_id = req_id.simple().to_string();
        let mut sent_opening = false;
        let mut sent_sender = false;
        let mut sent_receiver = false;
        for _ in 0..100 {
            if !sent_opening
                && let Some(row) = client
                    .query_opt(
                        "SELECT opening_key FROM pv.room_jobs WHERE request_id=$1 AND opening_key IS NOT NULL AND NOT opening_sent",
                        &[&req_id],
                    )
                    .await
                    .unwrap()
            {
                let pubkey: String = row.get("opening_key");
                let env = seal_opening(&m_clone, &pubkey, &req_id.to_string()).unwrap();
                client
                    .execute(
                        "UPDATE pv.room_jobs SET opening_sent=true WHERE request_id=$1",
                        &[&req_id],
                    )
                    .await
                    .unwrap();
                client
                    .execute(
                        "SELECT pg_notify($1,$2)",
                        &[&format!("pv_dinner_{hex_id}"), &env],
                    )
                    .await
                    .unwrap();
                sent_opening = true;
            }
            if !sent_sender || !sent_receiver {
                let rows = client
                    .query(
                        "SELECT side, public_key FROM pv.delegate_seats WHERE request_id=$1 AND public_key IS NOT NULL AND NOT sent",
                        &[&req_id],
                    )
                    .await
                    .unwrap();
                for row in rows {
                    let side: String = row.get("side");
                    let pubkey: String = row.get("public_key");
                    let mut map = BTreeMap::new();
                    if side == "sender" && !sent_sender {
                        map.insert("cuisine".to_string(), c_clone.clone());
                        map.insert(
                            "unlisted_secret".to_string(),
                            "MUST_NEVER_APPEAR".to_string(),
                        );
                        sent_sender = true;
                    } else if side == "receiver" && !sent_receiver {
                        map.insert("budget".to_string(), b_clone.clone());
                        sent_receiver = true;
                    } else {
                        continue;
                    }
                    let env = seal_profile(&map, &pubkey, &req_id.to_string(), &side).unwrap();
                    let payload = serde_json::to_string(&(&side, &env)).unwrap();
                    client
                        .execute(
                            "UPDATE pv.delegate_seats SET sent=true WHERE request_id=$1 AND side=$2",
                            &[&req_id, &side],
                        )
                        .await
                        .unwrap();
                    client
                        .execute(
                            "SELECT pg_notify($1,$2)",
                            &[&format!("pv_profile_{hex_id}"), &payload],
                        )
                        .await
                        .unwrap();
                }
            }
            if sent_opening && sent_sender && sent_receiver {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    });

    let gateway = Arc::new(ScriptedGateway {
        external: true,
        recorded: Mutex::new(vec![]),
        replies: vec![
            "Can we do option 1 or 2?".to_string(),
            format!("Sorry, {marker}, let's do option 2."),
            "Option 2 works great.".to_string(),
            "Agreed on option 2.".to_string(),
        ],
    });
    let (_tx, rx) = watch::channel(false);
    let opts = RunRoomOptions {
        provider: gateway.clone(),
        model_provider: OPENAI_PROVIDER,
        practice_only: false,
        guest_bin: None,
        shutdown: rx,
    };

    let metrics = run_next_room(&room_settings, &opts)
        .await
        .expect("run_next_room")
        .expect("room claimed");
    feeder.await.unwrap();

    println!(
        "RUST GUEST BENCH: startup_ms={:.2}ms rss={:.2}MiB turns={} reason={}",
        metrics.startup_ms,
        metrics.rss as f64 / (1024.0 * 1024.0),
        metrics.turns,
        metrics.reason
    );
    assert_eq!(metrics.reason, "completed");
    assert_eq!(metrics.turns, 4);

    {
        let turns = gateway.recorded.lock().unwrap();
        assert_eq!(turns.len(), 4);
        // Turn 0: sender sees cuisine, NO opening, NO unlisted secret, empty conversation
        assert_eq!(turns[0]["position"]["profile"]["cuisine"], cuisine_secret);
        assert!(
            turns[0]["position"]["profile"]
                .get("unlisted_secret")
                .is_none()
        );
        assert!(turns[0]["position"].get("opening").is_none());
        assert_eq!(turns[0]["conversation"].as_array().unwrap().len(), 0);
        // Turn 1: receiver sees budget + opening marker
        assert_eq!(turns[1]["position"]["profile"]["budget"], budget_secret);
        assert_eq!(turns[1]["position"]["opening"], marker);
        // Turn 2: sender hears receiver's reply in dialogue
        assert!(
            turns[2]["conversation"][1]["message"]
                .as_str()
                .unwrap()
                .contains(&marker)
        );
    }

    // Wait deterministically for cutoff + release, run decision worker
    let deadline = Instant::now() + Duration::from_secs(10);
    let decided = loop {
        let batch = decide_due(&decision, 16).await.unwrap();
        if !batch.is_empty() {
            break batch;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for room decision cutoff"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(decided, vec![req_id]);

    let release_deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let ready: bool = db
            .query_one(
                "SELECT release_at IS NULL OR release_at <= clock_timestamp() FROM pv.requests WHERE id=$1",
                &[&req_id],
            )
            .await
            .unwrap()
            .get(0);
        if ready {
            break;
        }
        assert!(
            Instant::now() < release_deadline,
            "timed out waiting for room release_at"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Check receipt & verify database dump has ZERO private markers!
    let receipt_row = api
        .get()
        .await
        .unwrap()
        .query_one(
            "SELECT * FROM pv.released_receipt($1, NULL, $2, NULL)",
            &[&owner_a, &req_id],
        )
        .await
        .unwrap();
    let option: Option<i32> = receipt_row.get("option");
    let outcome: String = receipt_row.get("outcome");
    assert_eq!(option, Some(2));
    assert_eq!(outcome, "agreed");

    let dump = pg.pg_dump_data();
    assert!(
        !dump.contains(&marker),
        "opening marker leaked into DB dump"
    );
    assert!(
        !dump.contains(&cuisine_secret),
        "cuisine leaked into DB dump"
    );
    assert!(!dump.contains(&budget_secret), "budget leaked into DB dump");
    assert!(!dump.contains("MUST_NEVER_APPEAR"));

    // Verify daily budget ceiling enforced: 4 turns reserved out of 256
    let reserved: i32 = db
        .query_one(
            "SELECT reserved FROM pv.model_allowance WHERE singleton",
            &[],
        )
        .await
        .unwrap()
        .get("reserved");
    assert_eq!(reserved, 4);
}

#[tokio::test]
async fn openai_and_anthropic_gateways_enforce_no_store_and_token_caps() {
    use pv_core::model_provider::{ANTHROPIC_PROVIDER, OPENAI_PROVIDER};
    use pv_core::room_policy::ModelTurnMessage;
    use pv_room::gateway::{HttpModelGateway, ModelGateway};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn run_mock_once(response_body: String) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let url = format!("http://127.0.0.1:{}/v1/test", addr.port());
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 16384];
            let mut total = 0usize;
            let mut expected_end = None;
            loop {
                let n = sock.read(&mut buf[total..]).await.unwrap();
                if n == 0 {
                    break;
                }
                total += n;
                if expected_end.is_none()
                    && let Some(pos) = buf[..total].windows(4).position(|w| w == b"\r\n\r\n")
                {
                    let hdr = String::from_utf8_lossy(&buf[..pos]);
                    let cl: usize = hdr
                        .lines()
                        .find_map(|l| {
                            let (k, v) = l.split_once(':')?;
                            if k.eq_ignore_ascii_case("content-length") {
                                v.trim().parse().ok()
                            } else {
                                None
                            }
                        })
                        .unwrap_or(0);
                    expected_end = Some(pos + 4 + cl);
                }
                if expected_end.is_some_and(|e| total >= e) {
                    break;
                }
            }
            let raw = String::from_utf8_lossy(&buf[..total]).into_owned();
            let http_resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                response_body.len(),
                response_body
            );
            sock.write_all(http_resp.as_bytes()).await.unwrap();
            raw
        });
        (url, handle)
    }

    let msgs = [
        ModelTurnMessage {
            role: "system".to_string(),
            content: "Be concise.".to_string(),
        },
        ModelTurnMessage {
            role: "user".to_string(),
            content: r#"{"position":{"optionCount":3,"accepted":[1,2]}}"#.to_string(),
        },
    ];

    // OpenAI Responses API check
    let openai_resp = serde_json::json!({
        "status": "completed",
        "output": [{
            "type": "message",
            "role": "assistant",
            "content": [{ "type": "output_text", "text": "Option 2 works." }]
        }]
    })
    .to_string();
    let (openai_url, openai_srv) = run_mock_once(openai_resp).await;
    let openai_gw = HttpModelGateway::new(OPENAI_PROVIDER, Some("sk-test-openai".to_string()))
        .unwrap()
        .with_endpoint(openai_url);
    let reply_o = openai_gw.dispatch(&msgs).await.unwrap();
    assert_eq!(reply_o.as_str(), "Option 2 works.");
    let raw_o = openai_srv.await.unwrap();
    let body_o: serde_json::Value =
        serde_json::from_str(raw_o.split("\r\n\r\n").nth(1).unwrap()).unwrap();
    assert_eq!(body_o["model"], "gpt-6.1-terra");
    assert_eq!(body_o["store"], false);
    assert_eq!(body_o["max_output_tokens"], 160);
    assert_eq!(body_o["reasoning"]["effort"], "none");

    // Anthropic Messages API check
    let anthropic_resp = serde_json::json!({
        "type": "message",
        "role": "assistant",
        "stop_reason": "end_turn",
        "content": [{ "type": "text", "text": "Option 2 sounds great." }]
    })
    .to_string();
    let (anth_url, anth_srv) = run_mock_once(anthropic_resp).await;
    let anth_gw = HttpModelGateway::new(ANTHROPIC_PROVIDER, Some("sk-ant-test".to_string()))
        .unwrap()
        .with_endpoint(anth_url);
    let reply_a = anth_gw.dispatch(&msgs).await.unwrap();
    assert_eq!(reply_a.as_str(), "Option 2 sounds great.");
    let raw_a = anth_srv.await.unwrap();
    let lower_hdr = raw_a.split("\r\n\r\n").next().unwrap().to_ascii_lowercase();
    assert!(lower_hdr.contains("x-api-key: sk-ant-test"));
    assert!(lower_hdr.contains("anthropic-version: 2023-06-01"));
    let body_a: serde_json::Value =
        serde_json::from_str(raw_a.split("\r\n\r\n").nth(1).unwrap()).unwrap();
    assert_eq!(body_a["model"], "claude-haiku-5-5");
    assert_eq!(body_a["max_tokens"], 160);
    assert_eq!(body_a["thinking"]["type"], "disabled");

    // Incomplete Anthropic turn must be rejected.
    let incomplete_resp = serde_json::json!({
        "type": "message",
        "role": "assistant",
        "stop_reason": "max_tokens",
        "content": [{ "type": "text", "text": "Truncated" }]
    })
    .to_string();
    let (inc_url, inc_srv) = run_mock_once(incomplete_resp).await;
    let inc_gw = HttpModelGateway::new(ANTHROPIC_PROVIDER, Some("sk-ant-test".to_string()))
        .unwrap()
        .with_endpoint(inc_url);
    assert!(inc_gw.dispatch(&msgs).await.is_err());
    let _ = inc_srv.await;
}
