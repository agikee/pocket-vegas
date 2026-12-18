use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{Method, StatusCode, Uri};
use axum::response::IntoResponse;
use chrono::{TimeZone, Utc};
use pv_api::dots::DotsClientRegistry;
use pv_api::server::router_tcp;
use pv_api::state::{AppMode, AppState};
use pv_connector::caldav::{CaldavConfig, caldav};
use pv_connector::chat_identity::attest_claude_call;
use pv_connector::client::{agent_api, link_device};
use pv_connector::mcp::serve_stream;
use pv_connector::meeting_slot::resolve_slot;
use pv_connector::meetings::{
    AnswerMeetingArgs, MeetingHost, ScheduleArgs, StatusArgs, parse_macos_calendar_output,
    parse_meeting_sentence,
};
use pv_connector::profile::configure_delegate;
use pv_connector::setup::build_mcpb;
use pv_core::model_provider::{Notice, OPENAI_PROVIDER};
use pv_core::types::ReleaseTiming;
use pv_db::{DbRole, DbSettings, product_root, verify_role};
use pv_room::gateway::HttpModelGateway;
use pv_room::supervisor::{RunRoomOptions, run_next_room};
use pv_room::worker::decide_due;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::{Semaphore, watch};
use tokio::time::Instant;
use uuid::Uuid;

async fn wait_for_decisions(decision_settings: &DbSettings, expected: usize) -> Vec<Uuid> {
    let pool = decision_settings.build_pool().unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut out = Vec::new();
    while out.len() < expected {
        let batch = decide_due(&pool, 16).await.unwrap();
        out.extend(batch);
        if out.len() >= expected {
            return out;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {expected} decision(s), got {}",
            out.len()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    out
}

async fn wait_until_released(admin_settings: &DbSettings, req_id: Uuid) {
    let pool = admin_settings.build_pool().unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let db = pool.get().await.unwrap();
        let ready: bool = db
            .query_one(
                "SELECT release_at IS NULL OR release_at <= clock_timestamp() FROM pv.requests WHERE id=$1",
                &[&req_id],
            )
            .await
            .unwrap()
            .get(0);
        if ready {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for request {req_id} release_at"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

struct TestEnv {
    dir: PathBuf,
    port: u16,
    root: PathBuf,
    origin: String,
    shutdown_tx: watch::Sender<bool>,
}

impl TestEnv {
    async fn start(pg_port: u16) -> Self {
        let root = product_root();
        let short = &Uuid::new_v4().simple().to_string()[..8];
        let dir = PathBuf::from(format!("/tmp/pv-conn-{short}"));
        fs::create_dir_all(&dir).unwrap();
        let up = Command::new("python3")
            .args(["bin/local-db.py", "up"])
            .current_dir(&root)
            .env("PV_STATE_DIR", &dir)
            .env("PV_DB_PORT", pg_port.to_string())
            .output()
            .unwrap();
        assert!(up.status.success(), "local-db up failed");

        let admin =
            DbSettings::for_socket(dir.join("socket"), pg_port, DbRole::Admin, "pocketvegas");
        pv_admin::migrate::run_migrate(&admin, &root.join("db/migrations"))
            .await
            .unwrap();

        let api_s = DbSettings::for_socket(dir.join("socket"), pg_port, DbRole::Api, "pocketvegas");
        let pool = api_s.build_pool().unwrap();
        verify_role(&pool, DbRole::Api).await.unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let site = AppState::validate_origin(&origin).unwrap();
        let origin_host = AppState::host_header_for_url(&site);

        let state = Arc::new(AppState {
            pool,
            origin: origin.clone(),
            origin_host,
            mode: AppMode::Full,
            invitation_required: false,
            model_provider: OPENAI_PROVIDER,
            notice: Notice::for_provider(OPENAI_PROVIDER),
            timing: ReleaseTiming {
                intake_seconds: 300.0,
                decision_seconds: 1.5,
                release_seconds: 1.7,
            },
            dots_plugin_url: None,
            dots_registry: Arc::new(DotsClientRegistry::default()),
            google: None,
            email: None,
            operator_token: None,
            hash_semaphore: Arc::new(Semaphore::new(2)),
            previous_readiness: AtomicBool::new(false),
            had_readiness_sample: AtomicBool::new(false),
            next_login_prune_ms: AtomicU64::new(0),
            product_root: root.clone(),
            connect_dir: dir.join("connect"),
            web_dir: dir.join("web"),
            events: pv_api::events::OwnerEventHub::new(),
        });

        let app = router_tcp(state);
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
            )
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.changed().await;
            })
            .await
            .unwrap();
        });

        Self {
            dir,
            port: pg_port,
            root,
            origin,
            shutdown_tx,
        }
    }

    fn settings(&self, role: DbRole) -> DbSettings {
        DbSettings::for_socket(self.dir.join("socket"), self.port, role, "pocketvegas")
    }
}

impl Drop for TestEnv {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        let _ = Command::new("python3")
            .args(["bin/local-db.py", "stop"])
            .current_dir(&self.root)
            .env("PV_STATE_DIR", &self.dir)
            .env("PV_DB_PORT", self.port.to_string())
            .output();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

struct OwnerHttp {
    origin: String,
    http: reqwest::Client,
    cookie: Option<String>,
}

impl OwnerHttp {
    fn new(origin: &str) -> Self {
        Self {
            origin: origin.to_string(),
            http: reqwest::Client::builder().build().unwrap(),
            cookie: None,
        }
    }

    async fn call(&mut self, method: &str, path: &str, body: Option<Value>) -> Value {
        let m = reqwest::Method::from_bytes(method.as_bytes()).unwrap();
        let mut req = self
            .http
            .request(m, format!("{}/api/v1{path}", self.origin));
        if method != "GET" {
            req = req.header("Origin", &self.origin);
        }
        if let Some(ref c) = self.cookie {
            req = req.header("Cookie", c);
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await.unwrap();
        let st = resp.status().as_u16();
        for hv in resp.headers().get_all("set-cookie") {
            if let Ok(s) = hv.to_str() {
                let first = s.split(';').next().unwrap_or("");
                if first.starts_with("pv_dev=") {
                    self.cookie = Some(first.to_string());
                }
            }
        }
        let val: Value = resp.json().await.unwrap();
        assert_eq!(st, 200, "{method} {path} failed ({st}): {val}");
        val
    }

    async fn signup(&mut self, name: &str, handle: &str) -> Value {
        let n = self.call("GET", "/notice", None).await;
        self.call(
            "POST",
            "/signup",
            Some(json!({
                "name": name,
                "email": format!("{}@example.invalid", Uuid::new_v4()),
                "password": "correct-horse-battery-staple",
                "handle": handle,
                "termsVersion": n["termsVersion"],
                "privacyVersion": n["privacyVersion"],
                "agreementAccepted": true,
                "consentVersion": n["version"],
                "consentAllowed": true,
            })),
        )
        .await
    }
}

struct McpTestClient {
    writer: tokio::io::WriteHalf<tokio::io::DuplexStream>,
    lines: tokio::io::Lines<BufReader<tokio::io::ReadHalf<tokio::io::DuplexStream>>>,
    next_id: u64,
}

impl McpTestClient {
    fn new(stream: tokio::io::DuplexStream) -> Self {
        let (r, w) = tokio::io::split(stream);
        Self {
            writer: w,
            lines: BufReader::new(r).lines(),
            next_id: 1,
        }
    }

    async fn send_raw(&mut self, msg: &Value) {
        let s = format!("{}\n", serde_json::to_string(msg).unwrap());
        self.writer.write_all(s.as_bytes()).await.unwrap();
        self.writer.flush().await.unwrap();
    }

    async fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        self.send_raw(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .await;
        let line = self.lines.next_line().await.unwrap().unwrap();
        let val: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(val["id"], json!(id));
        val
    }

    async fn call_tool_with_elicitation(
        &mut self,
        name: &str,
        arguments: Value,
        meta: Value,
        elicit_reply: Option<Value>,
    ) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        self.send_raw(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": {
                "name": name,
                "arguments": arguments,
                "_meta": meta,
            }
        }))
        .await;

        loop {
            let line = self.lines.next_line().await.unwrap().unwrap();
            let msg: Value = serde_json::from_str(&line).unwrap();
            if msg.get("method").and_then(Value::as_str) == Some("elicitation/create") {
                let server_req_id = msg["id"].clone();
                let reply = elicit_reply
                    .clone()
                    .expect("received unexpected elicitation/create");
                self.send_raw(&json!({
                    "jsonrpc": "2.0",
                    "id": server_req_id,
                    "result": reply,
                }))
                .await;
                continue;
            }
            assert_eq!(msg["id"], json!(id));
            return msg["result"].clone();
        }
    }
}

#[tokio::test]
async fn mcp_chat_isolation_permission_elicitation_and_practice_decision() {
    let env = TestEnv::start(55490).await;
    let mut owner_a = OwnerHttp::new(&env.origin);
    let mut owner_b = OwnerHttp::new(&env.origin);

    owner_a.signup("Aster", "aster_mcp").await;
    owner_b.signup("Robin", "robin_mcp").await;

    let f = owner_a
        .call("POST", "/friends", Some(json!({ "handle": "@robin_mcp" })))
        .await;
    let fid = f["id"].as_str().unwrap().to_string();
    owner_b
        .call(
            "PUT",
            &format!("/friends/{fid}"),
            Some(json!({ "decision": "accepted", "revision": 1, "invite": true })),
        )
        .await;

    // Pair incoming agent for Robin so Aster can send requests to Robin
    let agent_b = owner_b
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Robin Claude",
                "host": "claude-code",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let agent_b_file = env.dir.join("robin-agent.json");
    link_device(
        &env.origin,
        agent_b["pairingCode"].as_str().unwrap(),
        &agent_b_file,
        None,
        None,
    )
    .await
    .unwrap();
    owner_b
        .call(
            "PUT",
            "/me/incoming-agent",
            Some(json!({ "agentId": agent_b["id"] })),
        )
        .await;

    // Pair Codex agent for Aster with friends, access (profile), requests, receipts
    let agent = owner_a
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Aster Codex",
                "host": "codex",
                "scopes": ["friends", "access", "requests", "receipts"],
                "accessFriend": fid,
                "accessFields": ["invite", "profile"]
            })),
        )
        .await;
    let pair_code = agent["pairingCode"].as_str().unwrap();
    let agent_file = env.dir.join("aster-agent.json");
    link_device(&env.origin, pair_code, &agent_file, None, None)
        .await
        .unwrap();

    // Configure private delegate profile file (0600)
    let profile_path = env.dir.join("profile.json");
    fs::write(
        &profile_path,
        serde_json::to_string(&json!({
            "cuisine": "Japanese",
            "budget": "moderate",
            "availability": "free",
            "appointment_details": "Dentist at 2pm",
            "combined_notes": "likes sushi and has dentist at 2pm"
        }))
        .unwrap(),
    )
    .unwrap();
    fs::set_permissions(&profile_path, fs::Permissions::from_mode(0o600)).unwrap();
    configure_delegate(&agent_file, &profile_path, None).unwrap();

    // Start background room + decision workers for practice_decision!
    let room_settings = env.settings(DbRole::Room);
    let dec_pool = env.settings(DbRole::Decision).build_pool().unwrap();
    let guest_bin = env.root.join("target/debug/pv-room-guest");
    let (worker_stop_tx, worker_stop_rx) = watch::channel(false);
    let worker_handle = tokio::spawn(async move {
        let gw = Arc::new(HttpModelGateway::new(OPENAI_PROVIDER, None).unwrap());
        let opts = RunRoomOptions {
            provider: gw,
            model_provider: OPENAI_PROVIDER,
            practice_only: true,
            guest_bin: Some(guest_bin),
            shutdown: worker_stop_rx.clone(),
        };
        while !*worker_stop_rx.borrow() {
            let _ = run_next_room(&room_settings, &opts).await;
            let _ = decide_due(&dec_pool, 16).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    });

    // Wire up MCP server over duplex stream
    let (client_io, server_io) = tokio::io::duplex(64 * 1024);
    let (srv_r, srv_w) = tokio::io::split(server_io);
    let api = agent_api(&agent_file).unwrap();
    let file_clone = agent_file.clone();
    let server_task = tokio::spawn(async move {
        let _ = serve_stream(api, file_clone, false, None, None, srv_r, srv_w).await;
    });

    let mut mcp = McpTestClient::new(client_io);

    // 1. Initialize with elicitation form capability
    let init = mcp
        .request(
            "initialize",
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": { "elicitation": { "form": {} } },
                "clientInfo": { "name": "test-codex", "version": "1.0" }
            }),
        )
        .await;
    assert_eq!(init["result"]["serverInfo"]["name"], "pocketvegas");

    // All identity-bound tools are exposed only on a connector with a trusted chat.
    let listed = mcp.request("tools/list", json!({})).await;
    let tools = listed["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 26);
    let unbound = pv_connector::mcp::list_tools_value(false);
    for name in pv_connector::chat_identity::CONVERSATION_TOOLS {
        assert!(tools.iter().any(|tool| tool["name"] == *name));
        assert!(
            !unbound["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["name"] == *name)
        );
    }

    let chat1 = Uuid::new_v4().to_string();
    let chat2 = Uuid::new_v4().to_string();

    // 3. edit_friend_permission: one-off request asks for clarification without eliciting
    let res_scope = mcp
        .call_tool_with_elicitation(
            "edit_friend_permission",
            json!({
                "person": "@robin_mcp",
                "allow": ["cuisine"],
                "keepPrivate": [],
                "appliesTo": "one_decision"
            }),
            json!({ "threadId": chat1 }),
            None,
        )
        .await;
    let body_scope: Value =
        serde_json::from_str(res_scope["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(body_scope["status"], "clarify_scope");

    // 4. edit_friend_permission: combined non-independent field + keepPrivate -> needs_separate_field
    let res_sep = mcp
        .call_tool_with_elicitation(
            "edit_friend_permission",
            json!({
                "person": "@robin_mcp",
                "allow": ["combined notes"],
                "keepPrivate": ["appointment details"],
                "appliesTo": "future_decisions"
            }),
            json!({ "threadId": chat1 }),
            None,
        )
        .await;
    let body_sep: Value =
        serde_json::from_str(res_sep["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(body_sep["status"], "needs_separate_field");

    // 5. edit_friend_permission: user cancels elicitation -> permissions unchanged
    let res_cancel = mcp
        .call_tool_with_elicitation(
            "edit_friend_permission",
            json!({
                "person": "@robin_mcp",
                "allow": ["cuisine"],
                "keepPrivate": ["free/busy", "appointment details"],
                "appliesTo": "future_decisions"
            }),
            json!({ "threadId": chat1 }),
            Some(json!({ "action": "decline" })),
        )
        .await;
    let body_cancel: Value =
        serde_json::from_str(res_cancel["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(body_cancel["status"], "cancelled");

    // 6. edit_friend_permission: user accepts elicitation -> restriction saved on API!
    let res_save = mcp
        .call_tool_with_elicitation(
            "edit_friend_permission",
            json!({
                "person": "@robin_mcp",
                "allow": ["cuisine"],
                "keepPrivate": ["free/busy", "appointment details"],
                "appliesTo": "future_decisions"
            }),
            json!({ "threadId": chat1 }),
            Some(json!({ "action": "accept", "content": { "save": true } })),
        )
        .await;
    let body_save: Value =
        serde_json::from_str(res_save["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(body_save["status"], "saved");

    let saved_pf = agent_api(&agent_file)
        .unwrap()
        .get(&format!("/friends/{fid}/profile-fields"))
        .await
        .unwrap();
    let saved_fields = saved_pf["fields"].as_array().unwrap();
    assert!(saved_fields.iter().any(|v| v == "cuisine"));
    assert!(!saved_fields.iter().any(|v| v == "pv_free_busy"));

    // 7. Chat isolation: create_request in chat1 is invisible in chat2!
    let created = mcp
        .call_tool_with_elicitation(
            "create_request",
            json!({
                "key": Uuid::new_v4(),
                "friend": fid,
                "proposal": Uuid::new_v4(),
                "optionCount": 3,
                "accepted": [1, 2]
            }),
            json!({ "threadId": chat1 }),
            None,
        )
        .await;
    assert!(
        created.get("isError").is_none(),
        "create_request failed: {created}"
    );
    let created_body: Value =
        serde_json::from_str(created["content"][0]["text"].as_str().unwrap()).unwrap();
    let req_id = created_body["id"].as_str().unwrap().to_string();

    let list1 = mcp
        .call_tool_with_elicitation(
            "list_requests",
            json!({}),
            json!({ "threadId": chat1 }),
            None,
        )
        .await;
    let rows1: Value = serde_json::from_str(list1["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(rows1.as_array().unwrap().len(), 1);
    assert_eq!(rows1[0]["id"], req_id);

    let list2 = mcp
        .call_tool_with_elicitation(
            "list_requests",
            json!({}),
            json!({ "threadId": chat2 }),
            None,
        )
        .await;
    let rows2: Value = serde_json::from_str(list2["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(rows2.as_array().unwrap().len(), 0);

    // 8. practice_decision completes via real pv-room scripted practice processor!
    let prac = mcp
        .call_tool_with_elicitation(
            "practice_decision",
            json!({}),
            json!({ "threadId": chat2 }),
            None,
        )
        .await;
    let prac_body: Value =
        serde_json::from_str(prac["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(prac_body["practice"], true);
    assert_eq!(prac_body["dinnerSpot"], "Cedar Café");

    // 9. Claude Code PreToolUse attestation accepts once and rejects duplicate consumption
    let claude_session = Uuid::new_v4().to_string();
    let agent_id_str = agent["id"].as_str().unwrap();
    let hook_tool = format!("mcp__pocketvegas-{}__list_requests", &agent_id_str[..12]);
    attest_claude_call(
        &agent_file,
        &json!({
            "hook_event_name": "PreToolUse",
            "session_id": claude_session,
            "tool_name": hook_tool,
            "tool_use_id": "tu_123",
            "agent_id": "sub_a"
        }),
    )
    .unwrap();
    let sub = pv_connector::chat_identity::consume_claude_call(
        &agent_file,
        &claude_session,
        "tu_123",
        "list_requests",
    )
    .unwrap();
    assert_eq!(sub.as_deref(), Some("sub_a"));
    // Replay must fail!
    assert!(
        pv_connector::chat_identity::consume_claude_call(
            &agent_file,
            &claude_session,
            "tu_123",
            "list_requests"
        )
        .is_err()
    );

    drop(mcp);
    let _ = worker_stop_tx.send(true);
    let _ = server_task.await;
    let _ = worker_handle.await;
}

#[tokio::test]
async fn meeting_slots_dst_caldav_and_mcpb_packaging() {
    // 1. MeetingSlot DST gap, fold, AM/PM ambiguity, and sentence parser
    let now = Utc.with_ymd_and_hms(2027, 1, 10, 18, 0, 0).unwrap();
    let ok = resolve_slot("tomorrow at 3 PM", "America/Los_Angeles", 30, now).unwrap();
    assert_eq!(ok.duration_minutes, 30);
    assert_eq!(ok.start, "2027-01-11T23:00:00.000Z");

    // DST spring-forward gap in America/Los_Angeles (2027-03-14 02:30 does not exist)
    let gap = resolve_slot("2027-03-14 at 02:30", "America/Los_Angeles", 30, now).unwrap_err();
    assert!(gap.message.contains("does not exist"));

    // DST fall-back fold in America/Los_Angeles (2027-11-07 01:30 occurs twice)
    let fold = resolve_slot("2027-11-07 at 01:30", "America/Los_Angeles", 30, now).unwrap_err();
    assert!(fold.message.contains("occurs twice"));

    // Explicit UTC offset resolves the fold cleanly
    let explicit = resolve_slot("2027-11-07T01:30-08:00", "America/Los_Angeles", 30, now).unwrap();
    assert_eq!(explicit.start, "2027-11-07T09:30:00.000Z");

    // Ambiguous hour without AM/PM
    let amb = resolve_slot("tomorrow at 3", "America/Los_Angeles", 30, now).unwrap_err();
    assert!(amb.message.contains("AM or PM"));

    let parsed = parse_meeting_sentence("Find a time for dinner with Robin tomorrow!").unwrap();
    assert!(parsed.find_time);
    assert_eq!(parsed.person, "Robin");
    assert_eq!(parsed.when, "tomorrow");

    // 2. CalDAV provider against mock HTTP server (REPORT free/busy + PUT + GET readback)
    #[derive(Default)]
    struct MockCalState {
        busy: bool,
        events: HashMap<String, String>,
    }
    use std::collections::HashMap;
    let cal_state = Arc::new(Mutex::new(MockCalState::default()));

    async fn cal_handler(
        State(st): State<Arc<Mutex<MockCalState>>>,
        method: Method,
        uri: Uri,
        body: Bytes,
    ) -> impl IntoResponse {
        let path = uri.path().to_string();
        let mut guard = st.lock().unwrap();
        if method.as_str() == "REPORT" {
            let fb = if guard.busy {
                "BEGIN:VCALENDAR\r\nBEGIN:VFREEBUSY\r\nFREEBUSY;FBTYPE=BUSY:20300501T180000Z/PT1H\r\nEND:VFREEBUSY\r\nEND:VCALENDAR\r\n"
            } else {
                "BEGIN:VCALENDAR\r\nBEGIN:VFREEBUSY\r\nFREEBUSY;FBTYPE=FREE:20300501T180000Z/PT1H\r\nEND:VFREEBUSY\r\nEND:VCALENDAR\r\n"
            };
            return (StatusCode::OK, fb.to_string());
        }
        if method == Method::PUT {
            if guard.events.contains_key(&path) {
                return (StatusCode::PRECONDITION_FAILED, String::new());
            }
            let text = String::from_utf8_lossy(&body).replace(
                "ATTENDEE;RSVP=TRUE:",
                "ATTENDEE;RSVP=TRUE;SCHEDULE-STATUS=1.2:",
            );
            guard.events.insert(path, text);
            return (StatusCode::CREATED, String::new());
        }
        if method == Method::GET {
            if let Some(ev) = guard.events.get(&path) {
                return (StatusCode::OK, ev.clone());
            }
            return (StatusCode::NOT_FOUND, String::new());
        }
        (StatusCode::METHOD_NOT_ALLOWED, String::new())
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = Router::new()
        .fallback(cal_handler)
        .with_state(cal_state.clone());
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let cfg = CaldavConfig {
        calendar_url: format!("http://127.0.0.1:{}/cal/", addr.port()),
        username: "aster".to_string(),
        password: "secret".to_string(),
        organizer: "aster@example.invalid".to_string(),
        contacts: HashMap::from([("robin".to_string(), "robin@example.invalid".to_string())]),
    };
    let slot = json!({ "start": "2030-05-01T18:00:00.000Z", "durationMinutes": 60 });
    let avail_free = caldav(&cfg, &json!({ "op": "availability", "slot": slot }))
        .await
        .unwrap();
    assert_eq!(avail_free["available"], true);

    cal_state.lock().unwrap().busy = true;
    let avail_busy = caldav(&cfg, &json!({ "op": "availability", "slot": slot }))
        .await
        .unwrap();
    assert_eq!(avail_busy["available"], false);

    cal_state.lock().unwrap().busy = false;
    let key = Uuid::new_v4().to_string();
    let booked = caldav(
        &cfg,
        &json!({
            "op": "book",
            "key": key,
            "slot": slot,
            "peer": { "handle": "@robin" }
        }),
    )
    .await
    .unwrap();
    assert_eq!(booked["confirmed"], true);
    assert_eq!(booked["eventId"], format!("{key}@pocketvegas"));

    // 3. build_mcpb creates valid zip with manifest.json and pocketvegas binary
    let tmp_dir = std::env::temp_dir().join(format!("pv-mcpb-{}", Uuid::new_v4().simple()));
    let fake_bin = tmp_dir.join("src-bin");
    fs::create_dir_all(&tmp_dir).unwrap();
    fs::write(&fake_bin, b"#!/bin/sh\necho ok\n").unwrap();
    let out_dir = tmp_dir.join("out");
    build_mcpb(&fake_bin, &out_dir).unwrap();
    assert!(out_dir.join("pocketvegas").exists());
    let mcpb_file = fs::File::open(out_dir.join("pocketvegas.mcpb")).unwrap();
    let mut archive = zip::ZipArchive::new(mcpb_file).unwrap();
    let manifest_raw = {
        let mut entry = archive.by_name("manifest.json").unwrap();
        let mut s = String::new();
        std::io::Read::read_to_string(&mut entry, &mut s).unwrap();
        s
    };
    let manifest: Value = serde_json::from_str(&manifest_raw).unwrap();
    assert_eq!(manifest["server"]["type"], "binary");
    assert_eq!(manifest["server"]["entry_point"], "pocketvegas");
    assert!(archive.by_name("pocketvegas").is_ok());

    server.abort();
    let _ = fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn two_agent_dinner_search_end_to_end_with_sealed_slots() {
    use pv_connector::meetings::{MeetingHost, ScheduleArgs, StatusArgs};

    let env = TestEnv::start(55491).await;
    let mut owner_a = OwnerHttp::new(&env.origin);
    let mut owner_b = OwnerHttp::new(&env.origin);

    owner_a.signup("Aster", "aster_din").await;
    owner_b.signup("Robin", "robin_din").await;

    let f = owner_a
        .call("POST", "/friends", Some(json!({ "handle": "@robin_din" })))
        .await;
    let fid = f["id"].as_str().unwrap().to_string();
    owner_b
        .call(
            "PUT",
            &format!("/friends/{fid}"),
            Some(json!({ "decision": "accepted", "revision": 1, "invite": true })),
        )
        .await;

    // Pair agents for both Aster and Robin
    let ag_a = owner_a
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Aster Desk",
                "host": "codex",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let ag_b = owner_b
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Robin Desk",
                "host": "claude-code",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;

    let file_a = env.dir.join("aster-din.json");
    let file_b = env.dir.join("robin-din.json");
    link_device(
        &env.origin,
        ag_a["pairingCode"].as_str().unwrap(),
        &file_a,
        None,
        None,
    )
    .await
    .unwrap();
    link_device(
        &env.origin,
        ag_b["pairingCode"].as_str().unwrap(),
        &file_b,
        None,
        None,
    )
    .await
    .unwrap();
    owner_b
        .call(
            "PUT",
            "/me/incoming-agent",
            Some(json!({ "agentId": ag_b["id"] })),
        )
        .await;

    // Local availability adapters: Aster accepts 18:00 & 19:00; Robin accepts 19:00 & 20:00 -> overlap is 19:00 (option 2)!
    let adapter_a = env.dir.join("avail_a.sh");
    fs::write(
        &adapter_a,
        "#!/bin/sh\nread line\nif echo \"$line\" | grep -q 'T01:00\\|T02:00\\|T03:00\\|T00:00'; then echo '{\"available\":true}'; else echo '{\"available\":true}'; fi\n",
    )
    .unwrap();
    fs::set_permissions(&adapter_a, fs::Permissions::from_mode(0o700)).unwrap();

    // Use python3 inline adapter to deterministically match UTC hours for 2030-06-15 in UTC
    let py_a = env.dir.join("avail_a.py");
    fs::write(
        &py_a,
        "import json,sys\nd=json.load(sys.stdin)\ns=d['slot']['start']\nprint(json.dumps({'available': ('T18:00' in s or 'T19:00' in s)}))\n",
    )
    .unwrap();
    let py_b = env.dir.join("avail_b.py");
    fs::write(
        &py_b,
        "import json,sys\nd=json.load(sys.stdin)\ns=d['slot']['start']\nprint(json.dumps({'available': ('T19:00' in s or 'T20:00' in s)}))\n",
    )
    .unwrap();

    let cfg_a = env.dir.join("meetings_a.json");
    let cfg_b = env.dir.join("meetings_b.json");
    fs::write(
        &cfg_a,
        serde_json::to_string(&json!({
            "timeZone": "UTC",
            "durationMinutes": 90,
            "dinnerTimes": ["18:00", "19:00", "20:00"],
            "adapter": { "command": "/usr/bin/python3", "args": [py_a] }
        }))
        .unwrap(),
    )
    .unwrap();
    fs::set_permissions(&cfg_a, fs::Permissions::from_mode(0o600)).unwrap();

    fs::write(
        &cfg_b,
        serde_json::to_string(&json!({
            "timeZone": "UTC",
            "durationMinutes": 90,
            "dinnerTimes": ["18:00", "19:00", "20:00"],
            "adapter": { "command": "/usr/bin/python3", "args": [py_b] }
        }))
        .unwrap(),
    )
    .unwrap();
    fs::set_permissions(&cfg_b, fs::Permissions::from_mode(0o600)).unwrap();

    let host_a = MeetingHost::new(agent_api(&file_a).unwrap(), file_a.clone(), None);
    let host_b = MeetingHost::new(agent_api(&file_b).unwrap(), file_b.clone(), None);
    host_a.configure(&cfg_a).await.unwrap();
    host_b.configure(&cfg_b).await.unwrap();

    // Aster starts dinner search for 2030-06-15
    let started = host_a
        .schedule(ScheduleArgs {
            person: "@robin_din".to_string(),
            when: "2030-06-15".to_string(),
            duration_minutes: None,
            find_time: true,
            available_options: None,
            sender_available: None,
        })
        .await
        .unwrap();
    let req_id = started["id"].as_str().unwrap().to_string();
    assert_eq!(started["status"], "pending");

    // Robin's background tick opens sealed slots, checks local availability, and answers!
    assert!(host_b.tick().await.unwrap());

    // Wait deterministically for decision cutoff and release_at
    let decided = wait_for_decisions(&env.settings(DbRole::Decision), 1).await;
    assert_eq!(decided.len(), 1);
    wait_until_released(&env.settings(DbRole::Admin), decided[0]).await;

    // Both Aster and Robin resolve the agreed option (option 2 -> 19:00 UTC)!
    let status_a = host_a
        .status(StatusArgs {
            id: Some(req_id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(status_a["status"], "agreed");
    assert_eq!(status_a["slot"]["start"], "2030-06-15T19:00:00.000Z");

    let status_b = host_b
        .status(StatusArgs {
            id: Some(req_id),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(status_b["status"], "agreed");
    assert_eq!(status_b["slot"]["start"], "2030-06-15T19:00:00.000Z");
}

#[tokio::test]
async fn daemon_doctor_wizards_and_verified_update_cli() {
    use pv_connector::updater::current_platform_slug;
    use pv_connector::wizards::{run_init_calendar_with_io, run_init_profile_with_io};
    use std::io::Cursor;
    use std::path::Path;

    let env = TestEnv::start(55492).await;
    let mut owner = OwnerHttp::new(&env.origin);
    owner.signup("Nadia", "nadia_cli").await;

    let ag = owner
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Nadia Mac",
                "host": "codex",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let agent_file = env
        .dir
        .join("home")
        .join(".config")
        .join("pocketvegas")
        .join("agent.json");
    link_device(
        &env.origin,
        ag["pairingCode"].as_str().unwrap(),
        &agent_file,
        None,
        None,
    )
    .await
    .unwrap();

    // Populate connect_dir with a fresh signed-manifest artifact matching current platform
    let connect_dir = env.dir.join("connect");
    fs::create_dir_all(&connect_dir).unwrap();
    let slug = current_platform_slug();
    let artifact_name = format!("pocketvegas-{slug}");
    let new_binary_bytes = b"#!/bin/sh\necho pocketvegas-updated\n";
    fs::write(connect_dir.join(&artifact_name), new_binary_bytes).unwrap();
    fs::write(connect_dir.join("pocketvegas"), new_binary_bytes).unwrap();

    let bin = env!("CARGO_BIN_EXE_pocketvegas");
    let daemon_dir = env.dir.join("daemons");
    let fake_home = env.dir.join("home");

    // 1. Daemon install -> status -> stop -> uninstall via CLI (without touching host launchctl/systemd)
    let inst = tokio::process::Command::new(bin)
        .args(["daemon", "install", &agent_file.to_string_lossy()])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .output()
        .await
        .unwrap();
    assert!(
        inst.status.success(),
        "daemon install failed: {}",
        String::from_utf8_lossy(&inst.stderr)
    );
    let inst_json: Value = serde_json::from_slice(&inst.stdout).unwrap();
    let unit_path = PathBuf::from(inst_json["unitPath"].as_str().unwrap());
    assert!(unit_path.is_file(), "unit file should exist");
    let unit_text = fs::read_to_string(&unit_path).unwrap();
    assert!(unit_text.contains("PV_AGENT_FILE"));
    assert!(unit_text.contains("serve"));

    let st = tokio::process::Command::new(bin)
        .args(["daemon", "status", &agent_file.to_string_lossy()])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .output()
        .await
        .unwrap();
    assert!(st.status.success());
    let st_json: Value = serde_json::from_slice(&st.stdout).unwrap();
    assert_eq!(st_json["installed"], true);

    let stopped = tokio::process::Command::new(bin)
        .args(["daemon", "stop", &agent_file.to_string_lossy()])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .output()
        .await
        .unwrap();
    assert!(stopped.status.success());

    // 2. Interactive profile & calendar wizards (library IO tests with mode-0600 verification)
    let profile_path = fake_home
        .join(".config")
        .join("pocketvegas")
        .join("profile.json");
    let profile_in = format!(
        "{}\nramen, Thai\nvegetarian\nmoderate\nfree\nneighborhood=Mission\n",
        profile_path.display()
    );
    let mut prof_out = Vec::new();
    let prof_res = run_init_profile_with_io(
        &agent_file,
        &mut Cursor::new(profile_in.as_bytes()),
        &mut prof_out,
    )
    .unwrap();
    assert_eq!(prof_res["configured"]["configured"], true);
    let pmode = fs::metadata(&profile_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(pmode, 0o600);
    let prof_saved: Value =
        serde_json::from_str(&fs::read_to_string(&profile_path).unwrap()).unwrap();
    assert_eq!(prof_saved["dining_preferences"], "ramen, Thai");
    assert_eq!(prof_saved["neighborhood"], "Mission");

    let cal_in = "https://caldav.example.invalid/dav/\nnadia@example.invalid\napp-pass-123\nUTC\n60\n18:30,19:30\n";
    let mut cal_out = Vec::new();
    let cal_res = run_init_calendar_with_io(
        &agent_file,
        Path::new(bin),
        &mut Cursor::new(cal_in.as_bytes()),
        &mut cal_out,
    )
    .await
    .unwrap();
    assert_eq!(cal_res["timeZone"], "UTC");
    assert_eq!(cal_res["durationMinutes"], 60);
    let cal_path = PathBuf::from(cal_res["caldavPath"].as_str().unwrap());
    assert_eq!(
        fs::metadata(&cal_path).unwrap().permissions().mode() & 0o777,
        0o600
    );

    // 3. Doctor CLI (--json) verifies credentials, server health, manifest parity, auth, profile & calendar
    let dec_pool = env.settings(DbRole::Decision).build_pool().unwrap();
    let dec_db = dec_pool.get().await.unwrap();
    dec_db.execute("SELECT pv.beat()", &[]).await.unwrap();
    let doc = tokio::process::Command::new(bin)
        .args(["doctor", "--json", &agent_file.to_string_lossy()])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .output()
        .await
        .unwrap();
    assert!(
        doc.status.success(),
        "doctor failed: stdout={} stderr={}",
        String::from_utf8_lossy(&doc.stdout),
        String::from_utf8_lossy(&doc.stderr)
    );
    let doc_json: Value = serde_json::from_slice(&doc.stdout).unwrap();
    assert_eq!(doc_json["ok"], true);
    let checks = doc_json["checks"].as_array().unwrap();
    for expected in [
        "credentials",
        "server_health",
        "connector_version",
        "authentication",
        "delegate_profile",
        "calendar",
    ] {
        let item = checks
            .iter()
            .find(|c| c["name"] == expected)
            .unwrap_or_else(|| panic!("missing doctor check {expected}"));
        assert_eq!(
            item["status"], "ok",
            "expected {expected} to be ok, got {item:?}"
        );
    }

    // 4. Verified updater (`update --check`, real download + SHA-256 verify, then idempotent up-to-date)
    let target_bin = env.dir.join("target-pocketvegas");
    fs::write(&target_bin, b"old-binary-bytes").unwrap();
    fs::set_permissions(&target_bin, fs::Permissions::from_mode(0o755)).unwrap();

    let check_out = tokio::process::Command::new(bin)
        .args([
            "update",
            "--origin",
            &env.origin,
            "--check",
            "--target-bin",
            &target_bin.to_string_lossy(),
        ])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .output()
        .await
        .unwrap();
    assert!(check_out.status.success());
    let check_json: Value = serde_json::from_slice(&check_out.stdout).unwrap();
    assert_eq!(check_json["upToDate"], false);
    assert_eq!(check_json["updated"], false);

    let upd_out = tokio::process::Command::new(bin)
        .args([
            "update",
            "--origin",
            &env.origin,
            "--target-bin",
            &target_bin.to_string_lossy(),
            &agent_file.to_string_lossy(),
        ])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .output()
        .await
        .unwrap();
    assert!(
        upd_out.status.success(),
        "update failed: {}",
        String::from_utf8_lossy(&upd_out.stderr)
    );
    let upd_json: Value = serde_json::from_slice(&upd_out.stdout).unwrap();
    assert_eq!(upd_json["updated"], true);
    assert_eq!(fs::read(&target_bin).unwrap(), new_binary_bytes);

    let upd_again = tokio::process::Command::new(bin)
        .args([
            "update",
            "--origin",
            &env.origin,
            "--target-bin",
            &target_bin.to_string_lossy(),
        ])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .output()
        .await
        .unwrap();
    assert!(upd_again.status.success());
    let upd_again_json: Value = serde_json::from_slice(&upd_again.stdout).unwrap();
    assert_eq!(upd_again_json["upToDate"], true);
    assert_eq!(upd_again_json["updated"], false);

    // 5. Daemon uninstall cleans up unit file
    let uninst = tokio::process::Command::new(bin)
        .args(["daemon", "uninstall", &agent_file.to_string_lossy()])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .output()
        .await
        .unwrap();
    assert!(uninst.status.success());
    let uninst_json: Value = serde_json::from_slice(&uninst.stdout).unwrap();
    assert_eq!(uninst_json["removed"], true);
    assert!(!unit_path.exists());
}

#[tokio::test]
async fn agent_mode_scheduling_incoming_answer_meeting_and_guided_setup_defaults() {
    assert!(parse_macos_calendar_output("free\n").unwrap());
    assert!(!parse_macos_calendar_output("BUSY").unwrap());
    assert!(parse_macos_calendar_output("unexpected").is_err());

    let env = TestEnv::start(55496).await;
    let mut a = OwnerHttp::new(&env.origin);
    let mut b = OwnerHttp::new(&env.origin);
    a.signup("AgentMode Alice", "am_alice").await;
    b.signup("AgentMode Bob", "am_bob").await;

    // Friendship uses allow-by-default (invite=true on both sides without explicit flag).
    let f = a
        .call("POST", "/friends", Some(json!({ "handle": "@am_bob" })))
        .await;
    let fid = f["id"].as_str().unwrap().to_string();
    b.call(
        "PUT",
        &format!("/friends/{fid}"),
        Some(json!({ "decision": "accepted", "revision": 1 })),
    )
    .await;

    let ag_a = a
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Desktop",
                "host": "antigravity",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let ag_b = b
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Bob Desktop",
                "host": "antigravity",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;

    // 1. Run `pocketvegas setup --defaults` CLI for Alice (macOS/Linux fake HOME)
    let fake_home_a = env.dir.join("home-a");
    let fake_home_b = env.dir.join("home-b");
    fs::create_dir_all(&fake_home_a).unwrap();
    fs::create_dir_all(&fake_home_b).unwrap();
    let bin = env!("CARGO_BIN_EXE_pocketvegas");

    let run_setup = |home: &PathBuf, aid: &str, code: &str| {
        let bin = bin.to_string();
        let origin = env.origin.clone();
        let home = home.clone();
        let aid = aid.to_string();
        let code = code.to_string();
        async move {
            let mut child = tokio::process::Command::new(&bin)
                .args([
                    "setup",
                    "--defaults",
                    "--tz",
                    "UTC",
                    "antigravity",
                    &origin,
                    &aid,
                ])
                .env("HOME", &home)
                .env("PATH", "")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            let mut stdin = child.stdin.take().unwrap();
            stdin
                .write_all(format!("{code}\n").as_bytes())
                .await
                .unwrap();
            drop(stdin);
            let out = child.wait_with_output().await.unwrap();
            assert!(
                out.status.success(),
                "setup failed: stdout={} stderr={}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).to_string()
        }
    };

    let aid_a = ag_a["id"].as_str().unwrap();
    let aid_b = ag_b["id"].as_str().unwrap();
    let out_a = run_setup(&fake_home_a, aid_a, ag_a["pairingCode"].as_str().unwrap()).await;
    assert!(out_a.contains("MCP server registered automatically for antigravity"));
    assert!(out_a.contains("Availability & meeting key: agent (timeZone: UTC)"));
    assert!(fake_home_a.join(".gemini/config/mcp_config.json").is_file());
    let _out_b = run_setup(&fake_home_b, aid_b, ag_b["pairingCode"].as_str().unwrap()).await;

    // Both owners should have incomingAgentId auto-selected on pair!
    let me_a = a.call("GET", "/me", None).await;
    let me_b = b.call("GET", "/me", None).await;
    assert_eq!(me_a["incomingAgentId"], ag_a["id"]);
    assert_eq!(me_b["incomingAgentId"], ag_b["id"]);

    let file_a = fake_home_a
        .join(".config/pocketvegas/connections")
        .join(aid_a)
        .join("agent.json");
    let file_b = fake_home_b
        .join(".config/pocketvegas/connections")
        .join(aid_b)
        .join("agent.json");

    let host_a = MeetingHost::new(agent_api(&file_a).unwrap(), file_a.clone(), None);
    let host_b = MeetingHost::new(agent_api(&file_b).unwrap(), file_b.clone(), None);

    // 2. Agent-mode find_dinner_time: never returns setup_required!
    //    First call without availableOptions -> returns confirm_availability + 3 local slots.
    let prompt_slots = host_a
        .schedule(ScheduleArgs {
            person: "@am_bob".to_string(),
            when: "2030-07-10".to_string(),
            duration_minutes: None,
            find_time: true,
            available_options: None,
            sender_available: None,
        })
        .await
        .unwrap();
    assert_eq!(prompt_slots["status"], "confirm_availability");
    assert_eq!(prompt_slots["candidates"].as_array().unwrap().len(), 3);

    //    Second call with availableOptions=[1, 2] -> seals & sends to Bob!
    let started_dinner = host_a
        .schedule(ScheduleArgs {
            person: "@am_bob".to_string(),
            when: "2030-07-10".to_string(),
            duration_minutes: None,
            find_time: true,
            available_options: Some(vec![1, 2]),
            sender_available: None,
        })
        .await
        .unwrap();
    let dinner_id = started_dinner["id"].as_str().unwrap().to_string();
    assert_eq!(started_dinner["status"], "pending");

    // 3. Bob (also in agent mode!) checks meeting_status -> sees awaiting_owner_confirmation
    //    with the 3 decrypted local candidates, then calls answer_meeting([2, 3])!
    let bob_list = host_b.status(StatusArgs::default()).await.unwrap();
    let pending_bob = bob_list
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"] == dinner_id)
        .expect("Bob should see incoming dinner awaiting confirmation");
    assert_eq!(pending_bob["status"], "awaiting_owner_confirmation");
    assert_eq!(pending_bob["candidates"].as_array().unwrap().len(), 3);

    let bob_ans = host_b
        .answer_meeting(AnswerMeetingArgs {
            id: dinner_id.clone(),
            available: None,
            accepted_options: Some(vec![2, 3]),
            room_opening: None,
        })
        .await
        .unwrap();
    assert_eq!(bob_ans["status"], "answered");
    assert_eq!(bob_ans["accepted"], json!([2, 3]));

    // Release decision & confirm both sides agree on option 2 (19:00 UTC)
    let dec_settings = env.settings(DbRole::Decision);
    let decided = wait_for_decisions(&dec_settings, 1).await;
    assert_eq!(decided.len(), 1);
    wait_until_released(&env.settings(DbRole::Admin), decided[0]).await;

    let a_done = host_a
        .status(StatusArgs {
            id: Some(dinner_id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(a_done["status"], "agreed");
    assert_eq!(a_done["slot"]["start"], "2030-07-10T19:00:00.000Z");

    // 4. Agent-mode fixed-time schedule_meeting -> confirm_availability -> answer_meeting -> agreed_ready_to_book
    let ask_fixed = host_a
        .schedule(ScheduleArgs {
            person: "@am_bob".to_string(),
            when: "2030-07-11 at 3 PM".to_string(),
            duration_minutes: Some(45),
            find_time: false,
            available_options: None,
            sender_available: None,
        })
        .await
        .unwrap();
    assert_eq!(ask_fixed["status"], "confirm_availability");

    let send_fixed = host_a
        .schedule(ScheduleArgs {
            person: "@am_bob".to_string(),
            when: "2030-07-11 at 3 PM".to_string(),
            duration_minutes: Some(45),
            find_time: false,
            available_options: None,
            sender_available: Some(true),
        })
        .await
        .unwrap();
    let fixed_id = send_fixed["id"].as_str().unwrap().to_string();
    assert_eq!(send_fixed["status"], "pending");

    let fixed_ans = host_b
        .answer_meeting(AnswerMeetingArgs {
            id: fixed_id.clone(),
            available: Some(true),
            accepted_options: None,
            room_opening: None,
        })
        .await
        .unwrap();
    assert_eq!(fixed_ans["status"], "answered");
    assert_eq!(fixed_ans["available"], true);

    let decided2 = wait_for_decisions(&dec_settings, 1).await;
    assert_eq!(decided2.len(), 1);
    wait_until_released(&env.settings(DbRole::Admin), decided2[0]).await;

    let ready_to_book = host_a
        .status(StatusArgs {
            id: Some(fixed_id),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(ready_to_book["status"], "agreed_ready_to_book");
    assert_eq!(ready_to_book["slot"]["durationMinutes"], 45);
    assert!(
        ready_to_book["localTime"]
            .as_str()
            .unwrap()
            .contains("3:00 PM")
    );
}

#[tokio::test]
async fn overlapping_shared_choices_replay_and_disambiguate_in_the_original_chat() {
    use pv_connector::{conversation::ChatBinding, shared_choice::SharedChoice};
    use pv_core::crypto::random_token;

    let env = TestEnv::start(55523).await;
    let mut alice = OwnerHttp::new(&env.origin);
    let mut robin = OwnerHttp::new(&env.origin);
    alice.signup("Alice", "alice_shared").await;
    robin.signup("Robin", "robin_shared").await;
    let friend = alice
        .call("POST", "/friends", Some(json!({"handle":"@robin_shared"})))
        .await;
    robin
        .call(
            "PUT",
            &format!("/friends/{}", friend["id"].as_str().unwrap()),
            Some(json!({"decision":"accepted","revision":1,"invite":true})),
        )
        .await;
    let mut files = Vec::new();
    for (owner, host) in [(&mut alice, "codex"), (&mut robin, "claude-code")] {
        let ag = owner
            .call(
                "POST",
                "/agents",
                Some(json!({"name":host,"host":host,"scopes":["friends","requests","receipts"]})),
            )
            .await;
        let file = env.dir.join(format!("{host}.json"));
        link_device(
            &env.origin,
            ag["pairingCode"].as_str().unwrap(),
            &file,
            None,
            None,
        )
        .await
        .unwrap();
        owner
            .call(
                "PUT",
                "/me/incoming-agent",
                Some(json!({"agentId":ag["id"]})),
            )
            .await;
        files.push(file);
    }

    let bind = |index: usize, ns: &str| {
        let file = files[index].clone();
        let api = agent_api(&file).unwrap();
        let chat = ChatBinding::new(api.clone(), file.clone(), ns.to_owned()).unwrap();
        SharedChoice::new(api, file, chat).unwrap()
    };
    let sender_ns = random_token();
    let receiver_ns = random_token();
    let sender = bind(0, &sender_ns);
    let receiver = bind(1, &receiver_ns);
    assert_eq!(
        receiver.receive("@alice_shared").await.unwrap()["status"],
        "receiving"
    );
    let labels = ["Ferry".to_string(), "Train".to_string()];
    let other = ["Garden".to_string(), "Museum".to_string()];
    let start = || sender.start("@robin_shared", &labels, &labels[..1]);
    let (first, duplicate) = tokio::join!(start(), start());
    assert_eq!(first.unwrap(), duplicate.unwrap());
    assert_eq!(
        sender.start("Robin", &other, &other).await.unwrap()["status"],
        "pending"
    );
    let options = sender.status(None, None).await.unwrap();
    assert_eq!(options["status"], "choose_request");
    let choices = options["shortlists"].as_array().unwrap();
    assert_eq!(choices.len(), 2);
    let garden_selector = choices
        .iter()
        .find(|item| item["choices"] == json!(other))
        .unwrap()["which"]
        .as_str()
        .unwrap();
    assert_eq!(
        bind(0, &sender_ns)
            .status(None, Some(garden_selector))
            .await
            .unwrap()["choices"],
        json!(other)
    );
    assert_eq!(
        receiver.answer(None, None, &[]).await.unwrap()["status"],
        "choose_request"
    );
    assert_eq!(
        bind(1, &random_token())
            .receive("@alice_shared")
            .await
            .unwrap()["status"],
        "none"
    );
    assert_eq!(
        sender.cancel(None, Some(garden_selector)).await.unwrap()["status"],
        "withdrawn"
    );
    assert_eq!(
        receiver
            .answer(None, Some("Train"), &labels[1..])
            .await
            .unwrap()["status"],
        "approved"
    );

    let decided = wait_for_decisions(&env.settings(DbRole::Decision), 1).await;
    assert_eq!(decided.len(), 1);
    wait_until_released(&env.settings(DbRole::Admin), decided[0]).await;
    for (index, ns) in [(0, &sender_ns), (1, &receiver_ns)] {
        let resumed = bind(index, ns);
        let status = resumed.status(None, Some("Train")).await.unwrap();
        assert_eq!(status["status"], "no_agreement");
        assert!(status.get("choice").is_none());
        assert_eq!(resumed.status(None, Some("Train")).await.unwrap(), status);
        assert_eq!(
            resumed.status(None, Some("Garden")).await.unwrap()["status"],
            "withdrawn"
        );
    }
    let admin = env.settings(DbRole::Admin).build_pool().unwrap();
    let db = admin.get().await.unwrap();
    let row = db.query_one("SELECT (SELECT count(*) FROM pv.shared_shortlists) AS total, (SELECT count(envelope) FROM pv.shared_shortlists) AS pending, (SELECT count(*) FROM pv.receipts) AS receipts", &[]).await.unwrap();
    assert_eq!(
        (
            row.get::<_, i64>("total"),
            row.get::<_, i64>("pending"),
            row.get::<_, i64>("receipts")
        ),
        (2, 0, 1)
    );
}

#[tokio::test]
async fn universal_ide_hosts_and_google_calendar_freebusy_scheduling() {
    use std::sync::atomic::AtomicUsize;

    let env = TestEnv::start(55642).await;
    let mut alice = OwnerHttp::new(&env.origin);
    let mut bob = OwnerHttp::new(&env.origin);
    alice.signup("GCal Alice", "gcal_alice").await;
    let bob_owner = bob.signup("GCal Bob", "gcal_bob").await;

    let fr = alice
        .call(
            "POST",
            "/friends",
            Some(json!({ "shareCode": bob_owner["shareCode"] })),
        )
        .await;
    bob.call(
        "PUT",
        &format!("/friends/{}", fr["id"].as_str().unwrap()),
        Some(json!({ "decision": "accepted", "revision": 1 })),
    )
    .await;

    // 1. Verify universal local IDE/CLI host setup & config file generation
    let bin = env!("CARGO_BIN_EXE_pocketvegas");
    let hosts_and_paths: &[(&str, &str)] = &[
        ("cursor", ".cursor/mcp.json"),
        ("windsurf", ".codeium/windsurf/mcp_config.json"),
        ("gemini-cli", ".gemini/settings.json"),
        ("generic", ""),
    ];
    for (idx, (host, rel_cfg)) in hosts_and_paths.iter().enumerate() {
        let ag = alice
            .call(
                "POST",
                "/agents",
                Some(json!({
                    "name": format!("Alice {host}"),
                    "host": host,
                    "scopes": ["friends", "requests", "receipts"]
                })),
            )
            .await;
        let aid = ag["id"].as_str().unwrap();
        let code = ag["pairingCode"].as_str().unwrap();
        let home = env.dir.join(format!("ide-home-{idx}"));
        fs::create_dir_all(&home).unwrap();
        let mut child = tokio::process::Command::new(bin)
            .args(["setup", "--defaults", "--tz", "UTC", host, &env.origin, aid])
            .env("HOME", &home)
            .env("PATH", "")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        stdin
            .write_all(format!("{code}\n").as_bytes())
            .await
            .unwrap();
        drop(stdin);
        let out = child.wait_with_output().await.unwrap();
        assert!(
            out.status.success(),
            "setup {host} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        if !rel_cfg.is_empty() {
            let cfg_text = fs::read_to_string(home.join(rel_cfg)).unwrap();
            assert!(cfg_text.contains(&format!("pocketvegas-{}", &aid[..12])));
        } else {
            assert!(stdout.contains("\"mcpServers\""));
        }
    }

    // Also verify `vscode` writes official `"servers"` + `"type": "stdio"` format and `print-config` works
    let ag_vsc = alice
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice VSCode",
                "host": "vscode",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let vsc_id = ag_vsc["id"].as_str().unwrap();
    let vsc_home = env.dir.join("vsc-home");
    fs::create_dir_all(&vsc_home).unwrap();
    let mut vsc_child = tokio::process::Command::new(bin)
        .args([
            "setup",
            "--defaults",
            "--tz",
            "UTC",
            "vscode",
            &env.origin,
            vsc_id,
        ])
        .env("HOME", &vsc_home)
        .env("PATH", "")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut vsc_in = vsc_child.stdin.take().unwrap();
    vsc_in
        .write_all(format!("{}\n", ag_vsc["pairingCode"].as_str().unwrap()).as_bytes())
        .await
        .unwrap();
    drop(vsc_in);
    let vsc_out = vsc_child.wait_with_output().await.unwrap();
    assert!(vsc_out.status.success());
    let vsc_cfg_path = if cfg!(target_os = "macos") {
        vsc_home.join("Library/Application Support/Code/User/mcp.json")
    } else {
        vsc_home.join(".config/Code/User/mcp.json")
    };
    let vsc_json: Value =
        serde_json::from_str(&fs::read_to_string(&vsc_cfg_path).unwrap()).unwrap();
    let srv_key = format!("pocketvegas-{}", &vsc_id[..12]);
    assert_eq!(vsc_json["servers"][&srv_key]["type"], "stdio");

    let print_out = tokio::process::Command::new(bin)
        .args(["print-config", "vscode", vsc_id])
        .env("HOME", &vsc_home)
        .output()
        .await
        .unwrap();
    assert!(print_out.status.success());
    let printed: Value = serde_json::from_slice(&print_out.stdout).unwrap();
    assert_eq!(printed["servers"][&srv_key]["type"], "stdio");

    // 2. Mock Google OAuth token + read-only /calendar/v3/freeBusy server
    #[derive(Clone)]
    struct MockGcalState {
        refresh_calls: Arc<AtomicUsize>,
        freebusy_calls: Arc<AtomicUsize>,
    }
    let gcal_state = MockGcalState {
        refresh_calls: Arc::new(AtomicUsize::new(0)),
        freebusy_calls: Arc::new(AtomicUsize::new(0)),
    };
    let gcal_router = Router::new()
        .route(
            "/token",
            axum::routing::post(|State(st): State<MockGcalState>, body: Bytes| async move {
                let raw = String::from_utf8_lossy(&body);
                if raw.contains("grant_type=refresh_token") {
                    st.refresh_calls
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    (
                        StatusCode::OK,
                        axum::Json(json!({
                            "access_token": "fresh-gcal-token",
                            "expires_in": 3600
                        })),
                    )
                } else {
                    (
                        StatusCode::OK,
                        axum::Json(json!({
                            "access_token": "initial-gcal-token",
                            "refresh_token": "gcal-refresh-tok-123",
                            "expires_in": 3600
                        })),
                    )
                }
            }),
        )
        .route(
            "/freeBusy",
            axum::routing::post(
                |State(st): State<MockGcalState>,
                 headers: axum::http::HeaderMap,
                 axum::Json(body): axum::Json<Value>| async move {
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth == "Bearer expired-token" {
                        return (
                            StatusCode::UNAUTHORIZED,
                            axum::Json(json!({ "error": "invalid_token" })),
                        );
                    }
                    assert_eq!(auth, "Bearer fresh-gcal-token");
                    st.freebusy_calls
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let cal_id = body["items"][0]["id"].as_str().unwrap_or("primary");
                    // Alice busy at 18:00; Bob busy at 20:00 -> overlap is 19:00 UTC!
                    let busy = if cal_id == "alice@example.invalid" {
                        json!([{
                            "start": "2030-08-12T18:00:00Z",
                            "end": "2030-08-12T19:00:00Z"
                        }])
                    } else {
                        json!([{
                            "start": "2030-08-12T20:30:00Z",
                            "end": "2030-08-12T22:00:00Z"
                        }])
                    };
                    (
                        StatusCode::OK,
                        axum::Json(json!({
                            "calendars": { cal_id: { "busy": busy } }
                        })),
                    )
                },
            ),
        )
        .with_state(gcal_state.clone());

    let gcal_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gcal_port = gcal_listener.local_addr().unwrap().port();
    let gcal_base = format!("http://127.0.0.1:{gcal_port}");
    tokio::spawn(async move {
        let _ = axum::serve(gcal_listener, gcal_router).await;
    });

    // Pair Alice & Bob agents and configure both with Google Calendar read-only free/busy mode
    let ag_b = bob
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Bob Cursor",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let file_a = vsc_home
        .join(".config/pocketvegas/connections")
        .join(vsc_id)
        .join("agent.json");
    let file_b = env.dir.join("bob-gcal.json");
    link_device(
        &env.origin,
        ag_b["pairingCode"].as_str().unwrap(),
        &file_b,
        None,
        None,
    )
    .await
    .unwrap();

    let host_a = MeetingHost::new(agent_api(&file_a).unwrap(), file_a.clone(), None);
    let host_b = MeetingHost::new(agent_api(&file_b).unwrap(), file_b.clone(), None);

    // Seed Alice with an expired access token so the first freeBusy call exercises 401 -> automatic refresh!
    host_a
        .configure_google_calendar(
            &pv_connector::google_calendar::GoogleCalendarConfig {
                client_id: "gcal-test-client".to_string(),
                client_secret: None,
                refresh_token: "gcal-refresh-tok-123".to_string(),
                calendar_id: "alice@example.invalid".to_string(),
                access_token: Some("expired-token".to_string()),
                access_expires_at: Some(Utc::now().timestamp() + 3600),
                token_url: Some(format!("{gcal_base}/token")),
                freebusy_url: Some(format!("{gcal_base}/freeBusy")),
            },
            Some("UTC"),
            Some(90),
            Some(vec!["18:00".into(), "19:00".into(), "20:00".into()]),
        )
        .await
        .unwrap();

    host_b
        .configure_google_calendar(
            &pv_connector::google_calendar::GoogleCalendarConfig {
                client_id: "gcal-test-client".to_string(),
                client_secret: None,
                refresh_token: "gcal-refresh-tok-123".to_string(),
                calendar_id: "bob@example.invalid".to_string(),
                access_token: Some("fresh-gcal-token".to_string()),
                access_expires_at: Some(Utc::now().timestamp() + 3600),
                token_url: Some(format!("{gcal_base}/token")),
                freebusy_url: Some(format!("{gcal_base}/freeBusy")),
            },
            Some("UTC"),
            Some(90),
            Some(vec!["18:00".into(), "19:00".into(), "20:00".into()]),
        )
        .await
        .unwrap();

    // Verify Alice's dinner search + Bob's automatic free/busy tick agree on 19:00 UTC!
    let started = host_a
        .schedule(ScheduleArgs {
            person: "@gcal_bob".to_string(),
            when: "2030-08-12".to_string(),
            duration_minutes: None,
            find_time: true,
            available_options: None,
            sender_available: None,
        })
        .await
        .unwrap();
    let req_id = started["id"].as_str().unwrap().to_string();
    assert_eq!(started["status"], "pending");
    assert!(
        gcal_state
            .refresh_calls
            .load(std::sync::atomic::Ordering::SeqCst)
            >= 1,
        "expired token must trigger automatic refresh"
    );

    assert!(host_b.tick().await.unwrap());
    let decided = wait_for_decisions(&env.settings(DbRole::Decision), 1).await;
    assert_eq!(decided.len(), 1);
    wait_until_released(&env.settings(DbRole::Admin), decided[0]).await;

    let done_a = host_a
        .status(StatusArgs {
            id: Some(req_id.clone()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(done_a["status"], "agreed");
    assert_eq!(done_a["slot"]["start"], "2030-08-12T19:00:00.000Z");

    let done_b = host_b
        .status(StatusArgs {
            id: Some(req_id),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(done_b["status"], "agreed");
    assert_eq!(done_b["slot"]["start"], "2030-08-12T19:00:00.000Z");

    // Verify doctor reports healthy Google Calendar + VS Code MCP registration
    let doc = pv_connector::doctor::run_doctor(&file_a).await.unwrap();
    assert_eq!(doc["ok"], true, "doctor failed: {doc}");
}

#[tokio::test]
async fn universal_local_hosts_practice_and_strict_chat_isolation() {
    use tokio::io::{AsyncBufReadExt, BufReader};

    let env = TestEnv::start(55643).await;
    let mut alice = OwnerHttp::new(&env.origin);
    let mut bob = OwnerHttp::new(&env.origin);
    alice.signup("IDE Alice", "ide_alice").await;
    let bob_owner = bob.signup("IDE Bob", "ide_bob").await;

    let fr = alice
        .call(
            "POST",
            "/friends",
            Some(json!({ "shareCode": bob_owner["shareCode"] })),
        )
        .await;
    let fid = fr["id"].as_str().unwrap().to_string();
    bob.call(
        "PUT",
        &format!("/friends/{fid}"),
        Some(json!({ "decision": "accepted", "revision": 1 })),
    )
    .await;

    // Pair Bob's receiving local agent so scoped requests have a valid destination
    let bob_ag = bob
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Bob Codex",
                "host": "codex",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let bob_file = env.dir.join("bob-agent.json");
    link_device(
        &env.origin,
        bob_ag["pairingCode"].as_str().unwrap(),
        &bob_file,
        Some(bob_ag["id"].as_str().unwrap()),
        Some("codex"),
    )
    .await
    .unwrap();

    // Start background room + decision workers for practice_decision and real decisions
    let room_settings = env.settings(DbRole::Room);
    let dec_pool = env.settings(DbRole::Decision).build_pool().unwrap();
    let guest_bin = env.root.join("target/debug/pv-room-guest");
    let (worker_stop_tx, worker_stop_rx) = watch::channel(false);
    let worker_handle = tokio::spawn(async move {
        let gw = Arc::new(HttpModelGateway::new(OPENAI_PROVIDER, None).unwrap());
        let opts = RunRoomOptions {
            provider: gw,
            model_provider: OPENAI_PROVIDER,
            practice_only: true,
            guest_bin: Some(guest_bin),
            shutdown: worker_stop_rx.clone(),
        };
        while !*worker_stop_rx.borrow() {
            let _ = run_next_room(&room_settings, &opts).await;
            let _ = decide_due(&dec_pool, 16).await;
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    });

    async fn call_stdio_mcp(
        stdin: &mut tokio::process::ChildStdin,
        lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
        id: i64,
        method: &str,
        params: Value,
    ) -> Value {
        let req = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        let mut raw = serde_json::to_vec(&req).unwrap();
        raw.push(b'\n');
        stdin.write_all(&raw).await.unwrap();
        stdin.flush().await.unwrap();
        let line = tokio::time::timeout(Duration::from_secs(20), lines.next_line())
            .await
            .expect("mcp response timeout")
            .unwrap()
            .expect("mcp stdout closed");
        serde_json::from_str(&line).unwrap()
    }

    let bin = env!("CARGO_BIN_EXE_pocketvegas");

    // 1. Verify `--calendar google-calendar` is accepted by setup CLI and falls back cleanly on non-interactive OAuth failure
    let gcal_flag_ag = alice
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice GCal Flag",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let gcal_flag_home = env.dir.join("gcal-flag-home");
    fs::create_dir_all(&gcal_flag_home).unwrap();
    let mut gcal_setup = tokio::process::Command::new(bin)
        .args([
            "setup",
            "--defaults",
            "--calendar",
            "google-calendar",
            "--tz",
            "UTC",
            "cursor",
            &env.origin,
            gcal_flag_ag["id"].as_str().unwrap(),
        ])
        .env("HOME", &gcal_flag_home)
        .env("PATH", "")
        .env_remove("PV_GOOGLE_CALENDAR_CLIENT_ID")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    {
        let mut s_in = gcal_setup.stdin.take().unwrap();
        s_in.write_all(format!("{}\n", gcal_flag_ag["pairingCode"].as_str().unwrap()).as_bytes())
            .await
            .unwrap();
    }
    let gcal_out = gcal_setup.wait_with_output().await.unwrap();
    assert!(
        gcal_out.status.success(),
        "setup --calendar google-calendar should be accepted and fall back cleanly: {}",
        String::from_utf8_lossy(&gcal_out.stderr)
    );
    let gcal_stdout = String::from_utf8_lossy(&gcal_out.stdout);
    let gcal_stderr = String::from_utf8_lossy(&gcal_out.stderr);
    assert!(
        gcal_stderr.contains("Google Calendar setup skipped"),
        "expected error warning on stderr, got: {gcal_stderr}"
    );
    assert!(
        gcal_stdout.contains("fallback after Google Calendar error"),
        "must not falsely report google-calendar OK, got: {gcal_stdout}"
    );

    // 2. Spawn the EXACT registered `host-mcp` command from setup for cursor, vscode, and gemini-cli
    let ide_cases: &[(&str, &str, &str)] = &[
        ("cursor", ".cursor/mcp.json", "mcpServers"),
        (
            "vscode",
            if cfg!(target_os = "macos") {
                "Library/Application Support/Code/User/mcp.json"
            } else {
                ".config/Code/User/mcp.json"
            },
            "servers",
        ),
        ("gemini-cli", ".gemini/settings.json", "mcpServers"),
    ];
    let mut cursor_agent_file = PathBuf::new();

    for (idx, (host, rel_cfg, top_key)) in ide_cases.iter().enumerate() {
        let ag = alice
            .call(
                "POST",
                "/agents",
                Some(json!({
                    "name": format!("Alice {host} live"),
                    "host": host,
                    "scopes": ["friends", "requests", "receipts"]
                })),
            )
            .await;
        let aid = ag["id"].as_str().unwrap();
        let home = env.dir.join(format!("live-ide-{idx}"));
        fs::create_dir_all(&home).unwrap();
        let mut setup_cmd = tokio::process::Command::new(bin)
            .args(["setup", "--defaults", "--tz", "UTC", host, &env.origin, aid])
            .env("HOME", &home)
            .env("PATH", "")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        {
            let mut s_in = setup_cmd.stdin.take().unwrap();
            s_in.write_all(format!("{}\n", ag["pairingCode"].as_str().unwrap()).as_bytes())
                .await
                .unwrap();
        }
        let s_out = setup_cmd.wait_with_output().await.unwrap();
        assert!(s_out.status.success());

        let cfg: Value =
            serde_json::from_str(&fs::read_to_string(home.join(rel_cfg)).unwrap()).unwrap();
        let srv_key = format!("pocketvegas-{}", &aid[..12]);
        let entry = &cfg[*top_key][&srv_key];
        let prog = entry["command"].as_str().unwrap();
        let args: Vec<String> = entry["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_string())
            .collect();
        if *host == "cursor" {
            cursor_agent_file = PathBuf::from(&args[1]);
        }

        let mut mcp_child = tokio::process::Command::new(prog)
            .args(&args)
            .env("HOME", &home)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut mcp_in = mcp_child.stdin.take().unwrap();
        let mut mcp_lines = BufReader::new(mcp_child.stdout.take().unwrap()).lines();

        let init = call_stdio_mcp(
            &mut mcp_in,
            &mut mcp_lines,
            1,
            "initialize",
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": { "name": host, "version": "1.0" }
            }),
        )
        .await;
        assert_eq!(init["result"]["serverInfo"]["name"], "pocketvegas");

        // connection_status succeeds
        let st = call_stdio_mcp(
            &mut mcp_in,
            &mut mcp_lines,
            2,
            "tools/call",
            json!({ "name": "connection_status", "arguments": {} }),
        )
        .await;
        assert!(st["result"].get("isError").is_none(), "{host} status: {st}");
        let st_body: Value =
            serde_json::from_str(st["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(st_body["connected"], true);
        assert_eq!(st_body["host"], *host);

        // practice_decision succeeds via ephemeral per-call namespace!
        let prac = call_stdio_mcp(
            &mut mcp_in,
            &mut mcp_lines,
            3,
            "tools/call",
            json!({ "name": "practice_decision", "arguments": {} }),
        )
        .await;
        assert!(
            prac["result"].get("isError").is_none(),
            "{host} practice_decision failed: {prac}"
        );
        let prac_body: Value =
            serde_json::from_str(prac["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(prac_body["practice"], true);
        assert_eq!(prac_body["dinnerSpot"], "Cedar Café");

        // Real friend conversation tools MUST still fail closed with chat_binding_required on shared host-mcp!
        for (req_id, tool_name, tool_args) in [
            (
                4,
                "create_request",
                json!({
                    "key": Uuid::new_v4(),
                    "friend": fid,
                    "proposal": Uuid::new_v4(),
                    "optionCount": 3,
                    "accepted": [1, 2]
                }),
            ),
            (5, "list_requests", json!({})),
            (6, "receipts", json!({})),
            (
                7,
                "propose_choice",
                json!({ "person": "@ide_bob", "choices": ["Thai", "Sushi"] }),
            ),
        ] {
            let denied = call_stdio_mcp(
                &mut mcp_in,
                &mut mcp_lines,
                req_id,
                "tools/call",
                json!({ "name": tool_name, "arguments": tool_args }),
            )
            .await;
            assert_eq!(
                denied["result"]["isError"], true,
                "{host} {tool_name} must fail closed on host-mcp: {denied}"
            );
            assert_eq!(
                denied["result"]["content"][0]["text"], "chat_binding_required",
                "{host} {tool_name} wrong error: {denied}"
            );
        }

        drop(mcp_in);
        let _ = mcp_child.wait().await;
    }

    // 3. Two independent dedicated `chat-mcp` sessions for the same agent cannot read each other's scoped requests/receipts
    let mut chat1 = tokio::process::Command::new(bin)
        .args(["chat-mcp", cursor_agent_file.to_str().unwrap()])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut c1_in = chat1.stdin.take().unwrap();
    let mut c1_lines = BufReader::new(chat1.stdout.take().unwrap()).lines();

    let mut chat2 = tokio::process::Command::new(bin)
        .args(["chat-mcp", cursor_agent_file.to_str().unwrap()])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut c2_in = chat2.stdin.take().unwrap();
    let mut c2_lines = BufReader::new(chat2.stdout.take().unwrap()).lines();

    let _ = call_stdio_mcp(
        &mut c1_in,
        &mut c1_lines,
        1,
        "initialize",
        json!({ "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "c1", "version": "1.0" } }),
    )
    .await;
    let _ = call_stdio_mcp(
        &mut c2_in,
        &mut c2_lines,
        1,
        "initialize",
        json!({ "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "c2", "version": "1.0" } }),
    )
    .await;

    let created = call_stdio_mcp(
        &mut c1_in,
        &mut c1_lines,
        2,
        "tools/call",
        json!({
            "name": "create_request",
            "arguments": {
                "key": Uuid::new_v4(),
                "friend": fid,
                "proposal": Uuid::new_v4(),
                "optionCount": 3,
                "accepted": [1, 2]
            }
        }),
    )
    .await;
    assert!(
        created["result"].get("isError").is_none(),
        "chat-mcp create_request failed: {created}"
    );
    let created_body: Value =
        serde_json::from_str(created["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let scoped_id = created_body["id"].as_str().unwrap().to_string();

    // Bob receives and approves the scoped request via dedicated chat-mcp
    let mut bob_chat = tokio::process::Command::new(bin)
        .args([
            "chat-mcp",
            bob_file.to_str().unwrap(),
            "--receive",
            &scoped_id,
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut b_in = bob_chat.stdin.take().unwrap();
    let mut b_lines = BufReader::new(bob_chat.stdout.take().unwrap()).lines();
    let _ = call_stdio_mcp(
        &mut b_in,
        &mut b_lines,
        1,
        "initialize",
        json!({ "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "bob", "version": "1.0" } }),
    )
    .await;
    let bob_ans = call_stdio_mcp(
        &mut b_in,
        &mut b_lines,
        2,
        "tools/call",
        json!({
            "name": "answer_request",
            "arguments": { "id": scoped_id, "revision": 1, "decision": "approve", "accepted": [2, 3] }
        }),
    )
    .await;
    assert!(
        bob_ans["result"].get("isError").is_none(),
        "bob answer: {bob_ans}"
    );

    wait_until_released(
        &env.settings(DbRole::Admin),
        Uuid::parse_str(&scoped_id).unwrap(),
    )
    .await;

    // Session 1 sees its own request & released receipt
    let c1_rcpt = call_stdio_mcp(
        &mut c1_in,
        &mut c1_lines,
        3,
        "tools/call",
        json!({ "name": "receipt", "arguments": { "id": scoped_id } }),
    )
    .await;
    assert!(
        c1_rcpt["result"].get("isError").is_none(),
        "c1 receipt: {c1_rcpt}"
    );
    let c1_rcpt_body: Value =
        serde_json::from_str(c1_rcpt["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(c1_rcpt_body["outcome"], "agreed");
    assert_eq!(c1_rcpt_body["option"], 2);

    // Session 2 CANNOT see Session 1's request or receipt!
    let c2_reqs = call_stdio_mcp(
        &mut c2_in,
        &mut c2_lines,
        2,
        "tools/call",
        json!({ "name": "list_requests", "arguments": {} }),
    )
    .await;
    let c2_reqs_body: Value =
        serde_json::from_str(c2_reqs["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(c2_reqs_body.as_array().unwrap().len(), 0);

    let c2_rcpts = call_stdio_mcp(
        &mut c2_in,
        &mut c2_lines,
        3,
        "tools/call",
        json!({ "name": "receipts", "arguments": {} }),
    )
    .await;
    let c2_rcpts_body: Value =
        serde_json::from_str(c2_rcpts["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(c2_rcpts_body.as_array().unwrap().len(), 0);

    let c2_direct = call_stdio_mcp(
        &mut c2_in,
        &mut c2_lines,
        4,
        "tools/call",
        json!({ "name": "receipt", "arguments": { "id": scoped_id } }),
    )
    .await;
    assert_eq!(c2_direct["result"]["isError"], true);

    drop(c1_in);
    drop(c2_in);
    drop(b_in);
    let _ = chat1.wait().await;
    let _ = chat2.wait().await;
    let _ = bob_chat.wait().await;
    let _ = worker_stop_tx.send(true);
    let _ = worker_handle.await;
}

#[tokio::test]
async fn remote_mcp_and_local_chat_mcp_bidirectional_interop() {
    use tokio::io::{AsyncBufReadExt, BufReader};

    let env = TestEnv::start(55647).await;
    let mut alice = OwnerHttp::new(&env.origin);
    let mut bob = OwnerHttp::new(&env.origin);
    alice.signup("Bridge Alice", "bridge_alice").await;
    let bob_owner = bob.signup("Bridge Bob", "bridge_bob").await;

    let fr = alice
        .call(
            "POST",
            "/friends",
            Some(json!({ "shareCode": bob_owner["shareCode"] })),
        )
        .await;
    let fid = fr["id"].as_str().unwrap().to_string();
    bob.call(
        "PUT",
        &format!("/friends/{fid}"),
        Some(json!({ "decision": "accepted", "revision": 1 })),
    )
    .await;

    // Alice links primary remote-mcp (auto-selected incomingAgentId) and a second unrelated remote-mcp
    let ag_a1 = alice
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Claude Web",
                "host": "remote-mcp",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let a1_id = ag_a1["id"].as_str().unwrap().to_string();
    let tok_a1 = alice
        .call(
            "POST",
            &format!("/agents/{a1_id}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await["token"]
        .as_str()
        .unwrap()
        .to_string();

    let ag_a2 = alice
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Unrelated Remote",
                "host": "remote-mcp",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let a2_id = ag_a2["id"].as_str().unwrap().to_string();
    let tok_a2 = alice
        .call(
            "POST",
            &format!("/agents/{a2_id}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await["token"]
        .as_str()
        .unwrap()
        .to_string();

    // Bob pairs a local connector (auto-selected incomingAgentId)
    let ag_bob = bob
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Bob Local Cursor",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let bob_file = env.dir.join("bridge-bob.json");
    link_device(
        &env.origin,
        ag_bob["pairingCode"].as_str().unwrap(),
        &bob_file,
        Some(ag_bob["id"].as_str().unwrap()),
        Some("cursor"),
    )
    .await
    .unwrap();

    // Start background decision worker
    let dec_pool = env.settings(DbRole::Decision).build_pool().unwrap();
    let (worker_stop_tx, worker_stop_rx) = watch::channel(false);
    let worker_handle = tokio::spawn(async move {
        while !*worker_stop_rx.borrow() {
            let _ = decide_due(&dec_pool, 16).await;
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    });

    let http = reqwest::Client::new();
    let mcp_http = |tok: &str, id: i32, tool: &str, args: Value| {
        let http = http.clone();
        let url = format!("{}/mcp", env.origin);
        let tok = tok.to_string();
        let tool = tool.to_string();
        async move {
            let r = http
                .post(url)
                .header("Authorization", format!("Bearer {tok}"))
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": "tools/call",
                    "params": { "name": tool, "arguments": args }
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(r.status().as_u16(), 200);
            let body: Value = r.json().await.unwrap();
            assert!(
                body["result"].get("isError").is_none(),
                "Remote MCP {tool} error: {body}"
            );
            serde_json::from_str::<Value>(body["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap()
        }
    };

    async fn call_stdio_mcp(
        stdin: &mut tokio::process::ChildStdin,
        lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
        id: i64,
        method: &str,
        params: Value,
    ) -> Value {
        let req = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        let mut raw = serde_json::to_vec(&req).unwrap();
        raw.push(b'\n');
        stdin.write_all(&raw).await.unwrap();
        stdin.flush().await.unwrap();
        let line = tokio::time::timeout(Duration::from_secs(15), lines.next_line())
            .await
            .expect("mcp response timeout")
            .unwrap()
            .expect("mcp stdout closed");
        serde_json::from_str(&line).unwrap()
    }

    let bin = env!("CARGO_BIN_EXE_pocketvegas");

    // 1. Direction 1: Remote Alice (/mcp) -> Bob's local `chat-mcp --receive`
    let created_d1 = mcp_http(
        &tok_a1,
        1,
        "create_request",
        json!({ "friend": fid, "optionCount": 3, "accepted": [1, 2] }),
    )
    .await;
    let d1_id = created_d1["id"].as_str().unwrap().to_string();

    let bob_api = agent_api(&bob_file).unwrap();
    let bob_inbox = bob_api.get("/connector/conversations/inbox").await.unwrap();
    assert_eq!(bob_inbox.as_array().unwrap().len(), 1);
    assert_eq!(bob_inbox[0]["id"], d1_id);

    let mut bob_recv = tokio::process::Command::new(bin)
        .args(["chat-mcp", bob_file.to_str().unwrap(), "--receive", &d1_id])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut br_in = bob_recv.stdin.take().unwrap();
    let mut br_lines = BufReader::new(bob_recv.stdout.take().unwrap()).lines();
    let _ = call_stdio_mcp(
        &mut br_in,
        &mut br_lines,
        1,
        "initialize",
        json!({ "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "bob-recv", "version": "1.0" } }),
    )
    .await;
    let bob_ans = call_stdio_mcp(
        &mut br_in,
        &mut br_lines,
        2,
        "tools/call",
        json!({
            "name": "answer_request",
            "arguments": { "id": d1_id, "revision": 1, "decision": "approve", "accepted": [2, 3] }
        }),
    )
    .await;
    assert!(
        bob_ans["result"].get("isError").is_none(),
        "bob answer: {bob_ans}"
    );

    wait_until_released(
        &env.settings(DbRole::Admin),
        Uuid::parse_str(&d1_id).unwrap(),
    )
    .await;

    let d1_rcpt_bob = call_stdio_mcp(
        &mut br_in,
        &mut br_lines,
        3,
        "tools/call",
        json!({ "name": "receipt", "arguments": { "id": d1_id } }),
    )
    .await;
    let d1_bob_val: Value = serde_json::from_str(
        d1_rcpt_bob["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(d1_bob_val["outcome"], "agreed");
    assert_eq!(d1_bob_val["option"], 2);

    let d1_alice_val = mcp_http(&tok_a1, 2, "receipt", json!({ "id": d1_id })).await;
    assert_eq!(d1_alice_val["outcome"], "agreed");
    assert_eq!(d1_alice_val["option"], 2);

    // 2. Direction 2: Bob's local `chat-mcp` -> Remote Alice (/mcp)
    let mut bob_send = tokio::process::Command::new(bin)
        .args(["chat-mcp", bob_file.to_str().unwrap()])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut bs_in = bob_send.stdin.take().unwrap();
    let mut bs_lines = BufReader::new(bob_send.stdout.take().unwrap()).lines();
    let _ = call_stdio_mcp(
        &mut bs_in,
        &mut bs_lines,
        1,
        "initialize",
        json!({ "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "bob-send", "version": "1.0" } }),
    )
    .await;
    let d2_created = call_stdio_mcp(
        &mut bs_in,
        &mut bs_lines,
        2,
        "tools/call",
        json!({
            "name": "create_request",
            "arguments": {
                "key": Uuid::new_v4(),
                "friend": fid,
                "proposal": Uuid::new_v4(),
                "optionCount": 3,
                "accepted": [1, 3]
            }
        }),
    )
    .await;
    assert!(
        d2_created["result"].get("isError").is_none(),
        "bob chat-mcp create_request -> remote failed: {d2_created}"
    );
    let d2_id =
        serde_json::from_str::<Value>(d2_created["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string();

    // Remote Alice approves via /mcp; unrelated remote_a2 sees ZERO
    assert_eq!(
        mcp_http(&tok_a2, 3, "list_requests", json!({}))
            .await
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let a1_ans = mcp_http(
        &tok_a1,
        4,
        "answer_request",
        json!({ "id": d2_id, "revision": 1, "decision": "approve", "accepted": [2, 3] }),
    )
    .await;
    assert_eq!(a1_ans["approved"], true);

    wait_until_released(
        &env.settings(DbRole::Admin),
        Uuid::parse_str(&d2_id).unwrap(),
    )
    .await;

    let d2_rcpt_bob = call_stdio_mcp(
        &mut bs_in,
        &mut bs_lines,
        3,
        "tools/call",
        json!({ "name": "receipt", "arguments": { "id": d2_id } }),
    )
    .await;
    let d2_bob_val: Value = serde_json::from_str(
        d2_rcpt_bob["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(d2_bob_val["outcome"], "agreed");
    assert_eq!(d2_bob_val["option"], 3);

    let d2_alice_val = mcp_http(&tok_a1, 5, "receipt", json!({ "id": d2_id })).await;
    assert_eq!(d2_alice_val["outcome"], "agreed");
    assert_eq!(d2_alice_val["option"], 3);

    // 3. Unrelated local `chat-mcp` session on Bob sees ZERO requests and ZERO receipts from either direction!
    let mut bob_other = tokio::process::Command::new(bin)
        .args(["chat-mcp", bob_file.to_str().unwrap()])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut bo_in = bob_other.stdin.take().unwrap();
    let mut bo_lines = BufReader::new(bob_other.stdout.take().unwrap()).lines();
    let _ = call_stdio_mcp(
        &mut bo_in,
        &mut bo_lines,
        1,
        "initialize",
        json!({ "protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": { "name": "bob-other", "version": "1.0" } }),
    )
    .await;
    let bo_reqs = call_stdio_mcp(
        &mut bo_in,
        &mut bo_lines,
        2,
        "tools/call",
        json!({ "name": "list_requests", "arguments": {} }),
    )
    .await;
    assert_eq!(
        serde_json::from_str::<Value>(bo_reqs["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let bo_rcpts = call_stdio_mcp(
        &mut bo_in,
        &mut bo_lines,
        3,
        "tools/call",
        json!({ "name": "receipts", "arguments": {} }),
    )
    .await;
    assert_eq!(
        serde_json::from_str::<Value>(bo_rcpts["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        0
    );

    drop(br_in);
    drop(bs_in);
    drop(bo_in);
    let _ = bob_recv.wait().await;
    let _ = bob_send.wait().await;
    let _ = bob_other.wait().await;
    let _ = worker_stop_tx.send(true);
    let _ = worker_handle.await;
}

#[tokio::test]
async fn doctor_and_daemon_autodiscovery_multi_connection_and_permissions() {
    let env = TestEnv::start(55648).await;
    let mut owner = OwnerHttp::new(&env.origin);
    owner.signup("Doctor Owner", "doctor_owner").await;

    // Beat decision worker so /api/v1/health reports 200 OK
    let dec_pool = env.settings(DbRole::Decision).build_pool().unwrap();
    let dec_db = dec_pool.get().await.unwrap();
    dec_db.execute("SELECT pv.beat()", &[]).await.unwrap();
    drop(dec_db);

    let bin = env!("CARGO_BIN_EXE_pocketvegas");

    // Create a fake `codex` CLI in a private bin dir so `setup --defaults --no-daemon codex`
    // exercises the real setup path and writes ~/.codex/config.toml inside our temp HOME.
    let fake_bin = env.dir.join("fake-bin");
    fs::create_dir_all(&fake_bin).unwrap();
    let fake_codex = fake_bin.join("codex");
    fs::write(
        &fake_codex,
        "#!/bin/sh\nmkdir -p \"$HOME/.codex\"\nprintf '[mcp_servers.%s]\\n' \"$3\" >> \"$HOME/.codex/config.toml\"\n",
    )
    .unwrap();
    fs::set_permissions(&fake_codex, fs::Permissions::from_mode(0o755)).unwrap();

    // 1. Fresh `setup --defaults --no-daemon codex ...` -> `doctor --json` WITHOUT explicit AGENT_FILE exits 0!
    let ag1 = owner
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Owner Codex",
                "host": "codex",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let id1 = ag1["id"].as_str().unwrap();
    let home1 = env.dir.join("home-autodiscover");
    let daemon_dir1 = env.dir.join("daemons-1");
    fs::create_dir_all(&home1).unwrap();

    let mut setup1 = tokio::process::Command::new(bin)
        .args([
            "setup",
            "--defaults",
            "--no-daemon",
            "--tz",
            "UTC",
            "codex",
            &env.origin,
            id1,
        ])
        .env("HOME", &home1)
        .env("PATH", format!("{}:/usr/bin:/bin", fake_bin.display()))
        .env_remove("PV_AGENT_FILE")
        .env_remove("CODEX_HOME")
        .env_remove("CLAUDE_CONFIG_DIR")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    {
        let mut s_in = setup1.stdin.take().unwrap();
        s_in.write_all(format!("{}\n", ag1["pairingCode"].as_str().unwrap()).as_bytes())
            .await
            .unwrap();
    }
    let s1_out = setup1.wait_with_output().await.unwrap();
    assert!(
        s1_out.status.success(),
        "setup codex failed: {}",
        String::from_utf8_lossy(&s1_out.stderr)
    );
    let expected_conn1 = home1
        .join(".config/pocketvegas/connections")
        .join(id1)
        .join("agent.json");
    assert!(expected_conn1.is_file());

    let doc1 = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &home1)
        .env("PV_DAEMON_DIR", &daemon_dir1)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .env_remove("CODEX_HOME")
        .env_remove("CLAUDE_CONFIG_DIR")
        .output()
        .await
        .unwrap();
    assert!(
        doc1.status.success(),
        "doctor without explicit AGENT_FILE must exit 0: stdout={} stderr={}",
        String::from_utf8_lossy(&doc1.stdout),
        String::from_utf8_lossy(&doc1.stderr)
    );
    let doc1_json: Value = serde_json::from_slice(&doc1.stdout).unwrap();
    assert_eq!(doc1_json["ok"], true);
    assert_eq!(
        doc1_json["agentFile"],
        expected_conn1.to_string_lossy().as_ref()
    );
    let checks1 = doc1_json["checks"].as_array().unwrap();
    assert_eq!(
        checks1.iter().find(|c| c["name"] == "credentials").unwrap()["status"],
        "ok"
    );
    assert!(
        checks1.iter().find(|c| c["name"] == "mcp_hosts").unwrap()["detail"]
            .as_str()
            .unwrap()
            .contains("codex")
    );

    // `daemon install` and `daemon status` WITHOUT explicit AGENT_FILE also auto-discover conn1!
    let d_inst = tokio::process::Command::new(bin)
        .args(["daemon", "install"])
        .env("HOME", &home1)
        .env("PV_DAEMON_DIR", &daemon_dir1)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(
        d_inst.status.success(),
        "daemon install auto-discover failed: {}",
        String::from_utf8_lossy(&d_inst.stderr)
    );
    let d_st = tokio::process::Command::new(bin)
        .args(["daemon", "status"])
        .env("HOME", &home1)
        .env("PV_DAEMON_DIR", &daemon_dir1)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(d_st.status.success());
    let d_st_json: Value = serde_json::from_slice(&d_st.stdout).unwrap();
    assert_eq!(d_st_json["installed"], true);

    // 2. Explicit AGENT_FILE override takes precedence over auto-discovery
    let missing_explicit = env.dir.join("nonexistent-agent.json");
    let doc_override = tokio::process::Command::new(bin)
        .args(["doctor", "--json", &missing_explicit.to_string_lossy()])
        .env("HOME", &home1)
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(!doc_override.status.success());
    let doc_override_json: Value = serde_json::from_slice(&doc_override.stdout).unwrap();
    assert_eq!(doc_override_json["ok"], false);
    assert_eq!(
        doc_override_json["agentFile"],
        missing_explicit.to_string_lossy().as_ref()
    );
    assert_eq!(
        doc_override_json["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == "credentials")
            .unwrap()["status"],
        "fail"
    );

    // 3. Multiple connections under connections/*/agent.json:
    //    - `doctor --json` inspects deterministically, reports `discoveredConnections` + `connections` warn, exits 0
    //    - `daemon install` without explicit path fails cleanly listing both paths
    let ag2 = owner
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Owner Cursor",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let id2 = ag2["id"].as_str().unwrap();
    let mut setup2 = tokio::process::Command::new(bin)
        .args([
            "setup",
            "--defaults",
            "--no-daemon",
            "--tz",
            "UTC",
            "cursor",
            &env.origin,
            id2,
        ])
        .env("HOME", &home1)
        .env("PATH", "")
        .env_remove("PV_AGENT_FILE")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    {
        let mut s_in = setup2.stdin.take().unwrap();
        s_in.write_all(format!("{}\n", ag2["pairingCode"].as_str().unwrap()).as_bytes())
            .await
            .unwrap();
    }
    assert!(setup2.wait_with_output().await.unwrap().status.success());
    let expected_conn2 = home1
        .join(".config/pocketvegas/connections")
        .join(id2)
        .join("agent.json");

    let doc_multi = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &home1)
        .env("PV_DAEMON_DIR", &daemon_dir1)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .env_remove("CODEX_HOME")
        .env_remove("CLAUDE_CONFIG_DIR")
        .output()
        .await
        .unwrap();
    assert!(
        doc_multi.status.success(),
        "doctor with multiple valid connections should exit 0: stdout={} stderr={}",
        String::from_utf8_lossy(&doc_multi.stdout),
        String::from_utf8_lossy(&doc_multi.stderr)
    );
    let doc_multi_json: Value = serde_json::from_slice(&doc_multi.stdout).unwrap();
    assert_eq!(doc_multi_json["ok"], true);
    let disc = doc_multi_json["discoveredConnections"].as_array().unwrap();
    assert_eq!(disc.len(), 2);
    let disc_strs: Vec<&str> = disc.iter().filter_map(Value::as_str).collect();
    assert!(disc_strs.contains(&expected_conn1.to_string_lossy().as_ref()));
    assert!(disc_strs.contains(&expected_conn2.to_string_lossy().as_ref()));
    let multi_checks = doc_multi_json["checks"].as_array().unwrap();
    assert_eq!(
        multi_checks
            .iter()
            .find(|c| c["name"] == "connections")
            .unwrap()["status"],
        "warn"
    );
    let hosts_detail = multi_checks
        .iter()
        .find(|c| c["name"] == "mcp_hosts")
        .unwrap()["detail"]
        .as_str()
        .unwrap();
    assert!(hosts_detail.contains("codex"));
    assert!(hosts_detail.contains("cursor"));

    let daemon_multi = tokio::process::Command::new(bin)
        .args(["daemon", "install"])
        .env("HOME", &home1)
        .env("PV_DAEMON_DIR", &daemon_dir1)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(!daemon_multi.status.success());
    let daemon_multi_err = String::from_utf8_lossy(&daemon_multi.stderr);
    assert!(daemon_multi_err.contains("Multiple paired connections found"));
    assert!(daemon_multi_err.contains(&expected_conn1.to_string_lossy().to_string()));
    assert!(daemon_multi_err.contains(&expected_conn2.to_string_lossy().to_string()));

    // 4. Legacy `~/.config/pocketvegas/agent.json` fallback when `connections/` is empty
    let home_legacy = env.dir.join("home-legacy");
    fs::create_dir_all(&home_legacy).unwrap();
    let ag3 = owner
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Owner Legacy",
                "host": "generic",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let legacy_file = home_legacy.join(".config/pocketvegas/agent.json");
    link_device(
        &env.origin,
        ag3["pairingCode"].as_str().unwrap(),
        &legacy_file,
        None,
        None,
    )
    .await
    .unwrap();
    let doc_legacy = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &home_legacy)
        .env("PV_DAEMON_DIR", env.dir.join("daemons-legacy"))
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(doc_legacy.status.success());
    let doc_legacy_json: Value = serde_json::from_slice(&doc_legacy.stdout).unwrap();
    assert_eq!(doc_legacy_json["ok"], true);
    assert_eq!(
        doc_legacy_json["agentFile"],
        legacy_file.to_string_lossy().as_ref()
    );

    // 5. Bad permissions (0644) on an auto-discovered `connections/<id>/agent.json` still fail `credentials`
    let home_badperm = env.dir.join("home-badperm");
    fs::create_dir_all(&home_badperm).unwrap();
    let ag4 = owner
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Owner BadPerm",
                "host": "windsurf",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let id4 = ag4["id"].as_str().unwrap();
    let mut setup4 = tokio::process::Command::new(bin)
        .args([
            "setup",
            "--defaults",
            "--no-daemon",
            "--tz",
            "UTC",
            "windsurf",
            &env.origin,
            id4,
        ])
        .env("HOME", &home_badperm)
        .env("PATH", "")
        .env_remove("PV_AGENT_FILE")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    {
        let mut s_in = setup4.stdin.take().unwrap();
        s_in.write_all(format!("{}\n", ag4["pairingCode"].as_str().unwrap()).as_bytes())
            .await
            .unwrap();
    }
    assert!(setup4.wait_with_output().await.unwrap().status.success());
    let bad_conn = home_badperm
        .join(".config/pocketvegas/connections")
        .join(id4)
        .join("agent.json");
    fs::set_permissions(&bad_conn, fs::Permissions::from_mode(0o644)).unwrap();

    let doc_bad = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &home_badperm)
        .env("PV_DAEMON_DIR", env.dir.join("daemons-bad"))
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(!doc_bad.status.success());
    let doc_bad_json: Value = serde_json::from_slice(&doc_bad.stdout).unwrap();
    assert_eq!(doc_bad_json["ok"], false);
    assert_eq!(
        doc_bad_json["agentFile"],
        bad_conn.to_string_lossy().as_ref()
    );
    let bad_cred = doc_bad_json["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "credentials")
        .unwrap();
    assert_eq!(bad_cred["status"], "fail");
    assert!(bad_cred["detail"].as_str().unwrap().contains("0644"));
}

#[tokio::test]
async fn local_stdio_mcp_prompts_list_get_and_validation() {
    let env = TestEnv::start(55650).await;
    let mut owner = OwnerHttp::new(&env.origin);
    owner.signup("Local Prompt Owner", "local_prompt").await;

    let ag = owner
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Local Prompt Cursor",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let agent_file = env.dir.join("local-prompt-agent.json");
    link_device(
        &env.origin,
        ag["pairingCode"].as_str().unwrap(),
        &agent_file,
        Some(ag["id"].as_str().unwrap()),
        Some("cursor"),
    )
    .await
    .unwrap();

    let bin = env!("CARGO_BIN_EXE_pocketvegas");
    let mut child = tokio::process::Command::new(bin)
        .args(["host-mcp", agent_file.to_str().unwrap()])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();

    async fn call_stdio(
        stdin: &mut tokio::process::ChildStdin,
        lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
        id: i64,
        method: &str,
        params: Value,
    ) -> Value {
        let mut raw = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))
        .unwrap();
        raw.push(b'\n');
        stdin.write_all(&raw).await.unwrap();
        stdin.flush().await.unwrap();
        let line = tokio::time::timeout(Duration::from_secs(15), lines.next_line())
            .await
            .expect("stdio MCP response timeout")
            .unwrap()
            .expect("stdio MCP EOF");
        serde_json::from_str(&line).unwrap()
    }

    // 1. initialize advertises prompts capability alongside tools
    let init = call_stdio(
        &mut stdin,
        &mut lines,
        1,
        "initialize",
        json!({ "protocolVersion": "2025-11-25" }),
    )
    .await;
    assert!(init["result"]["capabilities"]["tools"].is_object());
    assert_eq!(
        init["result"]["capabilities"]["prompts"]["listChanged"],
        false
    );

    // 2. prompts/list returns 4 prompts with local wording & zero em-dashes
    let listed = call_stdio(&mut stdin, &mut lines, 2, "prompts/list", json!({})).await;
    let prompts = listed["result"]["prompts"].as_array().unwrap();
    assert_eq!(prompts.len(), 4);
    let decide_meta = prompts
        .iter()
        .find(|p| p["name"] == "decide_with_friend")
        .unwrap();
    assert!(
        decide_meta["description"]
            .as_str()
            .unwrap()
            .contains("propose_choice")
    );
    assert!(!serde_json::to_string(&listed).unwrap().contains('—'));

    // 3. prompts/get happy paths for all 4 prompts
    let prac = call_stdio(
        &mut stdin,
        &mut lines,
        3,
        "prompts/get",
        json!({ "name": "practice_decision" }),
    )
    .await;
    assert!(
        prac["result"]["messages"][0]["content"]["text"]
            .as_str()
            .unwrap()
            .contains("practice_decision")
    );

    let ready = call_stdio(
        &mut stdin,
        &mut lines,
        4,
        "prompts/get",
        json!({ "name": "check_readiness", "arguments": { "goal": "friend" } }),
    )
    .await;
    assert!(
        ready["result"]["messages"][0]["content"]["text"]
            .as_str()
            .unwrap()
            .contains("next_action")
    );

    let decide = call_stdio(
        &mut stdin,
        &mut lines,
        5,
        "prompts/get",
        json!({
            "name": "decide_with_friend",
            "arguments": { "friend": "@local_bob", "options": "Pizza, Pasta" }
        }),
    )
    .await;
    let decide_text = decide["result"]["messages"][0]["content"]["text"]
        .as_str()
        .unwrap();
    assert!(decide_text.contains("@local_bob"));
    assert!(decide_text.contains("Pizza, Pasta"));
    assert!(decide_text.contains("propose_choice"));
    assert!(decide_text.contains("choice_status"));
    assert!(decide_text.contains("create_request"));
    assert!(!decide_text.contains('—'));

    let rcpts = call_stdio(
        &mut stdin,
        &mut lines,
        6,
        "prompts/get",
        json!({ "name": "check_receipts" }),
    )
    .await;
    assert!(
        rcpts["result"]["messages"][0]["content"]["text"]
            .as_str()
            .unwrap()
            .contains("list_requests")
    );

    // 4. prompts/get validation errors return JSON-RPC -32602
    let unknown = call_stdio(
        &mut stdin,
        &mut lines,
        7,
        "prompts/get",
        json!({ "name": "missing_prompt" }),
    )
    .await;
    assert_eq!(unknown["error"]["code"], -32602);
    assert_eq!(
        unknown["error"]["message"],
        "Unknown prompt: missing_prompt"
    );

    for (req_id, bad_params) in [
        (8, json!({ "name": "decide_with_friend" })),
        (
            9,
            json!({ "name": "check_readiness", "arguments": { "goal": "invalid" } }),
        ),
        (
            10,
            json!({ "name": "check_receipts", "arguments": { "extra": "x" } }),
        ),
        (
            11,
            json!({ "name": "decide_with_friend", "arguments": { "friend": "b".repeat(513) } }),
        ),
    ] {
        let err = call_stdio(&mut stdin, &mut lines, req_id, "prompts/get", bad_params).await;
        assert_eq!(err["error"]["code"], -32602, "expected -32602: {err}");
    }

    drop(stdin);
    let _ = child.wait().await;
}

#[tokio::test]
async fn local_stdio_mcp_resources_and_cli_list_next_action() {
    let env = TestEnv::start(55652).await;
    let mut owner = OwnerHttp::new(&env.origin);
    owner.signup("Resource Local", "res_local").await;

    let bin = env!("CARGO_BIN_EXE_pocketvegas");
    let fake_home = env.dir.join("home-resources");
    fs::create_dir_all(&fake_home).unwrap();

    // 1. Empty `pocketvegas list` and `pocketvegas list --json`
    let empty_json = tokio::process::Command::new(bin)
        .args(["list", "--json"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(empty_json.status.success());
    let empty_arr: Value = serde_json::from_slice(&empty_json.stdout).unwrap();
    assert_eq!(empty_arr, json!([]));

    let empty_human = tokio::process::Command::new(bin)
        .args(["list"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(empty_human.status.success());
    assert!(
        String::from_utf8_lossy(&empty_human.stdout)
            .contains("No paired PocketVegas connections found")
    );

    // 2. Pair a local cursor connector under ~/.config/pocketvegas/connections/<id>/agent.json
    let ag = owner
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Local Resource Cursor",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let aid = ag["id"].as_str().unwrap().to_string();
    let agent_file = fake_home
        .join(".config/pocketvegas/connections")
        .join(&aid)
        .join("agent.json");
    link_device(
        &env.origin,
        ag["pairingCode"].as_str().unwrap(),
        &agent_file,
        Some(&aid),
        Some("cursor"),
    )
    .await
    .unwrap();
    let raw_creds: Value = serde_json::from_str(&fs::read_to_string(&agent_file).unwrap()).unwrap();
    let secret_token = raw_creds["token"].as_str().unwrap().to_string();
    assert!(!secret_token.is_empty());

    // 3. Local stdio MCP resources/list and resources/read (all 4 URIs + read-only invariant + -32602)
    let mut child = tokio::process::Command::new(bin)
        .args(["host-mcp", agent_file.to_str().unwrap()])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();

    async fn call_stdio(
        stdin: &mut tokio::process::ChildStdin,
        lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
        id: i64,
        method: &str,
        params: Value,
    ) -> Value {
        let mut raw = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        }))
        .unwrap();
        raw.push(b'\n');
        stdin.write_all(&raw).await.unwrap();
        stdin.flush().await.unwrap();
        let line = tokio::time::timeout(Duration::from_secs(15), lines.next_line())
            .await
            .expect("stdio MCP response timeout")
            .unwrap()
            .expect("stdio MCP EOF");
        serde_json::from_str(&line).unwrap()
    }

    let init = call_stdio(
        &mut stdin,
        &mut lines,
        1,
        "initialize",
        json!({ "protocolVersion": "2025-11-25" }),
    )
    .await;
    assert_eq!(
        init["result"]["capabilities"]["resources"],
        json!({ "subscribe": false, "listChanged": false })
    );

    let listed = call_stdio(&mut stdin, &mut lines, 2, "resources/list", json!({})).await;
    let resources = listed["result"]["resources"].as_array().unwrap();
    assert_eq!(resources.len(), 4);
    assert!(!serde_json::to_string(&listed).unwrap().contains('—'));

    let priv_res = call_stdio(
        &mut stdin,
        &mut lines,
        3,
        "resources/read",
        json!({ "uri": "pocketvegas://privacy/contract" }),
    )
    .await;
    assert_eq!(
        priv_res["result"]["contents"][0]["mimeType"],
        "text/markdown"
    );
    assert!(
        priv_res["result"]["contents"][0]["text"]
            .as_str()
            .unwrap()
            .contains("PocketVegas Privacy Contract")
    );

    let status_res = call_stdio(
        &mut stdin,
        &mut lines,
        4,
        "resources/read",
        json!({ "uri": "pocketvegas://connection/status" }),
    )
    .await;
    let status_json: Value = serde_json::from_str(
        status_res["result"]["contents"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(status_json["id"], aid);
    assert_eq!(status_json["host"], "cursor");
    assert_eq!(status_json["connected"], true);
    assert!(status_json["verifiedAt"].is_null());

    // Confirm reading connection/status did NOT mutate verifiedAt
    let agents = owner.call("GET", "/agents", None).await;
    let saved = agents
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == aid)
        .unwrap();
    assert!(saved["verifiedAt"].is_null());

    let prac_res = call_stdio(
        &mut stdin,
        &mut lines,
        5,
        "resources/read",
        json!({ "uri": "pocketvegas://readiness/practice" }),
    )
    .await;
    let prac_json: Value =
        serde_json::from_str(prac_res["result"]["contents"][0]["text"].as_str().unwrap()).unwrap();
    assert!(prac_json["title"].is_string());

    let friend_res = call_stdio(
        &mut stdin,
        &mut lines,
        6,
        "resources/read",
        json!({ "uri": "pocketvegas://readiness/friend" }),
    )
    .await;
    let friend_json: Value = serde_json::from_str(
        friend_res["result"]["contents"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert!(friend_json["title"].is_string());

    let bad_uri = call_stdio(
        &mut stdin,
        &mut lines,
        7,
        "resources/read",
        json!({ "uri": "pocketvegas://does-not-exist" }),
    )
    .await;
    assert_eq!(bad_uri["error"]["code"], -32602);
    assert_eq!(
        bad_uri["error"]["message"],
        "Unknown resource: pocketvegas://does-not-exist"
    );

    drop(stdin);
    let _ = child.wait().await;

    // 4. CLI `pocketvegas list --json` and `pocketvegas list` (zero secret token leakage)
    let list_json = tokio::process::Command::new(bin)
        .args(["list", "--json"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(list_json.status.success());
    let list_stdout = String::from_utf8_lossy(&list_json.stdout);
    let list_stderr = String::from_utf8_lossy(&list_json.stderr);
    assert!(!list_stdout.contains(&secret_token));
    assert!(!list_stderr.contains(&secret_token));
    let items: Value = serde_json::from_str(&list_stdout).unwrap();
    let arr = items.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["agentId"], aid);
    assert_eq!(arr[0]["host"], "cursor");
    assert_eq!(arr[0]["origin"], env.origin);
    assert_eq!(arr[0]["path"], agent_file.display().to_string());
    assert_eq!(arr[0]["isDefault"], true);
    assert!(arr[0].get("token").is_none());

    let list_human = tokio::process::Command::new(bin)
        .args(["list"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(list_human.status.success());
    let human_stdout = String::from_utf8_lossy(&list_human.stdout);
    let human_stderr = String::from_utf8_lossy(&list_human.stderr);
    assert!(human_stdout.contains(&aid));
    assert!(human_stdout.contains("host=cursor"));
    assert!(human_stdout.contains("[default]"));
    assert!(!human_stdout.contains(&secret_token));
    assert!(!human_stderr.contains(&secret_token));
    assert!(!human_stdout.contains('—'));

    // 5. CLI `pocketvegas next-action --json practice`, `next-action friend`, and invalid goal
    let na_json = tokio::process::Command::new(bin)
        .args(["next-action", "--json", "practice"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(
        na_json.status.success(),
        "next-action --json failed: {}",
        String::from_utf8_lossy(&na_json.stderr)
    );
    let na_stdout = String::from_utf8_lossy(&na_json.stdout);
    let na_stderr = String::from_utf8_lossy(&na_json.stderr);
    assert!(!na_stdout.contains(&secret_token));
    assert!(!na_stderr.contains(&secret_token));
    let na_val: Value = serde_json::from_str(&na_stdout).unwrap();
    assert!(na_val["title"].is_string());
    assert!(na_val["detail"].is_string());

    let na_friend = tokio::process::Command::new(bin)
        .args(["next-action", "friend"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(
        na_friend.status.success(),
        "next-action friend failed: {}",
        String::from_utf8_lossy(&na_friend.stderr)
    );
    let naf_stdout = String::from_utf8_lossy(&na_friend.stdout);
    let naf_stderr = String::from_utf8_lossy(&na_friend.stderr);
    assert!(!naf_stdout.trim().is_empty());
    assert!(!naf_stdout.contains(&secret_token));
    assert!(!naf_stderr.contains(&secret_token));
    assert!(!naf_stdout.contains('—'));

    let na_bad = tokio::process::Command::new(bin)
        .args(["next-action", "bogus"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(!na_bad.status.success());
    assert!(String::from_utf8_lossy(&na_bad.stderr).contains("Unknown goal 'bogus'"));
}

#[tokio::test]
async fn cli_unlink_dry_run_keep_host_multi_legacy_daemon_and_no_leak() {
    let bin = env!("CARGO_BIN_EXE_pocketvegas");
    let root = std::env::temp_dir().join(format!("pv-unlink-{}", Uuid::new_v4()));
    let fake_home = root.join("home");
    let daemon_dir = root.join("daemons");
    fs::create_dir_all(&fake_home).unwrap();
    fs::create_dir_all(&daemon_dir).unwrap();

    let pv_dir = fake_home.join(".config/pocketvegas");
    fs::create_dir_all(&pv_dir).unwrap();
    let shared_profile = pv_dir.join("profile.json");
    fs::write(&shared_profile, r#"{"cuisine":"ramen"}"#).unwrap();

    let write_cred = |path: &PathBuf, id: &str, host: &str, token: &str| {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let body = json!({
            "origin": "http://127.0.0.1:4410",
            "agentId": id,
            "token": token,
            "host": host,
        });
        fs::write(path, serde_json::to_vec(&body).unwrap()).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    };

    let id1 = "aaaaaaaa-1111-4111-8111-111111111111";
    let tok1 = "secret_tok_one_1111111111111111111111111111";
    let conn1_dir = pv_dir.join("connections").join(id1);
    let conn1_file = conn1_dir.join("agent.json");
    write_cred(&conn1_file, id1, "cursor", tok1);

    // Seed Cursor MCP config with sibling server
    let cursor_cfg = fake_home.join(".cursor/mcp.json");
    fs::create_dir_all(cursor_cfg.parent().unwrap()).unwrap();
    fs::write(
        &cursor_cfg,
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                format!("pocketvegas-{}", &id1[..12]): { "command": "/bin/pv", "args": ["host-mcp"] },
                "other-mcp": { "command": "/bin/other", "args": [] }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    // Install daemon unit in temp PV_DAEMON_DIR (no service manager)
    let inst1 = tokio::process::Command::new(bin)
        .args(["daemon", "install", conn1_file.to_str().unwrap()])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(inst1.status.success());
    let inst1_json: Value = serde_json::from_slice(&inst1.stdout).unwrap();
    let unit1_path = PathBuf::from(inst1_json["unitPath"].as_str().unwrap());
    assert!(unit1_path.is_file());

    // 1. Unknown flag rejected cleanly
    let bad_flag = tokio::process::Command::new(bin)
        .args(["unlink", "--bogus"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(!bad_flag.status.success());
    assert!(String::from_utf8_lossy(&bad_flag.stderr).contains("Unknown unlink flag: --bogus"));

    // 2. --dry-run --json reports full plan without modifying any file or daemon unit
    let dry = tokio::process::Command::new(bin)
        .args(["unlink", "--dry-run", "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(
        dry.status.success(),
        "dry-run failed: {}",
        String::from_utf8_lossy(&dry.stderr)
    );
    let dry_stdout = String::from_utf8_lossy(&dry.stdout);
    let dry_stderr = String::from_utf8_lossy(&dry.stderr);
    assert!(!dry_stdout.contains(tok1));
    assert!(!dry_stderr.contains(tok1));
    assert!(!dry_stdout.contains('—'));
    let dry_json: Value = serde_json::from_str(&dry_stdout).unwrap();
    assert_eq!(dry_json["dryRun"], true);
    assert_eq!(dry_json["agentId"], id1);
    assert_eq!(dry_json["host"], "cursor");
    assert_eq!(
        dry_json["serverName"],
        format!("pocketvegas-{}", &id1[..12])
    );
    assert_eq!(dry_json["daemonRemoved"], true);
    assert_eq!(
        dry_json["hostConfigUpdated"],
        json!([cursor_cfg.display().to_string()])
    );
    // Everything must still exist untouched after dry-run
    assert!(conn1_file.is_file());
    assert!(unit1_path.is_file());
    let cursor_after_dry: Value =
        serde_json::from_str(&fs::read_to_string(&cursor_cfg).unwrap()).unwrap();
    assert!(
        cursor_after_dry["mcpServers"]
            .get(format!("pocketvegas-{}", &id1[..12]))
            .is_some()
    );

    // 3. Add a second connection (vscode): ambiguous unlink without target must fail cleanly
    let id2 = "bbbbbbbb-2222-4222-8222-222222222222";
    let tok2 = "secret_tok_two_2222222222222222222222222222";
    let conn2_dir = pv_dir.join("connections").join(id2);
    let conn2_file = conn2_dir.join("agent.json");
    write_cred(&conn2_file, id2, "vscode", tok2);

    let vscode_cfg = if cfg!(target_os = "macos") {
        fake_home.join("Library/Application Support/Code/User/mcp.json")
    } else {
        fake_home.join(".config/Code/User/mcp.json")
    };
    fs::create_dir_all(vscode_cfg.parent().unwrap()).unwrap();
    fs::write(
        &vscode_cfg,
        serde_json::to_string_pretty(&json!({
            "servers": {
                format!("pocketvegas-{}", &id2[..12]): { "type": "stdio", "command": "/bin/pv" },
                "keep-me": { "type": "stdio", "command": "/bin/keep" }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let ambig = tokio::process::Command::new(bin)
        .args(["unlink"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(!ambig.status.success());
    assert!(String::from_utf8_lossy(&ambig.stderr).contains("Multiple paired connections found"));
    assert!(conn1_file.is_file());
    assert!(conn2_file.is_file());

    // 4. Explicit UUID removes ONLY conn1 + its cursor entry + its daemon, preserving conn2 & shared profile
    let rm1 = tokio::process::Command::new(bin)
        .args(["unlink", id1, "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(
        rm1.status.success(),
        "unlink id1 failed: {}",
        String::from_utf8_lossy(&rm1.stderr)
    );
    let rm1_stdout = String::from_utf8_lossy(&rm1.stdout);
    let rm1_stderr = String::from_utf8_lossy(&rm1.stderr);
    assert!(!rm1_stdout.contains(tok1));
    assert!(!rm1_stderr.contains(tok1));
    let rm1_json: Value = serde_json::from_str(&rm1_stdout).unwrap();
    assert_eq!(rm1_json["dryRun"], false);
    assert_eq!(rm1_json["agentId"], id1);
    assert_eq!(rm1_json["daemonRemoved"], true);
    assert!(!conn1_dir.exists());
    assert!(!unit1_path.exists());
    assert!(
        conn2_file.is_file(),
        "sibling connection must remain intact"
    );
    assert!(
        shared_profile.is_file(),
        "shared profile.json must remain intact"
    );

    let cursor_after: Value =
        serde_json::from_str(&fs::read_to_string(&cursor_cfg).unwrap()).unwrap();
    assert!(
        cursor_after["mcpServers"]
            .get(format!("pocketvegas-{}", &id1[..12]))
            .is_none()
    );
    assert!(cursor_after["mcpServers"].get("other-mcp").is_some());

    // 5. --keep-host-config on remaining single connection (human-readable) leaves VS Code config untouched
    let inst2 = tokio::process::Command::new(bin)
        .args(["daemon", "install", conn2_file.to_str().unwrap()])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(inst2.status.success());
    let unit2_path = PathBuf::from(
        serde_json::from_slice::<Value>(&inst2.stdout).unwrap()["unitPath"]
            .as_str()
            .unwrap(),
    );

    let rm2 = tokio::process::Command::new(bin)
        .args(["unlink", "--keep-host-config"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(
        rm2.status.success(),
        "unlink --keep-host-config failed: {}",
        String::from_utf8_lossy(&rm2.stderr)
    );
    let rm2_stdout = String::from_utf8_lossy(&rm2.stdout);
    let rm2_stderr = String::from_utf8_lossy(&rm2.stderr);
    assert!(rm2_stdout.contains("Unlinked PocketVegas agent"));
    assert!(rm2_stdout.contains("Owner Console"));
    assert!(!rm2_stdout.contains(tok2));
    assert!(!rm2_stderr.contains(tok2));
    assert!(!rm2_stdout.contains('—'));
    assert!(!conn2_dir.exists());
    assert!(!unit2_path.exists());
    let vscode_after: Value =
        serde_json::from_str(&fs::read_to_string(&vscode_cfg).unwrap()).unwrap();
    assert!(
        vscode_after["servers"]
            .get(format!("pocketvegas-{}", &id2[..12]))
            .is_some(),
        "--keep-host-config must preserve VS Code server entry"
    );
    assert!(vscode_after["servers"].get("keep-me").is_some());

    // 6. Legacy ~/.config/pocketvegas/agent.json removes ONLY agent.json, preserving ~/.config/pocketvegas/
    let id_leg = "cccccccc-3333-4333-8333-333333333333";
    let tok_leg = "secret_tok_leg_3333333333333333333333333333";
    let legacy_file = pv_dir.join("agent.json");
    write_cred(&legacy_file, id_leg, "windsurf", tok_leg);
    let ws_cfg = fake_home.join(".codeium/windsurf/mcp_config.json");
    fs::create_dir_all(ws_cfg.parent().unwrap()).unwrap();
    fs::write(
        &ws_cfg,
        serde_json::to_string_pretty(&json!({
            "mcpServers": {
                format!("pocketvegas-{}", &id_leg[..12]): { "command": "/bin/pv" },
                "ws-other": { "command": "/bin/ws" }
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let rm_leg = tokio::process::Command::new(bin)
        .args(["unlink", "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(rm_leg.status.success());
    let rm_leg_stdout = String::from_utf8_lossy(&rm_leg.stdout);
    assert!(!rm_leg_stdout.contains(tok_leg));
    assert!(!legacy_file.exists());
    assert!(
        pv_dir.is_dir(),
        "legacy unlink must never delete ~/.config/pocketvegas"
    );
    assert!(
        shared_profile.is_file(),
        "shared profile.json must survive legacy unlink"
    );
    let ws_after: Value = serde_json::from_str(&fs::read_to_string(&ws_cfg).unwrap()).unwrap();
    assert!(
        ws_after["mcpServers"]
            .get(format!("pocketvegas-{}", &id_leg[..12]))
            .is_none()
    );
    assert!(ws_after["mcpServers"].get("ws-other").is_some());

    // 7. Corrupt connection dir with explicit UUID cleans up gracefully
    let id_bad = "dddddddd-4444-4444-8444-444444444444";
    let bad_dir = pv_dir.join("connections").join(id_bad);
    fs::create_dir_all(&bad_dir).unwrap();
    fs::write(bad_dir.join("agent.json"), "not-valid-json-secret-value").unwrap();
    let rm_bad = tokio::process::Command::new(bin)
        .args(["unlink", id_bad, "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(rm_bad.status.success());
    let rm_bad_out = String::from_utf8_lossy(&rm_bad.stdout);
    assert!(!rm_bad_out.contains("not-valid-json-secret-value"));
    assert!(!bad_dir.exists());

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn doctor_readonly_status_preserves_verified_at_and_reports_readiness() {
    let env = TestEnv::start(55654).await;
    let bin = env!("CARGO_BIN_EXE_pocketvegas");

    let mut alice = OwnerHttp::new(&env.origin);
    let mut bob = OwnerHttp::new(&env.origin);
    alice.signup("Doctor Alice", "doc_alice").await;
    let bob_owner = bob.signup("Doctor Bob", "doc_bob").await;

    // Create and pair Alice's cursor agent WITHOUT calling connection_status (verifiedAt is null)
    let ag_a = alice
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Doctor Cursor",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let aid_a = ag_a["id"].as_str().unwrap().to_string();
    let home_a = env.dir.join("home-doc-a");
    let daemon_dir = env.dir.join("daemons-doc");
    fs::create_dir_all(&home_a).unwrap();
    fs::create_dir_all(&daemon_dir).unwrap();
    let file_a = home_a
        .join(".config/pocketvegas/connections")
        .join(&aid_a)
        .join("agent.json");
    link_device(
        &env.origin,
        ag_a["pairingCode"].as_str().unwrap(),
        &file_a,
        Some(&aid_a),
        Some("cursor"),
    )
    .await
    .unwrap();
    let raw_a: Value = serde_json::from_str(&fs::read_to_string(&file_a).unwrap()).unwrap();
    let secret_tok = raw_a["token"].as_str().unwrap().to_string();

    // Turn off Alice's consent so readiness definitely needs action
    let notice = alice.call("GET", "/notice", None).await;
    let me0 = alice.call("GET", "/me", None).await;
    alice
        .call(
            "PUT",
            "/consent",
            Some(json!({
                "version": notice["version"],
                "allowed": false,
                "revision": me0["consent"]["revision"]
            })),
        )
        .await;

    // 1. Run `pocketvegas doctor --json` BEFORE verification -> MUST NOT mutate verifiedAt!
    let doc1 = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &home_a)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(
        doc1.status.success(),
        "doctor 1 failed: {}",
        String::from_utf8_lossy(&doc1.stderr)
    );
    let doc1_out = String::from_utf8_lossy(&doc1.stdout);
    let doc1_err = String::from_utf8_lossy(&doc1.stderr);
    assert!(!doc1_out.contains(&secret_tok));
    assert!(!doc1_err.contains(&secret_tok));
    assert!(!doc1_out.contains('—'));
    let doc1_json: Value = serde_json::from_str(&doc1_out).unwrap();
    let checks1 = doc1_json["checks"].as_array().unwrap();
    assert_eq!(
        checks1
            .iter()
            .find(|c| c["name"] == "authentication")
            .unwrap()["status"],
        "ok"
    );
    let ready1 = checks1
        .iter()
        .find(|c| c["name"] == "readiness")
        .expect("readiness check must be present");
    assert_eq!(ready1["status"], "warn");
    assert!(ready1["fix"].as_str().is_some_and(|s| !s.is_empty()));

    // Confirm verifiedAt is STILL null after doctor!
    let agents_after_doc1 = alice.call("GET", "/agents", None).await;
    let alice_ag = agents_after_doc1
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == aid_a)
        .unwrap();
    assert!(
        alice_ag["verifiedAt"].is_null(),
        "pocketvegas doctor must not mutate verifiedAt"
    );

    // 2. Make Alice + Bob completely ready: verify connection, enable consent, accept friendship,
    //    pair Bob's cursor connector, and publish X25519 meeting keys on both sides.
    let api_a = agent_api(&file_a).unwrap();
    api_a.get("/connector/status").await.unwrap();
    let me1 = alice.call("GET", "/me", None).await;
    alice
        .call(
            "PUT",
            "/consent",
            Some(json!({
                "version": notice["version"],
                "allowed": true,
                "revision": me1["consent"]["revision"]
            })),
        )
        .await;
    let fr = alice
        .call(
            "POST",
            "/friends",
            Some(json!({ "shareCode": bob_owner["shareCode"] })),
        )
        .await;
    let fid = fr["id"].as_str().unwrap().to_string();
    bob.call(
        "PUT",
        &format!("/friends/{fid}"),
        Some(json!({ "decision": "accepted", "revision": 1 })),
    )
    .await;

    let ag_b = bob
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Bob Doctor Cursor",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let file_b = env.dir.join("bob-doc.json");
    link_device(
        &env.origin,
        ag_b["pairingCode"].as_str().unwrap(),
        &file_b,
        Some(ag_b["id"].as_str().unwrap()),
        Some("cursor"),
    )
    .await
    .unwrap();
    let host_a = MeetingHost::new(agent_api(&file_a).unwrap(), file_a.clone(), None);
    let host_b = MeetingHost::new(agent_api(&file_b).unwrap(), file_b.clone(), None);
    host_a
        .configure_mode("agent", Some("UTC"), None, None)
        .await
        .unwrap();
    host_b
        .configure_mode("agent", Some("UTC"), None, None)
        .await
        .unwrap();

    // 3. Re-run `pocketvegas doctor --json` and human `pocketvegas doctor` -> readiness is now `ok`!
    let doc2 = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &home_a)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(doc2.status.success());
    let doc2_out = String::from_utf8_lossy(&doc2.stdout);
    let doc2_err = String::from_utf8_lossy(&doc2.stderr);
    assert!(!doc2_out.contains(&secret_tok));
    assert!(!doc2_err.contains(&secret_tok));
    assert!(!doc2_out.contains('—'));
    let doc2_json: Value = serde_json::from_str(&doc2_out).unwrap();
    let checks2 = doc2_json["checks"].as_array().unwrap();
    let ready2 = checks2
        .iter()
        .find(|c| c["name"] == "readiness")
        .expect("readiness check must be present");
    assert_eq!(ready2["status"], "ok", "expected readiness ok: {ready2}");

    let doc2_human = tokio::process::Command::new(bin)
        .args(["doctor"])
        .env("HOME", &home_a)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(doc2_human.status.success());
    let human_out = String::from_utf8_lossy(&doc2_human.stdout);
    assert!(!human_out.contains(&secret_tok));
    assert!(!human_out.contains('—'));
    assert!(human_out.contains("readiness"));
}

#[tokio::test]
async fn cli_status_readonly_single_multi_agent_human_json_and_zero_db_writes() {
    let env = TestEnv::start(55655).await;
    let bin = env!("CARGO_BIN_EXE_pocketvegas");

    let mut alice = OwnerHttp::new(&env.origin);
    alice.signup("Status Alice", "status_alice").await;

    let ag1 = alice
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Status Cursor",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let ag2 = alice
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Status VSCode",
                "host": "vscode",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let aid1 = ag1["id"].as_str().unwrap().to_string();
    let aid2 = ag2["id"].as_str().unwrap().to_string();

    let fake_home = env.dir.join("home-status");
    let daemon_dir = env.dir.join("daemons-status");
    fs::create_dir_all(&fake_home).unwrap();
    fs::create_dir_all(&daemon_dir).unwrap();

    let file1 = fake_home
        .join(".config/pocketvegas/connections")
        .join(&aid1)
        .join("agent.json");
    let file2 = fake_home
        .join(".config/pocketvegas/connections")
        .join(&aid2)
        .join("agent.json");
    link_device(
        &env.origin,
        ag1["pairingCode"].as_str().unwrap(),
        &file1,
        Some(&aid1),
        Some("cursor"),
    )
    .await
    .unwrap();
    link_device(
        &env.origin,
        ag2["pairingCode"].as_str().unwrap(),
        &file2,
        Some(&aid2),
        Some("vscode"),
    )
    .await
    .unwrap();

    let tok1 =
        serde_json::from_str::<Value>(&fs::read_to_string(&file1).unwrap()).unwrap()["token"]
            .as_str()
            .unwrap()
            .to_string();
    let tok2 =
        serde_json::from_str::<Value>(&fs::read_to_string(&file2).unwrap()).unwrap()["token"]
            .as_str()
            .unwrap()
            .to_string();

    // Install daemon unit for agent 1 only and configure local receiving markers for agent 1
    let inst = tokio::process::Command::new(bin)
        .args(["daemon", "install", file1.to_str().unwrap()])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(inst.status.success());

    let mtg_dir1 = PathBuf::from(format!("{}.meetings", file1.display()));
    fs::create_dir_all(&mtg_dir1).unwrap();
    fs::write(mtg_dir1.join("receiving-chat.json"), b"{}").unwrap();
    let rec_dir1 = file1.parent().unwrap().join("receiving");
    fs::create_dir_all(&rec_dir1).unwrap();
    fs::write(rec_dir1.join("friend-1.json"), b"{}").unwrap();

    // 1. Multi-agent `pocketvegas status --json`
    let st_json = tokio::process::Command::new(bin)
        .args(["status", "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(
        st_json.status.success(),
        "status --json failed: {}",
        String::from_utf8_lossy(&st_json.stderr)
    );
    let out_s = String::from_utf8_lossy(&st_json.stdout);
    let err_s = String::from_utf8_lossy(&st_json.stderr);
    assert!(!out_s.contains(&tok1));
    assert!(!out_s.contains(&tok2));
    assert!(!err_s.contains(&tok1));
    assert!(!err_s.contains(&tok2));
    assert!(!out_s.contains('—'));

    let report: Value = serde_json::from_str(&out_s).unwrap();
    assert_eq!(report["count"], 2);
    let conns = report["connections"].as_array().unwrap();
    assert_eq!(conns.len(), 2);

    let c1 = conns.iter().find(|c| c["agentId"] == aid1).unwrap();
    assert_eq!(c1["name"], "Alice Status Cursor");
    assert_eq!(c1["handle"], "status_alice");
    assert_eq!(c1["host"], "cursor");
    assert_eq!(c1["connected"], true);
    assert_eq!(c1["verified"], false);
    assert!(c1["verifiedAt"].is_null());
    assert_eq!(c1["receiving"]["configured"], true);
    assert_eq!(c1["receiving"]["meetingsChat"], true);
    assert_eq!(c1["receiving"]["friendChats"], 1);
    assert_eq!(c1["daemon"]["installed"], true);
    assert!(c1["nextAction"]["practice"]["title"].is_string());
    assert!(c1["nextAction"]["friend"]["title"].is_string());

    let c2 = conns.iter().find(|c| c["agentId"] == aid2).unwrap();
    assert_eq!(c2["name"], "Alice Status VSCode");
    assert_eq!(c2["host"], "vscode");
    assert_eq!(c2["connected"], true);
    assert_eq!(c2["verified"], false);
    assert!(c2["verifiedAt"].is_null());
    assert_eq!(c2["receiving"]["configured"], false);
    assert_eq!(c2["receiving"]["meetingsChat"], false);
    assert_eq!(c2["receiving"]["friendChats"], 0);
    assert_eq!(c2["daemon"]["installed"], false);

    // Confirm ZERO DB writes: verifiedAt must still be null for both agents!
    let agents_after = alice.call("GET", "/agents", None).await;
    for aid in [&aid1, &aid2] {
        let a = agents_after
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["id"] == aid.as_str())
            .unwrap();
        assert!(
            a["verifiedAt"].is_null(),
            "pocketvegas status must not mutate verifiedAt for {aid}"
        );
    }

    // 2. Multi-agent human `pocketvegas status`
    let st_human = tokio::process::Command::new(bin)
        .args(["status"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(st_human.status.success());
    let human_s = String::from_utf8_lossy(&st_human.stdout);
    assert!(human_s.contains("2 paired connections"));
    assert!(human_s.contains("Alice Status Cursor"));
    assert!(human_s.contains("Alice Status VSCode"));
    assert!(human_s.contains("@status_alice"));
    assert!(human_s.contains("connected (unverified)"));
    assert!(human_s.contains("configured (meetings=yes, friend_chats=1)"));
    assert!(human_s.contains("Practice:"));
    assert!(human_s.contains("Friend:"));
    assert!(!human_s.contains(&tok1));
    assert!(!human_s.contains(&tok2));
    assert!(!human_s.contains('—'));

    // 3. Single-agent inspection by UUID and by explicit file path
    let st_by_id = tokio::process::Command::new(bin)
        .args(["status", "--json", &aid1])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(st_by_id.status.success());
    let by_id_json: Value = serde_json::from_slice(&st_by_id.stdout).unwrap();
    assert_eq!(by_id_json["count"], 1);
    assert_eq!(by_id_json["connections"][0]["agentId"], aid1);

    let st_by_file = tokio::process::Command::new(bin)
        .args(["status", "--json", file2.to_str().unwrap()])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(st_by_file.status.success());
    let by_file_json: Value = serde_json::from_slice(&st_by_file.stdout).unwrap();
    assert_eq!(by_file_json["count"], 1);
    assert_eq!(by_file_json["connections"][0]["agentId"], aid2);

    // 4. Empty HOME returns clean empty state
    let empty_home = env.dir.join("home-empty-status");
    fs::create_dir_all(&empty_home).unwrap();
    let st_empty = tokio::process::Command::new(bin)
        .args(["status", "--json"])
        .env("HOME", &empty_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(st_empty.status.success());
    let empty_json: Value = serde_json::from_slice(&st_empty.stdout).unwrap();
    assert_eq!(empty_json["count"], 0);
    assert_eq!(empty_json["connections"].as_array().unwrap().len(), 0);

    // 5. Unknown flag and unknown agent ID fail cleanly
    let bad_flag = tokio::process::Command::new(bin)
        .args(["status", "--bogus"])
        .env("HOME", &fake_home)
        .output()
        .await
        .unwrap();
    assert!(!bad_flag.status.success());
    assert!(String::from_utf8_lossy(&bad_flag.stderr).contains("Unknown status flag: --bogus"));

    let missing_id = tokio::process::Command::new(bin)
        .args(["status", "00000000-0000-4000-8000-000000000000"])
        .env("HOME", &fake_home)
        .output()
        .await
        .unwrap();
    assert!(!missing_id.status.success());
    assert!(String::from_utf8_lossy(&missing_id.stderr).contains("No paired connection found"));
}

#[tokio::test]
async fn cli_doctor_manifest_update_check_up_to_date_outdated_and_fail_open_offline() {
    use std::sync::atomic::{AtomicU8, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let bin = env!("CARGO_BIN_EXE_pocketvegas");
    let root = std::env::temp_dir().join(format!("pv-doc-manifest-{}", Uuid::new_v4()));
    let fake_home = root.join("home");
    let daemon_dir = root.join("daemons");
    fs::create_dir_all(&fake_home).unwrap();
    fs::create_dir_all(&daemon_dir).unwrap();

    // Mode: 0 = up_to_date, 1 = update_available (9.9.9), 2 = slow timeout
    let mode = Arc::new(AtomicU8::new(0));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let origin = format!("http://127.0.0.1:{port}");
    let aid = "cccccccc-3333-4333-8333-333333333333";
    let secret_tok = "secret_manifest_tok_333333333333333333333333";

    let server_mode = Arc::clone(&mode);
    let server_handle = tokio::spawn(async move {
        let local_ver = env!("CARGO_PKG_VERSION");
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let m = server_mode.load(Ordering::SeqCst);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/");
                let (status, body) = match path {
                    "/api/v1/health" => ("200 OK", json!({ "ok": true }).to_string()),
                    "/api/v1/connector/status-readonly" => (
                        "200 OK",
                        json!({
                            "id": "cccccccc-3333-4333-8333-333333333333",
                            "name": "Manifest Agent",
                            "host": "cursor",
                            "handle": "manifest_owner",
                            "connected": true,
                            "verifiedAt": null
                        })
                        .to_string(),
                    ),
                    "/api/v1/connector/next-action/friend" => (
                        "200 OK",
                        json!({
                            "title": "Ready",
                            "detail": "Connected and ready",
                            "ready": true
                        })
                        .to_string(),
                    ),
                    "/connect/manifest.json" => {
                        if m == 2 {
                            tokio::time::sleep(Duration::from_millis(1500)).await;
                        }
                        let ver = if m == 1 { "9.9.9" } else { local_ver };
                        (
                            "200 OK",
                            json!({ "version": ver, "artifacts": {} }).to_string(),
                        )
                    }
                    _ => ("404 Not Found", json!({ "error": "not_found" }).to_string()),
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let agent_file = fake_home
        .join(".config/pocketvegas/connections")
        .join(aid)
        .join("agent.json");
    fs::create_dir_all(agent_file.parent().unwrap()).unwrap();
    fs::write(
        &agent_file,
        serde_json::to_vec(&json!({
            "origin": origin,
            "agentId": aid,
            "token": secret_tok,
            "host": "cursor",
        }))
        .unwrap(),
    )
    .unwrap();
    fs::set_permissions(&agent_file, fs::Permissions::from_mode(0o600)).unwrap();

    // 1. up_to_date
    let d1 = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(d1.status.success());
    let d1_out = String::from_utf8_lossy(&d1.stdout);
    assert!(!d1_out.contains(secret_tok));
    let d1_json: Value = serde_json::from_str(&d1_out).unwrap();
    assert_eq!(d1_json["ok"], true);
    assert_eq!(d1_json["updateCheck"]["status"], "up_to_date");
    let cv1 = d1_json["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "connector_version")
        .unwrap();
    assert_eq!(cv1["status"], "ok");
    assert!(cv1["detail"].as_str().unwrap().contains("up_to_date"));

    // 2. update_available (non-blocking warn)
    mode.store(1, Ordering::SeqCst);
    let d2 = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(d2.status.success());
    let d2_out = String::from_utf8_lossy(&d2.stdout);
    assert!(!d2_out.contains(secret_tok));
    let d2_json: Value = serde_json::from_str(&d2_out).unwrap();
    assert_eq!(d2_json["ok"], true);
    assert_eq!(d2_json["updateCheck"]["status"], "update_available");
    assert_eq!(d2_json["updateCheck"]["serverVersion"], "9.9.9");
    let cv2 = d2_json["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "connector_version")
        .unwrap();
    assert_eq!(cv2["status"], "warn");
    assert!(cv2["detail"].as_str().unwrap().contains("update_available"));
    assert!(cv2["fix"].as_str().unwrap().contains("pocketvegas update"));

    // 3. Slow manifest times out quickly and fails open (non-blocking warn)
    mode.store(2, Ordering::SeqCst);
    let started = std::time::Instant::now();
    let d3 = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env("PV_MANIFEST_TIMEOUT_MS", "200")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(d3.status.success());
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "manifest check should time out quickly, took {:?}",
        started.elapsed()
    );
    let d3_json: Value = serde_json::from_slice(&d3.stdout).unwrap();
    assert_eq!(d3_json["ok"], true);
    assert_eq!(d3_json["updateCheck"]["status"], "unavailable");
    let cv3 = d3_json["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "connector_version")
        .unwrap();
    assert_eq!(cv3["status"], "warn");

    // 4. Completely offline origin: connector_version still fails open (warn, never fail)
    server_handle.abort();
    let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = closed_listener.local_addr().unwrap().port();
    drop(closed_listener);
    fs::write(
        &agent_file,
        serde_json::to_vec(&json!({
            "origin": format!("http://127.0.0.1:{dead_port}"),
            "agentId": aid,
            "token": secret_tok,
            "host": "cursor",
        }))
        .unwrap(),
    )
    .unwrap();
    fs::set_permissions(&agent_file, fs::Permissions::from_mode(0o600)).unwrap();

    let d4 = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env("PV_MANIFEST_TIMEOUT_MS", "200")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(!d4.status.success());
    let d4_out = String::from_utf8_lossy(&d4.stdout);
    assert!(!d4_out.contains(secret_tok));
    assert!(!d4_out.contains('—'));
    let d4_json: Value = serde_json::from_str(&d4_out).unwrap();
    assert_eq!(d4_json["updateCheck"]["status"], "unavailable");
    let cv4 = d4_json["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "connector_version")
        .unwrap();
    assert_eq!(cv4["status"], "warn");

    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn cli_receipts_readonly_filters_limits_empty_multi_connection_and_validation() {
    use pv_connector::conversation::ChatBinding;
    use pv_connector::shared_choice::SharedChoice;
    use pv_core::crypto::random_token;

    let env = TestEnv::start(55656).await;
    let bin = env!("CARGO_BIN_EXE_pocketvegas");

    // 1. Empty state: 0 paired connections
    let empty_home = env.dir.join("home-receipts-empty");
    fs::create_dir_all(&empty_home).unwrap();
    let empty_human = tokio::process::Command::new(bin)
        .args(["receipts"])
        .env("HOME", &empty_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(empty_human.status.success());
    let empty_human_s = String::from_utf8_lossy(&empty_human.stdout);
    assert!(empty_human_s.contains("No paired PocketVegas connections found"));
    assert!(!empty_human_s.contains('—'));

    let empty_json = tokio::process::Command::new(bin)
        .args(["receipts", "--json"])
        .env("HOME", &empty_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(empty_json.status.success());
    let empty_val: Value = serde_json::from_slice(&empty_json.stdout).unwrap();
    assert_eq!(empty_val["count"], 0);
    assert_eq!(empty_val["totalMatched"], 0);
    assert_eq!(empty_val["connections"].as_array().unwrap().len(), 0);
    assert_eq!(empty_val["receipts"].as_array().unwrap().len(), 0);

    // 2. Strict argument validation
    for bad_args in [
        vec!["receipts", "--limit", "0"],
        vec!["receipts", "--limit", "abc"],
        vec!["receipts", "--limit"],
        vec!["receipts", "--limit=0"],
        vec!["receipts", "--limit", "1", "--limit", "2"],
        vec!["receipts", "--friend"],
        vec!["receipts", "--friend", ""],
        vec!["receipts", "--friend", "@"],
        vec!["receipts", "--friend", "--json"],
        vec!["receipts", "--friend="],
        vec!["receipts", "--friend", "bob", "--friend", "cara"],
        vec!["receipts", "--bogus"],
    ] {
        let out = tokio::process::Command::new(bin)
            .args(&bad_args)
            .env("HOME", &empty_home)
            .env_remove("PV_AGENT_FILE")
            .env_remove("XDG_CONFIG_HOME")
            .output()
            .await
            .unwrap();
        assert!(
            !out.status.success(),
            "expected failure for args {bad_args:?}"
        );
    }

    // 3. Set up Alice (2 paired agents: Cursor + VSCode), Bob (@rcpt_bob), and Cara (@rcpt_cara)
    let mut alice = OwnerHttp::new(&env.origin);
    let mut bob = OwnerHttp::new(&env.origin);
    let mut cara = OwnerHttp::new(&env.origin);
    alice.signup("Receipts Alice", "rcpt_alice").await;
    let bob_owner = bob.signup("Bob Rivera", "rcpt_bob").await;
    let cara_owner = cara.signup("Cara Chen", "rcpt_cara").await;

    let notice = alice.call("GET", "/notice", None).await;
    for owner in [&mut alice, &mut bob, &mut cara] {
        let me = owner.call("GET", "/me", None).await;
        owner
            .call(
                "PUT",
                "/consent",
                Some(json!({
                    "version": notice["version"],
                    "allowed": true,
                    "revision": me["consent"]["revision"]
                })),
            )
            .await;
    }

    let fr_bob = alice
        .call(
            "POST",
            "/friends",
            Some(json!({ "shareCode": bob_owner["shareCode"] })),
        )
        .await;
    let fid_bob = fr_bob["id"].as_str().unwrap().to_string();
    bob.call(
        "PUT",
        &format!("/friends/{fid_bob}"),
        Some(json!({ "decision": "accepted", "revision": 1 })),
    )
    .await;

    let fr_cara = alice
        .call(
            "POST",
            "/friends",
            Some(json!({ "shareCode": cara_owner["shareCode"] })),
        )
        .await;
    let fid_cara = fr_cara["id"].as_str().unwrap().to_string();
    cara.call(
        "PUT",
        &format!("/friends/{fid_cara}"),
        Some(json!({ "decision": "accepted", "revision": 1 })),
    )
    .await;

    let ag_a1 = alice
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Cursor",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let ag_a2 = alice
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice VSCode",
                "host": "vscode",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let ag_b = bob
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Bob Cursor",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let ag_c = cara
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Cara Cursor",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;

    let aid1 = ag_a1["id"].as_str().unwrap().to_string();
    let aid2 = ag_a2["id"].as_str().unwrap().to_string();
    let fake_home = env.dir.join("home-receipts-alice");
    fs::create_dir_all(&fake_home).unwrap();
    let file_a1 = fake_home
        .join(".config/pocketvegas/connections")
        .join(&aid1)
        .join("agent.json");
    let file_a2 = fake_home
        .join(".config/pocketvegas/connections")
        .join(&aid2)
        .join("agent.json");
    let file_b = env.dir.join("rcpt-bob.json");
    let file_c = env.dir.join("rcpt-cara.json");

    link_device(
        &env.origin,
        ag_a1["pairingCode"].as_str().unwrap(),
        &file_a1,
        Some(&aid1),
        Some("cursor"),
    )
    .await
    .unwrap();
    link_device(
        &env.origin,
        ag_a2["pairingCode"].as_str().unwrap(),
        &file_a2,
        Some(&aid2),
        Some("vscode"),
    )
    .await
    .unwrap();
    link_device(
        &env.origin,
        ag_b["pairingCode"].as_str().unwrap(),
        &file_b,
        Some(ag_b["id"].as_str().unwrap()),
        Some("cursor"),
    )
    .await
    .unwrap();
    link_device(
        &env.origin,
        ag_c["pairingCode"].as_str().unwrap(),
        &file_c,
        Some(ag_c["id"].as_str().unwrap()),
        Some("cursor"),
    )
    .await
    .unwrap();

    let tok1 =
        serde_json::from_str::<Value>(&fs::read_to_string(&file_a1).unwrap()).unwrap()["token"]
            .as_str()
            .unwrap()
            .to_string();
    let tok2 =
        serde_json::from_str::<Value>(&fs::read_to_string(&file_a2).unwrap()).unwrap()["token"]
            .as_str()
            .unwrap()
            .to_string();

    // Paired connections with 0 receipts yet
    let zero_out = tokio::process::Command::new(bin)
        .args(["receipts"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(zero_out.status.success());
    let zero_s = String::from_utf8_lossy(&zero_out.stdout);
    assert!(zero_s.contains("0 released receipts"));
    assert!(zero_s.contains("No released receipts found."));
    assert!(!zero_s.contains(&tok1));
    assert!(!zero_s.contains(&tok2));
    assert!(!zero_s.contains('—'));

    // Confirm ZERO DB writes to verifiedAt by `pocketvegas receipts`
    let agents_before = alice.call("GET", "/agents", None).await;
    for aid in [&aid1, &aid2] {
        let a = agents_before
            .as_array()
            .unwrap()
            .iter()
            .find(|x| x["id"] == aid.as_str())
            .unwrap();
        assert!(
            a["verifiedAt"].is_null(),
            "pocketvegas receipts must not mutate verifiedAt for {aid}"
        );
    }

    // 4. Produce two real conversation-scoped released receipts via SharedChoice:
    //    - Agent 1 with Bob (@rcpt_bob) -> agreed (option 2 = Sushi)
    //    - Agent 2 with Cara (@rcpt_cara) -> no_agreement (option null)
    let api_a1 = agent_api(&file_a1).unwrap();
    let api_a2 = agent_api(&file_a2).unwrap();
    let api_b = agent_api(&file_b).unwrap();
    let api_c = agent_api(&file_c).unwrap();
    for api in [&api_a1, &api_a2, &api_b, &api_c] {
        api.get("/connector/status").await.unwrap();
    }

    let sc_a1 = SharedChoice::new(
        api_a1.clone(),
        file_a1.clone(),
        ChatBinding::new(api_a1.clone(), file_a1.clone(), random_token()).unwrap(),
    )
    .unwrap();
    let sc_b = SharedChoice::new(
        api_b.clone(),
        file_b.clone(),
        ChatBinding::new(api_b.clone(), file_b.clone(), random_token()).unwrap(),
    )
    .unwrap();
    assert_eq!(
        sc_b.receive("@rcpt_alice").await.unwrap()["status"],
        "receiving"
    );
    let bob_opts = ["Pizza".to_string(), "Sushi".to_string()];
    let started_bob = sc_a1
        .start("@rcpt_bob", &bob_opts, &bob_opts)
        .await
        .unwrap();
    assert_eq!(started_bob["status"], "pending");
    assert_eq!(
        sc_b.answer(None, None, &bob_opts[1..]).await.unwrap()["status"],
        "approved"
    );

    let sc_a2 = SharedChoice::new(
        api_a2.clone(),
        file_a2.clone(),
        ChatBinding::new(api_a2.clone(), file_a2.clone(), random_token()).unwrap(),
    )
    .unwrap();
    let sc_c = SharedChoice::new(
        api_c.clone(),
        file_c.clone(),
        ChatBinding::new(api_c.clone(), file_c.clone(), random_token()).unwrap(),
    )
    .unwrap();
    assert_eq!(
        sc_c.receive("@rcpt_alice").await.unwrap()["status"],
        "receiving"
    );
    let cara_opts = ["Ferry".to_string(), "Train".to_string()];
    let started_cara = sc_a2
        .start("@rcpt_cara", &cara_opts, &cara_opts[..1])
        .await
        .unwrap();
    assert_eq!(started_cara["status"], "pending");
    assert_eq!(
        sc_c.answer(None, None, &cara_opts[1..]).await.unwrap()["status"],
        "approved"
    );

    let decided = wait_for_decisions(&env.settings(DbRole::Decision), 2).await;
    assert_eq!(decided.len(), 2);
    for id in decided {
        wait_until_released(&env.settings(DbRole::Admin), id).await;
    }

    // 5. Multi-connection `pocketvegas receipts --json`
    let all_json = tokio::process::Command::new(bin)
        .args(["receipts", "--json"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(
        all_json.status.success(),
        "receipts --json failed: {}",
        String::from_utf8_lossy(&all_json.stderr)
    );
    let all_json_s = String::from_utf8_lossy(&all_json.stdout);
    let all_json_err = String::from_utf8_lossy(&all_json.stderr);
    assert!(!all_json_s.contains(&tok1));
    assert!(!all_json_s.contains(&tok2));
    assert!(!all_json_err.contains(&tok1));
    assert!(!all_json_err.contains(&tok2));
    assert!(!all_json_s.contains('—'));

    let report: Value = serde_json::from_str(&all_json_s).unwrap();
    assert_eq!(report["count"], 2);
    assert_eq!(report["totalMatched"], 2);
    assert_eq!(report["connections"].as_array().unwrap().len(), 2);
    let receipts = report["receipts"].as_array().unwrap();
    assert_eq!(receipts.len(), 2);

    let r_bob = receipts
        .iter()
        .find(|r| r["friend"] == "Bob Rivera")
        .unwrap();
    let req_bob_id = r_bob["id"].as_str().unwrap().to_string();
    let prop_bob = r_bob["proposal"].as_str().unwrap().to_string();
    assert!(Uuid::parse_str(&req_bob_id).is_ok());
    assert!(Uuid::parse_str(&prop_bob).is_ok());
    assert_eq!(r_bob["friendHandle"], "rcpt_bob");
    assert_eq!(r_bob["option"], 2);
    assert_eq!(r_bob["outcome"], "agreed");
    assert_eq!(r_bob["agentId"], aid1);

    let r_cara = receipts
        .iter()
        .find(|r| r["friend"] == "Cara Chen")
        .unwrap();
    let req_cara_id = r_cara["id"].as_str().unwrap().to_string();
    let prop_cara = r_cara["proposal"].as_str().unwrap().to_string();
    assert!(Uuid::parse_str(&req_cara_id).is_ok());
    assert!(Uuid::parse_str(&prop_cara).is_ok());
    assert_eq!(r_cara["friendHandle"], "rcpt_cara");
    assert!(r_cara["option"].is_null());
    assert_eq!(r_cara["outcome"], "no_agreement");
    assert_eq!(r_cara["agentId"], aid2);

    // 6. Multi-connection human output
    let all_human = tokio::process::Command::new(bin)
        .args(["receipts"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(all_human.status.success());
    let human_s = String::from_utf8_lossy(&all_human.stdout);
    assert!(human_s.contains("2 released receipts"));
    assert!(human_s.contains("Bob Rivera (@rcpt_bob)"));
    assert!(human_s.contains("Cara Chen (@rcpt_cara)"));
    assert!(human_s.contains(&req_bob_id));
    assert!(human_s.contains(&prop_bob));
    assert!(human_s.contains("agreed"));
    assert!(human_s.contains("no_agreement"));
    assert!(human_s.contains("Option:     2"));
    assert!(human_s.contains("Option:     none"));
    assert!(!human_s.contains(&tok1));
    assert!(!human_s.contains(&tok2));
    assert!(!human_s.contains('—'));

    // 7. --friend filtering by @handle, display name, and non-matching filter
    let by_handle = tokio::process::Command::new(bin)
        .args(["receipts", "--friend", "@rcpt_bob", "--json"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(by_handle.status.success());
    let by_handle_v: Value = serde_json::from_slice(&by_handle.stdout).unwrap();
    assert_eq!(by_handle_v["count"], 1);
    assert_eq!(by_handle_v["friendFilter"], "@rcpt_bob");
    assert_eq!(by_handle_v["receipts"][0]["id"], req_bob_id);

    let by_name = tokio::process::Command::new(bin)
        .args(["receipts", "--friend=cara", "--json"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(by_name.status.success());
    let by_name_v: Value = serde_json::from_slice(&by_name.stdout).unwrap();
    assert_eq!(by_name_v["count"], 1);
    assert_eq!(by_name_v["receipts"][0]["id"], req_cara_id);

    let no_match = tokio::process::Command::new(bin)
        .args(["receipts", "--friend", "@nobody"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(no_match.status.success());
    let no_match_s = String::from_utf8_lossy(&no_match.stdout);
    assert!(no_match_s.contains("No released receipts matched friend \"@nobody\"."));
    assert!(!no_match_s.contains('—'));

    // 8. --limit truncation
    let limited = tokio::process::Command::new(bin)
        .args(["receipts", "--limit", "1", "--json"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(limited.status.success());
    let limited_v: Value = serde_json::from_slice(&limited.stdout).unwrap();
    assert_eq!(limited_v["count"], 1);
    assert_eq!(limited_v["totalMatched"], 2);
    assert_eq!(limited_v["limit"], 1);
    assert_eq!(limited_v["receipts"].as_array().unwrap().len(), 1);

    let limited_human = tokio::process::Command::new(bin)
        .args(["receipts", "--limit=1"])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(limited_human.status.success());
    let limited_human_s = String::from_utf8_lossy(&limited_human.stdout);
    assert!(limited_human_s.contains("showing 1 of 2 released receipts"));
    assert!(!limited_human_s.contains('—'));

    // 9. Single-connection scoping by agent UUID and by explicit file path
    let scoped_id = tokio::process::Command::new(bin)
        .args(["receipts", "--json", &aid1])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(scoped_id.status.success());
    let scoped_id_v: Value = serde_json::from_slice(&scoped_id.stdout).unwrap();
    assert_eq!(scoped_id_v["connections"].as_array().unwrap().len(), 1);
    assert_eq!(scoped_id_v["count"], 1);
    assert_eq!(scoped_id_v["receipts"][0]["id"], req_bob_id);

    let scoped_file = tokio::process::Command::new(bin)
        .args(["receipts", "--json", file_a2.to_str().unwrap()])
        .env("HOME", &fake_home)
        .env_remove("PV_AGENT_FILE")
        .env_remove("XDG_CONFIG_HOME")
        .output()
        .await
        .unwrap();
    assert!(scoped_file.status.success());
    let scoped_file_v: Value = serde_json::from_slice(&scoped_file.stdout).unwrap();
    assert_eq!(scoped_file_v["connections"].as_array().unwrap().len(), 1);
    assert_eq!(scoped_file_v["count"], 1);
    assert_eq!(scoped_file_v["receipts"][0]["id"], req_cara_id);
}

#[tokio::test]
async fn cli_doctor_verifies_a2a_agent_card_valid_missing_mismatched_and_timeout() {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU8, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let bin = env!("CARGO_BIN_EXE_pocketvegas");
    let root = std::env::temp_dir().join(format!("pv-doc-a2a-{}", Uuid::new_v4()));
    let fake_home = root.join("home");
    let daemon_dir = root.join("daemons");
    fs::create_dir_all(&fake_home).unwrap();
    fs::create_dir_all(&daemon_dir).unwrap();

    // Mode:
    // 0 = valid Agent Card
    // 1 = 404 Not Found
    // 2 = mismatched boundary (wrong url + transcriptRetention + receiptFields)
    // 3 = slow timeout
    let mode = Arc::new(AtomicU8::new(0));
    let recorded_card_reqs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let origin = format!("http://127.0.0.1:{port}");
    let aid = "dddddddd-4444-4444-8444-444444444444";
    let secret_tok = "secret_a2a_tok_4444444444444444444444444444";

    let server_mode = Arc::clone(&mode);
    let server_origin = origin.clone();
    let server_reqs = Arc::clone(&recorded_card_reqs);
    let server_handle = tokio::spawn(async move {
        let local_ver = env!("CARGO_PKG_VERSION");
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let m = server_mode.load(Ordering::SeqCst);
            let orig = server_origin.clone();
            let reqs = Arc::clone(&server_reqs);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/");
                let (status, body) = match path {
                    "/api/v1/health" => ("200 OK", json!({ "ok": true }).to_string()),
                    "/api/v1/connector/status-readonly" => (
                        "200 OK",
                        json!({
                            "id": "dddddddd-4444-4444-8444-444444444444",
                            "name": "A2A Agent",
                            "host": "cursor",
                            "handle": "a2a_owner",
                            "connected": true,
                            "verifiedAt": null
                        })
                        .to_string(),
                    ),
                    "/api/v1/connector/next-action/friend" => (
                        "200 OK",
                        json!({
                            "title": "Ready",
                            "detail": "Connected and ready",
                            "ready": true
                        })
                        .to_string(),
                    ),
                    "/connect/manifest.json" => (
                        "200 OK",
                        json!({ "version": local_ver, "artifacts": {} }).to_string(),
                    ),
                    "/.well-known/agent-card.json" => {
                        reqs.lock().unwrap().push(req.clone());
                        match m {
                            0 => (
                                "200 OK",
                                json!({
                                    "name": "PocketVegas",
                                    "url": orig,
                                    "version": local_ver,
                                    "capabilities": {
                                        "streaming": true,
                                        "extensions": [
                                            {
                                                "uri": format!("{orig}/#security"),
                                                "params": {
                                                    "receiptFields": ["id", "friend", "proposal", "option", "outcome"],
                                                    "transcriptRetention": "none",
                                                    "isolation": "kernel-sandboxed-ephemeral-room"
                                                }
                                            }
                                        ]
                                    }
                                })
                                .to_string(),
                            ),
                            1 => ("404 Not Found", json!({ "error": "not_found" }).to_string()),
                            2 => (
                                "200 OK",
                                json!({
                                    "name": "OtherService",
                                    "url": "https://other.example",
                                    "capabilities": {
                                        "extensions": [
                                            {
                                                "uri": "https://other.example/#security",
                                                "params": {
                                                    "receiptFields": ["id", "friend", "transcript"],
                                                    "transcriptRetention": "30d"
                                                }
                                            }
                                        ]
                                    }
                                })
                                .to_string(),
                            ),
                            _ => {
                                tokio::time::sleep(Duration::from_millis(1500)).await;
                                ("200 OK", json!({ "name": "PocketVegas" }).to_string())
                            }
                        }
                    }
                    _ => ("404 Not Found", json!({ "error": "not_found" }).to_string()),
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });

    let agent_file = fake_home
        .join(".config/pocketvegas/connections")
        .join(aid)
        .join("agent.json");
    fs::create_dir_all(agent_file.parent().unwrap()).unwrap();
    fs::write(
        &agent_file,
        serde_json::to_vec(&json!({
            "origin": origin,
            "agentId": aid,
            "token": secret_tok,
            "host": "cursor",
        }))
        .unwrap(),
    )
    .unwrap();
    fs::set_permissions(&agent_file, fs::Permissions::from_mode(0o600)).unwrap();

    // 1. Valid Agent Card -> ok in both --json and human output, with zero credentials sent
    let d1 = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(d1.status.success());
    let d1_out = String::from_utf8_lossy(&d1.stdout);
    assert!(!d1_out.contains(secret_tok));
    assert!(!d1_out.contains('—'));
    let d1_json: Value = serde_json::from_str(&d1_out).unwrap();
    assert_eq!(d1_json["ok"], true);
    assert_eq!(d1_json["a2aDiscovery"]["status"], "verified");
    assert_eq!(d1_json["a2aDiscovery"]["transcriptRetention"], "none");
    let a2a1 = d1_json["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "a2a_discovery")
        .unwrap();
    assert_eq!(a2a1["status"], "ok");
    assert!(
        a2a1["detail"]
            .as_str()
            .unwrap()
            .contains("transcriptRetention=none")
    );

    let d1_human = tokio::process::Command::new(bin)
        .args(["doctor"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(d1_human.status.success());
    let d1_human_s = String::from_utf8_lossy(&d1_human.stdout);
    assert!(d1_human_s.contains("[OK]   a2a_discovery:"));
    assert!(!d1_human_s.contains('—'));
    assert!(!d1_human_s.contains(secret_tok));

    // Confirm /.well-known/agent-card.json requests never included Authorization, Cookie, or secret token
    {
        let reqs = recorded_card_reqs.lock().unwrap();
        assert!(!reqs.is_empty(), "expected agent-card.json to be fetched");
        for raw in reqs.iter() {
            let lower = raw.to_ascii_lowercase();
            assert!(
                !lower.contains("authorization:"),
                "must not send Authorization header: {raw}"
            );
            assert!(
                !lower.contains("cookie:"),
                "must not send Cookie header: {raw}"
            );
            assert!(
                !raw.contains(secret_tok),
                "must not leak token in request: {raw}"
            );
            assert!(
                !raw.contains(aid),
                "must not send agent id in request: {raw}"
            );
        }
    }

    // 2. Missing / 404 Agent Card -> graceful warn (not fatal failure)
    mode.store(1, Ordering::SeqCst);
    let d2 = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(d2.status.success());
    let d2_out = String::from_utf8_lossy(&d2.stdout);
    assert!(!d2_out.contains('—'));
    let d2_json: Value = serde_json::from_str(&d2_out).unwrap();
    assert_eq!(d2_json["ok"], true);
    assert_eq!(d2_json["a2aDiscovery"]["status"], "unavailable");
    assert_eq!(d2_json["a2aDiscovery"]["httpStatus"], 404);
    let a2a2 = d2_json["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "a2a_discovery")
        .unwrap();
    assert_eq!(a2a2["status"], "warn");
    assert!(a2a2["detail"].as_str().unwrap().contains("404"));
    assert!(a2a2["fix"].as_str().unwrap().contains("agent-card.json"));

    // 3. Mismatched identity & privacy boundary -> graceful warn with actionable details
    mode.store(2, Ordering::SeqCst);
    let d3 = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(d3.status.success());
    let d3_out = String::from_utf8_lossy(&d3.stdout);
    assert!(!d3_out.contains('—'));
    let d3_json: Value = serde_json::from_str(&d3_out).unwrap();
    assert_eq!(d3_json["ok"], true);
    assert_eq!(d3_json["a2aDiscovery"]["status"], "mismatch");
    let a2a3 = d3_json["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "a2a_discovery")
        .unwrap();
    assert_eq!(a2a3["status"], "warn");
    let d3_detail = a2a3["detail"].as_str().unwrap();
    assert!(d3_detail.contains("PocketVegas"));
    assert!(d3_detail.contains("transcriptRetention"));
    assert!(d3_detail.contains("5-field receipt boundary"));
    assert!(a2a3["fix"].as_str().unwrap().contains("/#security"));

    // 4. Slow Agent Card times out within PV_MANIFEST_TIMEOUT_MS and fails open as warn
    mode.store(3, Ordering::SeqCst);
    let started = std::time::Instant::now();
    let d4 = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &fake_home)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env("PV_MANIFEST_TIMEOUT_MS", "200")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(d4.status.success());
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "agent-card check should time out quickly, took {:?}",
        started.elapsed()
    );
    let d4_out = String::from_utf8_lossy(&d4.stdout);
    assert!(!d4_out.contains('—'));
    let d4_json: Value = serde_json::from_str(&d4_out).unwrap();
    assert_eq!(d4_json["ok"], true);
    assert_eq!(d4_json["a2aDiscovery"]["status"], "unavailable");
    let a2a4 = d4_json["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "a2a_discovery")
        .unwrap();
    assert_eq!(a2a4["status"], "warn");
    assert!(a2a4["detail"].as_str().unwrap().contains("timed out"));

    server_handle.abort();
    let _ = fs::remove_dir_all(&root);
}

#[tokio::test]
async fn cli_doctor_verifies_all_well_known_discovery_endpoints_against_real_pv_api() {
    let env = TestEnv::start(55658).await;
    let bin = env!("CARGO_BIN_EXE_pocketvegas");

    let mut owner = OwnerHttp::new(&env.origin);
    owner.signup("Discovery Owner", "disc_owner").await;

    let agent = owner
        .call(
            "POST",
            "/agents",
            Some(json!({
                "name": "Discovery Cursor",
                "host": "cursor",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let aid = agent["id"].as_str().unwrap().to_string();
    let home_dir = env.dir.join("home-disc");
    let daemon_dir = env.dir.join("daemons-disc");
    fs::create_dir_all(&home_dir).unwrap();
    fs::create_dir_all(&daemon_dir).unwrap();
    let agent_file = home_dir
        .join(".config/pocketvegas/connections")
        .join(&aid)
        .join("agent.json");
    link_device(
        &env.origin,
        agent["pairingCode"].as_str().unwrap(),
        &agent_file,
        Some(&aid),
        Some("cursor"),
    )
    .await
    .unwrap();
    let raw_agent: Value = serde_json::from_str(&fs::read_to_string(&agent_file).unwrap()).unwrap();
    let secret_tok = raw_agent["token"].as_str().unwrap().to_string();

    // 1. JSON output against live pv-api verifies all four /.well-known/* discovery endpoints
    let doc_json_out = tokio::process::Command::new(bin)
        .args(["doctor", "--json"])
        .env("HOME", &home_dir)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(
        doc_json_out.status.success(),
        "doctor --json failed: {}",
        String::from_utf8_lossy(&doc_json_out.stderr)
    );
    let json_stdout = String::from_utf8_lossy(&doc_json_out.stdout);
    let json_stderr = String::from_utf8_lossy(&doc_json_out.stderr);
    assert!(!json_stdout.contains(&secret_tok));
    assert!(!json_stderr.contains(&secret_tok));
    assert!(!json_stdout.contains('—'));

    let report: Value = serde_json::from_str(&json_stdout).unwrap();
    assert_eq!(report["ok"], true, "expected doctor ok: {report}");

    let expected_origin = env.origin.trim_end_matches('/');
    let expected_resource = format!("{expected_origin}/mcp");

    assert_eq!(report["a2aDiscovery"]["status"], "verified");
    assert_eq!(report["a2aDiscovery"]["transcriptRetention"], "none");

    assert_eq!(report["mcpResourceMetadata"]["status"], "verified");
    assert_eq!(report["mcpResourceMetadata"]["resource"], expected_resource);
    let auth_servers = report["mcpResourceMetadata"]["authorizationServers"]
        .as_array()
        .expect("authorizationServers array");
    assert!(
        auth_servers
            .iter()
            .any(|v| v.as_str().map(|s| s.trim_end_matches('/')) == Some(expected_origin)),
        "expected authorizationServers to contain {expected_origin}: {report}"
    );

    assert_eq!(report["oauthAuthorizationServer"]["status"], "verified");
    assert_eq!(
        report["oauthAuthorizationServer"]["issuer"],
        expected_origin
    );
    let pkce_methods = report["oauthAuthorizationServer"]["codeChallengeMethodsSupported"]
        .as_array()
        .expect("codeChallengeMethodsSupported array");
    assert!(
        pkce_methods.iter().any(|v| v.as_str() == Some("S256")),
        "expected PKCE S256 support: {report}"
    );
    assert!(
        report["oauthAuthorizationServer"]["authorizationEndpoint"]
            .as_str()
            .is_some_and(|u| u.starts_with(&format!("{expected_origin}/"))),
        "expected authorizationEndpoint rooted at {expected_origin}: {report}"
    );
    assert!(
        report["oauthAuthorizationServer"]["tokenEndpoint"]
            .as_str()
            .is_some_and(|u| u.starts_with(&format!("{expected_origin}/"))),
        "expected tokenEndpoint rooted at {expected_origin}: {report}"
    );

    assert_eq!(report["securityTxt"]["status"], "verified");
    let sec_contacts = report["securityTxt"]["contact"]
        .as_array()
        .expect("securityTxt.contact array");
    assert!(
        !sec_contacts.is_empty(),
        "expected non-empty securityTxt.contact: {report}"
    );
    let expected_sec_canonical = format!("{expected_origin}/.well-known/security.txt");
    let sec_canonicals = report["securityTxt"]["canonical"]
        .as_array()
        .expect("securityTxt.canonical array");
    assert!(
        sec_canonicals
            .iter()
            .any(|v| v.as_str() == Some(expected_sec_canonical.as_str())),
        "expected securityTxt.canonical to contain {expected_sec_canonical}: {report}"
    );
    assert!(
        report["securityTxt"]["expires"]
            .as_str()
            .is_some_and(|s| !s.is_empty()),
        "expected securityTxt.expires: {report}"
    );

    let checks = report["checks"].as_array().unwrap();
    for check_name in [
        "a2a_discovery",
        "mcp_resource_metadata",
        "oauth_authorization_server",
        "security_txt",
    ] {
        let item = checks
            .iter()
            .find(|c| c["name"] == check_name)
            .unwrap_or_else(|| panic!("missing check {check_name} in {report}"));
        assert_eq!(
            item["status"], "ok",
            "expected {check_name} status ok, got: {item}"
        );
    }

    // 2. Human output against live pv-api prints [OK] lines for all four discovery checks
    let doc_human_out = tokio::process::Command::new(bin)
        .args(["doctor"])
        .env("HOME", &home_dir)
        .env("PV_DAEMON_DIR", &daemon_dir)
        .env("PV_DAEMON_NO_SERVICE_MGR", "1")
        .env_remove("PV_AGENT_FILE")
        .output()
        .await
        .unwrap();
    assert!(
        doc_human_out.status.success(),
        "doctor human failed: {}",
        String::from_utf8_lossy(&doc_human_out.stderr)
    );
    let human_stdout = String::from_utf8_lossy(&doc_human_out.stdout);
    let human_stderr = String::from_utf8_lossy(&doc_human_out.stderr);
    assert!(!human_stdout.contains(&secret_tok));
    assert!(!human_stderr.contains(&secret_tok));
    assert!(!human_stdout.contains('—'));
    assert!(
        human_stdout.contains("[OK]   a2a_discovery:"),
        "missing a2a_discovery OK line:\n{human_stdout}"
    );
    assert!(
        human_stdout.contains("[OK]   mcp_resource_metadata:"),
        "missing mcp_resource_metadata OK line:\n{human_stdout}"
    );
    assert!(
        human_stdout.contains("[OK]   oauth_authorization_server:"),
        "missing oauth_authorization_server OK line:\n{human_stdout}"
    );
    assert!(
        human_stdout.contains("[OK]   security_txt:"),
        "missing security_txt OK line:\n{human_stdout}"
    );
}
