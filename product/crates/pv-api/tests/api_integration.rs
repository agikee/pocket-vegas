use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pv_api::dots::DotsClientRegistry;
use pv_api::email_verification::EmailVerificationConfig;
use pv_api::google_login::GoogleProvider;
use pv_api::resend::{MailFuture, MailMessage, MailOutcome, Mailer};
use pv_api::server::{router_tcp, router_tunnel};
use pv_api::state::{AppMode, AppState};
use pv_core::crypto::{
    MeetingKeyPair, MeetingSlot, SealedMeetingPayload, SlotBinding, random_token, seal_slot,
    sha256_b64url,
};
use pv_core::model_provider::{Notice, OPENAI_PROVIDER};
use pv_core::types::ReleaseTiming;
use pv_db::{DbRole, DbSettings, product_root, verify_role};
use pv_room::gateway::HttpModelGateway;
use pv_room::supervisor::{RunRoomOptions, run_next_room};
use pv_room::worker::decide_due;
use reqwest::Client;
use serde_json::{Value, json};
use tokio::net::{TcpListener, UnixListener};
use tokio::sync::{Notify, Semaphore, watch};
use tokio::time::Instant;
use uuid::Uuid;

struct MockMailer {
    sent: Mutex<Vec<MailMessage>>,
    notify: Notify,
}

impl MockMailer {
    fn new() -> Self {
        Self {
            sent: Mutex::new(vec![]),
            notify: Notify::new(),
        }
    }
    fn extract_token(msg: &MailMessage) -> String {
        msg.text
            .split('/')
            .next_back()
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap()
            .to_string()
    }
    fn last_token(&self) -> String {
        let list = self.sent.lock().unwrap();
        let msg = list.last().expect("at least one email sent");
        Self::extract_token(msg)
    }
    async fn wait_for_token_matching(&self, needle: &str) -> String {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let notified = self.notify.notified();
            if let Some(tok) = {
                let list = self.sent.lock().unwrap();
                list.iter()
                    .rev()
                    .find(|m| m.text.contains(needle))
                    .map(Self::extract_token)
            } {
                return tok;
            }
            tokio::time::timeout_at(deadline, notified)
                .await
                .unwrap_or_else(|_| panic!("timed out waiting for email matching {needle}"));
        }
    }
}

impl Mailer for MockMailer {
    fn send<'a>(&'a self, msg: &'a MailMessage) -> MailFuture<'a> {
        let cloned = msg.clone();
        self.sent.lock().unwrap().push(cloned);
        self.notify.notify_waiters();
        Box::pin(async { MailOutcome::Accepted })
    }
}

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

async fn wait_for_released_get(client: &mut ApiClient, path: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let (st, val) = client.raw("GET", path, None).await;
        if st == 200 {
            return val;
        }
        assert!(
            st == 404 && Instant::now() < deadline,
            "GET {path} failed while waiting for release ({st}): {val}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn wait_for_sse_listener(admin_settings: &DbSettings) {
    let pool = admin_settings.build_pool().unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let db = pool.get().await.unwrap();
        let ready: bool = db
            .query_one(
                "SELECT EXISTS(SELECT 1 FROM pg_stat_activity \
                 WHERE application_name = 'pv-api-events' \
                   AND state = 'idle' \
                   AND query ILIKE '%LISTEN pv_owner_events%')",
                &[],
            )
            .await
            .unwrap()
            .get(0);
        if ready {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for pv-api-events LISTEN connection"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn read_sse_until(resp: &mut reqwest::Response, buf: &mut String, needle: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !buf.contains(needle) {
        let chunk = tokio::time::timeout_at(deadline, resp.chunk())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for SSE containing {needle}; buf={buf}"))
            .unwrap()
            .unwrap_or_else(|| panic!("SSE stream ended before receiving {needle}; buf={buf}"));
        buf.push_str(&String::from_utf8_lossy(&chunk));
    }
}

struct TestEnv {
    dir: PathBuf,
    port: u16,
    root: PathBuf,
    origin: String,
    mailer: Arc<MockMailer>,
    shutdown_tx: watch::Sender<bool>,
}

impl TestEnv {
    async fn start(pg_port: u16, mode: AppMode, with_email: bool, require_invite: bool) -> Self {
        Self::start_with_google(pg_port, mode, with_email, require_invite, false).await
    }

    async fn start_with_google(
        pg_port: u16,
        mode: AppMode,
        with_email: bool,
        require_invite: bool,
        with_google: bool,
    ) -> Self {
        let root = product_root();
        let short = &Uuid::new_v4().simple().to_string()[..8];
        let dir = PathBuf::from(format!("/tmp/pv-api-{short}"));
        fs::create_dir_all(&dir).unwrap();
        let up = Command::new("python3")
            .args(["bin/local-db.py", "up"])
            .current_dir(&root)
            .env("PV_STATE_DIR", &dir)
            .env("PV_DB_PORT", pg_port.to_string())
            .output()
            .unwrap();
        assert!(up.status.success(), "local-db up failed");

        let admin_settings =
            DbSettings::for_socket(dir.join("socket"), pg_port, DbRole::Admin, "pocketvegas");
        pv_admin::migrate::run_migrate(&admin_settings, &root.join("db/migrations"))
            .await
            .expect("migrate");

        let api_settings =
            DbSettings::for_socket(dir.join("socket"), pg_port, DbRole::Api, "pocketvegas");
        let pool = api_settings.build_pool().unwrap();
        verify_role(&pool, DbRole::Api).await.unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let site = AppState::validate_origin(&origin).unwrap();
        let origin_host = AppState::host_header_for_url(&site);

        let mailer = Arc::new(MockMailer::new());
        let inv_req = mode == AppMode::Onboarding || require_invite;
        let email = if with_email {
            EmailVerificationConfig::from_settings(
                &origin,
                mode.as_str(),
                inv_req,
                Some("test-resend-key-1234567890"),
                Some("noreply@example.invalid"),
                true,
                100,
                Some(mailer.clone()),
            )
            .unwrap()
            .map(Arc::new)
        } else {
            None
        };

        let events = pv_api::events::OwnerEventHub::new();
        let state = Arc::new(AppState {
            pool,
            origin: origin.clone(),
            origin_host,
            mode,
            invitation_required: inv_req,
            model_provider: OPENAI_PROVIDER,
            notice: Notice::for_provider(OPENAI_PROVIDER),
            timing: ReleaseTiming {
                intake_seconds: 300.0,
                decision_seconds: 2.0,
                release_seconds: 2.2,
            },
            dots_plugin_url: None,
            dots_registry: Arc::new(DotsClientRegistry::default()),
            google: if with_google {
                GoogleProvider::new(
                    Some("test-google-client-id"),
                    Some("test-google-client-secret"),
                    None,
                    None,
                )
                .map(Arc::new)
            } else {
                None
            },
            email,
            operator_token: Some("0123456789abcdef0123456789abcdef".to_string()),
            hash_semaphore: Arc::new(Semaphore::new(2)),
            previous_readiness: AtomicBool::new(false),
            had_readiness_sample: AtomicBool::new(false),
            next_login_prune_ms: AtomicU64::new(0),
            product_root: root.clone(),
            connect_dir: dir.join("connect"),
            web_dir: dir.join("web"),
            events: events.clone(),
        });

        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        events.spawn_listener(
            DbSettings::for_socket(dir.join("socket"), pg_port, DbRole::Api, "pocketvegas"),
            shutdown_rx.clone(),
        );
        let app = router_tcp(state);
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.changed().await;
            })
            .await;
        });

        Self {
            dir,
            port: pg_port,
            root,
            origin,
            mailer,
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

struct ApiClient {
    origin: String,
    http: Client,
    cookie: Option<String>,
    bearer: Option<String>,
}

impl ApiClient {
    fn new(origin: &str, bearer: Option<String>) -> Self {
        Self {
            origin: origin.to_string(),
            http: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap(),
            cookie: None,
            bearer,
        }
    }

    async fn raw(&mut self, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
        let url = format!("{}/api/v1{path}", self.origin);
        let mut req = self
            .http
            .request(method.parse().unwrap(), url)
            .header("Origin", &self.origin);
        if let Some(ref b) = self.bearer {
            req = req.header("Authorization", format!("Bearer {b}"));
        }
        if let Some(ref c) = self.cookie {
            req = req.header("Cookie", c);
        }
        if let Some(v) = body {
            req = req.json(&v);
        }
        let resp = req.send().await.unwrap();
        let status = resp.status().as_u16();
        for hv in resp.headers().get_all("set-cookie") {
            if let Ok(s) = hv.to_str() {
                let first = s.split(';').next().unwrap_or("");
                if first.starts_with("pv_dev=") || first.starts_with("__Host-pv=") {
                    if first.ends_with('=') {
                        self.cookie = None;
                    } else {
                        self.cookie = Some(first.to_string());
                    }
                }
            }
        }
        let val: Value = resp.json().await.unwrap_or(Value::Null);
        (status, val)
    }

    async fn ok(&mut self, method: &str, path: &str, body: Option<Value>) -> Value {
        let (st, val) = self.raw(method, path, body).await;
        assert_eq!(st, 200, "{method} {path} failed ({st}): {val}");
        val
    }

    async fn signup(&mut self, name: &str, handle: &str) -> Value {
        let n = self.ok("GET", "/notice", None).await;
        let email = format!("{}@example.invalid", Uuid::new_v4());
        self.ok(
            "POST",
            "/signup",
            Some(json!({
                "name": name,
                "email": email,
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

#[tokio::test]
async fn end_to_end_decisions_meetings_practice_and_hosted_oauth() {
    let env = TestEnv::start(55483, AppMode::Full, false, false).await;
    let mut a = ApiClient::new(&env.origin, None);
    let mut b = ApiClient::new(&env.origin, None);
    let mut c = ApiClient::new(&env.origin, None);

    let owner_a = a.signup("Aster", "aster_1").await;
    let owner_b = b.signup("Robin", "robin_1").await;
    let _owner_c = c.signup("Outsider", "outsider_1").await;

    // Handle rename & retired handle protection
    let renamed = a
        .ok(
            "PUT",
            "/me/handle",
            Some(json!({ "previousHandle": "aster_1", "handle": "aster_2" })),
        )
        .await;
    assert_eq!(renamed["handle"], "aster_2");
    let (st_taken, err_taken) = c
        .raw(
            "PUT",
            "/me/handle",
            Some(json!({ "previousHandle": "outsider_1", "handle": "aster_1" })),
        )
        .await;
    assert_eq!(st_taken, 409);
    assert_eq!(err_taken["error"], "handle_taken");

    // Friendship + directional grant
    let f = a
        .ok("POST", "/friends", Some(json!({ "handle": "@robin_1" })))
        .await;
    let fid = f["id"].as_str().unwrap().to_string();
    b.ok(
        "PUT",
        &format!("/friends/{fid}"),
        Some(json!({ "decision": "accepted", "revision": 1, "invite": true })),
    )
    .await;

    // Pair Codex for A and Claude Code for B
    let ag_a = a
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Aster Codex",
                "host": "codex",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let ag_b = b
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Robin Claude",
                "host": "claude-code",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;

    let mut anon = ApiClient::new(&env.origin, None);
    let pair_a = anon
        .ok(
            "POST",
            "/pair",
            Some(json!({ "code": ag_a["pairingCode"], "agentId": ag_a["id"], "host": "codex" })),
        )
        .await;
    let pair_b = anon
        .ok(
            "POST",
            "/pair",
            Some(json!({ "code": ag_b["pairingCode"], "agentId": ag_b["id"], "host": "claude-code" })),
        )
        .await;
    let mut agent_a = ApiClient::new(&env.origin, Some(pair_a["token"].as_str().unwrap().into()));
    let mut agent_b = ApiClient::new(&env.origin, Some(pair_b["token"].as_str().unwrap().into()));

    let status_a = agent_a.ok("GET", "/connector/status", None).await;
    assert_eq!(status_a["handle"], "aster_2");
    b.ok(
        "PUT",
        "/me/incoming-agent",
        Some(json!({ "agentId": ag_b["id"] })),
    )
    .await;

    // Conversation-scoped decision flow
    let prop = Uuid::new_v4();
    let bind_a = random_token();
    let bind_b = random_token();
    let started = agent_a
        .ok(
            "POST",
            "/connector/conversations/start",
            Some(json!({
                "kind": "request",
                "binding": bind_a,
                "input": {
                    "key": Uuid::new_v4(),
                    "friend": fid,
                    "proposal": prop,
                    "optionCount": 3,
                    "accepted": [2, 3],
                }
            })),
        )
        .await;
    let req_id = started["id"].as_str().unwrap().to_string();
    let mut room_a = ApiClient::new(&env.origin, Some(started["token"].as_str().unwrap().into()));

    let inbox_b = agent_b
        .ok("GET", "/connector/conversations/inbox", None)
        .await;
    assert_eq!(inbox_b.as_array().unwrap().len(), 1);
    let recv_b = agent_b
        .ok(
            "POST",
            "/connector/conversations/receive",
            Some(json!({ "id": req_id, "binding": bind_b, "kind": "request" })),
        )
        .await;
    let mut room_b = ApiClient::new(&env.origin, Some(recv_b["token"].as_str().unwrap().into()));
    room_b
        .ok(
            "PUT",
            &format!("/requests/{req_id}/approval"),
            Some(json!({ "decision": "approve", "revision": 1, "accepted": [1, 2] })),
        )
        .await;

    // Wait for cutoff & release, decide via pv-room decision worker
    let decided = wait_for_decisions(&env.settings(DbRole::Decision), 1).await;
    assert_eq!(decided.len(), 1);

    let ra = wait_for_released_get(&mut room_a, &format!("/receipts/{req_id}")).await;
    let rb = wait_for_released_get(&mut room_b, &format!("/receipts/{req_id}")).await;
    assert_eq!(ra["option"], 2);
    assert_eq!(ra["outcome"], "agreed");
    assert_eq!(ra["friend"], "Robin");
    assert_eq!(rb["friend"], "Aster");
    assert_eq!(ra["proposal"], prop.to_string());

    // Outsider cannot read receipt
    let (st_out, _) = c.raw("GET", &format!("/receipts/{req_id}"), None).await;
    assert_eq!(st_out, 404);

    // Practice partner run + pv-room practice processor
    let prac = agent_a
        .ok(
            "POST",
            "/connector/practice",
            Some(json!({ "binding": random_token(), "key": Uuid::new_v4() })),
        )
        .await;
    let prac_id = prac["id"].as_str().unwrap().to_string();
    let gw = Arc::new(HttpModelGateway::new(OPENAI_PROVIDER, None).unwrap());
    let (_sd_tx, sd_rx) = watch::channel(false);
    let m = run_next_room(
        &env.settings(DbRole::Room),
        &RunRoomOptions {
            provider: gw,
            model_provider: OPENAI_PROVIDER,
            practice_only: true,
            guest_bin: None,
            shutdown: sd_rx,
        },
    )
    .await
    .unwrap()
    .expect("practice room claimed");
    assert_eq!(m.reason, "completed");
    assert_eq!(m.turns, 4);
    assert!(!prac_id.is_empty());

    // Meeting E2E slot routing + dinner search rejection of booking
    let kp_b = MeetingKeyPair::generate();
    agent_b
        .ok(
            "PUT",
            "/meetings/key",
            Some(json!({ "publicKey": kp_b.public_key })),
        )
        .await;
    let route = agent_a
        .ok("GET", &format!("/meetings/route/{fid}"), None)
        .await;
    let mkey = Uuid::new_v4();
    let slot = SealedMeetingPayload::Multi {
        slots: vec![
            MeetingSlot {
                start: "2026-12-01T02:00:00.000Z".into(),
                duration_minutes: 60,
            },
            MeetingSlot {
                start: "2026-12-01T03:00:00.000Z".into(),
                duration_minutes: 60,
            },
        ],
    };
    let sealed = seal_slot(
        &slot,
        route["publicKey"].as_str().unwrap(),
        &SlotBinding {
            proposal: mkey.to_string(),
            friend: fid.clone(),
            recipient_agent: route["recipientAgent"].as_str().unwrap().to_string(),
        },
    )
    .unwrap();
    let dm = agent_a
        .ok(
            "POST",
            "/connector/conversations/start",
            Some(json!({
                "kind": "meeting",
                "binding": random_token(),
                "input": {
                    "key": mkey,
                    "friend": fid,
                    "recipientAgent": route["recipientAgent"],
                    "routeVersion": route["routeVersion"],
                    "envelope": sealed,
                    "timeOptions": 2,
                    "accepted": [1, 2]
                }
            })),
        )
        .await;
    let mut dm_sender = ApiClient::new(&env.origin, Some(dm["token"].as_str().unwrap().into()));
    let (st_book, err_book) = dm_sender
        .raw(
            "POST",
            &format!("/meetings/{}/book", dm["id"].as_str().unwrap()),
            Some(json!({})),
        )
        .await;
    assert_eq!(st_book, 409);
    assert_eq!(err_book["error"], "time_search_only");

    // Hosted Dots OAuth2 + PKCE + stateless POST /mcp
    let dots = a
        .ok(
            "POST",
            "/agents",
            Some(json!({ "name": "Aster Dot", "host": "dots", "scopes": ["friends"] })),
        )
        .await;
    let verifier = random_token();
    let challenge = sha256_b64url(&verifier);
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    // Verify GET /oauth/authorize uses Referrer-Policy: same-origin, cross-site POST is rejected,
    // and Safari/WebKit Origin: null + Sec-Fetch-Site: same-origin is accepted.
    let auth_get = http
        .get(format!("{}/oauth/authorize", env.origin))
        .query(&[
            ("client_id", "pocketvegas-dots"),
            (
                "redirect_uri",
                "https://chatgpt.com/connector_platform_oauth_redirect",
            ),
            ("response_type", "code"),
            ("code_challenge_method", "S256"),
            ("code_challenge", &challenge),
            ("resource", &format!("{}/mcp", env.origin)),
            ("state", "xyz123"),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(auth_get.status().as_u16(), 200);
    assert_eq!(
        auth_get
            .headers()
            .get("referrer-policy")
            .and_then(|v| v.to_str().ok()),
        Some("same-origin")
    );

    let cross_site_auth = http
        .post(format!("{}/oauth/authorize", env.origin))
        .header("Origin", "null")
        .header("Sec-Fetch-Site", "cross-site")
        .form(&[
            ("client_id", "pocketvegas-dots"),
            (
                "redirect_uri",
                "https://chatgpt.com/connector_platform_oauth_redirect",
            ),
            ("response_type", "code"),
            ("code_challenge_method", "S256"),
            ("code_challenge", &challenge),
            ("resource", &format!("{}/mcp", env.origin)),
            ("state", "xyz123"),
            ("pair", dots["pairingCode"].as_str().unwrap()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(cross_site_auth.status().as_u16(), 403);

    let auth_resp = http
        .post(format!("{}/oauth/authorize", env.origin))
        .header("Origin", "null")
        .header("Sec-Fetch-Site", "same-origin")
        .form(&[
            ("client_id", "pocketvegas-dots"),
            (
                "redirect_uri",
                "https://chatgpt.com/connector_platform_oauth_redirect",
            ),
            ("response_type", "code"),
            ("code_challenge_method", "S256"),
            ("code_challenge", &challenge),
            ("resource", &format!("{}/mcp", env.origin)),
            ("state", "xyz123"),
            ("pair", dots["pairingCode"].as_str().unwrap()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(auth_resp.status().as_u16(), 303);
    let loc = auth_resp
        .headers()
        .get("location")
        .unwrap()
        .to_str()
        .unwrap();
    let parsed_loc = url::Url::parse(loc).unwrap();
    let code = parsed_loc
        .query_pairs()
        .find(|(k, _)| k == "code")
        .unwrap()
        .1
        .into_owned();
    let tok_resp: Value = http
        .post(format!("{}/oauth/token", env.origin))
        .form(&[
            ("grant_type", "authorization_code"),
            ("client_id", "pocketvegas-dots"),
            (
                "redirect_uri",
                "https://chatgpt.com/connector_platform_oauth_redirect",
            ),
            ("resource", &format!("{}/mcp", env.origin)),
            ("code", &code),
            ("code_verifier", &verifier),
        ])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let access_tok = tok_resp["access_token"].as_str().unwrap();
    let bad_origin_mcp = http
        .post(format!("{}/mcp", env.origin))
        .header("Origin", "https://evil.example")
        .header("Authorization", format!("Bearer {access_tok}"))
        .json(&json!({ "jsonrpc": "2.0", "id": 0, "method": "ping" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_origin_mcp.status().as_u16(), 403);

    let mcp_resp: Value = http
        .post(format!("{}/mcp", env.origin))
        .header("Origin", "https://chatgpt.com")
        .header("Authorization", format!("Bearer {access_tok}"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "connection_status", "arguments": {} }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let status_text = mcp_resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(status_text.contains("Aster Dot"));
    assert!(status_text.contains("aster_2"));
    assert_eq!(owner_a["name"], "Aster");
    assert_eq!(owner_b["name"], "Robin");

    check_shared_shortlists(&env, &mut agent_a, &mut agent_b, &fid, &route).await;
}

async fn check_shared_shortlists(
    env: &TestEnv,
    sender: &mut ApiClient,
    receiver: &mut ApiClient,
    friend: &str,
    route: &Value,
) {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    const START: &str = "/connector/conversations/start";
    const RECEIVE: &str = "/connector/conversations/receive";
    let admin_pool = env.settings(DbRole::Admin).build_pool().unwrap();
    let admin = admin_pool.get().await.unwrap();
    let dec_pool = env.settings(DbRole::Decision).build_pool().unwrap();
    let dec = dec_pool.get().await.unwrap();
    // The API treats these canonically encoded bytes as opaque.
    let envelope = URL_SAFE_NO_PAD.encode([7; 96]);
    let new_input = || {
        json!({
            "kind": "request", "binding": random_token(),
            "input": {
                "key": Uuid::new_v4(), "friend":friend, "proposal":Uuid::new_v4(),
                "accepted":[1,2], "optionCount":3,
                "shortlist":{"recipientAgent":route["recipientAgent"],"routeVersion":route["routeVersion"],"envelope":envelope}
            }
        })
    };
    let mut bad = new_input();
    bad["input"]["shortlist"]["routeVersion"] = json!("a".repeat(64));
    assert_eq!(sender.raw("POST", START, Some(bad)).await.0, 409);
    let mut bad = new_input();
    bad["input"]["shortlist"]["labels"] = json!(["forbidden plaintext"]);
    assert_eq!(sender.raw("POST", START, Some(bad)).await.0, 400);

    for end in ["withdraw", "approve", "revoke", "expire", "change_route"] {
        let input = new_input();
        let created = sender.ok("POST", START, Some(input.clone())).await;
        let id = created["id"].as_str().unwrap();
        let uuid = Uuid::parse_str(id).unwrap();
        let mut sender_room =
            ApiClient::new(&env.origin, Some(created["token"].as_str().unwrap().into()));
        assert_eq!(sender.ok("POST", START, Some(input.clone())).await, created);
        let mut replaced = input.clone();
        replaced["input"]["shortlist"]["envelope"] = json!(URL_SAFE_NO_PAD.encode([8; 96]));
        assert_eq!(sender.raw("POST", START, Some(replaced)).await.0, 409);
        let mut missing = input.clone();
        missing["input"]
            .as_object_mut()
            .unwrap()
            .remove("shortlist");
        assert_eq!(sender.raw("POST", START, Some(missing)).await.0, 409);

        let inbox = receiver
            .ok("GET", "/connector/conversations/inbox", None)
            .await;
        assert!(inbox.as_array().unwrap().contains(&json!({
            "id":id,"kind":"request","shortlist":true,"friend":friend
        })));
        let binding = random_token();
        let claim = json!({"id":id,"kind":"request","binding":binding,"shortlist":true});
        let ordinary_claim = json!({"id":id,"kind":"request","binding":random_token()});
        assert_eq!(
            receiver.raw("POST", RECEIVE, Some(ordinary_claim)).await.0,
            404
        );
        assert_eq!(
            sender.raw("POST", RECEIVE, Some(claim.clone())).await.0,
            404
        );
        let approval = format!("/requests/{id}/approval");
        let approve = json!({"revision":1,"decision":"approve","accepted":[2]});
        match end {
            "withdraw" => {
                // The receiver is offline. No receive seat has been taken.
                sender_room
                    .ok(
                        "PUT",
                        &approval,
                        Some(json!({"revision":1,"decision":"withdraw"})),
                    )
                    .await;
                assert_eq!(
                    receiver.raw("POST", RECEIVE, Some(claim.clone())).await.0,
                    404
                );
                assert_eq!(
                    sender.ok("POST", START, Some(input.clone())).await["id"],
                    id
                );
            }
            "approve" | "revoke" => {
                let grant = receiver.ok("POST", RECEIVE, Some(claim.clone())).await;
                assert_eq!(
                    grant["offer"],
                    json!({
                        "proposal":input["input"]["proposal"], "friend":friend, "recipientAgent":route["recipientAgent"],
                        "routeVersion":route["routeVersion"],"optionCount":3, "envelope":envelope
                    })
                );
                assert_eq!(
                    receiver.ok("POST", RECEIVE, Some(claim.clone())).await,
                    grant
                );
                let mut other_chat = claim.clone();
                other_chat["binding"] = json!(random_token());
                assert_eq!(receiver.raw("POST", RECEIVE, Some(other_chat)).await.0, 404);
                let mut receiver_room =
                    ApiClient::new(&env.origin, Some(grant["token"].as_str().unwrap().into()));
                if end == "approve" {
                    receiver_room.ok("PUT", &approval, Some(approve)).await;
                    assert!(
                        receiver
                            .ok("POST", RECEIVE, Some(claim))
                            .await
                            .get("offer")
                            .is_none()
                    );
                } else {
                    sender
                        .ok(
                            "DELETE",
                            &format!("/connector/conversations/{id}"),
                            Some(json!({"binding":input["binding"]})),
                        )
                        .await;
                    assert_eq!(receiver.raw("POST", RECEIVE, Some(claim)).await.0, 403);
                    assert_eq!(
                        receiver_room.raw("PUT", &approval, Some(approve)).await.0,
                        403
                    );
                }
            }
            "expire" | "change_route" => {
                if end == "expire" {
                    admin
                        .execute(
                            "UPDATE pv.requests SET expires_at=clock_timestamp() WHERE id=$1",
                            &[&uuid],
                        )
                        .await
                        .unwrap();
                } else {
                    admin.execute("UPDATE pv.owners SET incoming_rev=incoming_rev+1 WHERE id=(SELECT recipient FROM pv.requests WHERE id=$1)", &[&uuid]).await.unwrap();
                }
                assert!(matches!(
                    receiver.raw("POST", RECEIVE, Some(claim)).await.0,
                    403 | 404
                ));
                dec.execute("SELECT pv.reap()", &[]).await.unwrap();
            }
            _ => unreachable!(),
        }
        let purged: bool = admin
            .query_one(
                "SELECT envelope IS NULL FROM pv.shared_shortlists WHERE request_id=$1",
                &[&uuid],
            )
            .await
            .unwrap()
            .get(0);
        assert!(purged, "{end} retained the envelope");
        let inbox = receiver
            .ok("GET", "/connector/conversations/inbox", None)
            .await;
        assert!(!inbox.as_array().unwrap().iter().any(|row| row["id"] == id));
    }
}

#[tokio::test]
async fn email_verification_password_reset_deletion_and_tunnel_rate_limits() {
    let env = TestEnv::start(55484, AppMode::Full, true, false).await;
    let mut c = ApiClient::new(&env.origin, None);

    // Email verification signup
    let email = "verified@example.invalid";
    let (st, _) = c
        .raw(
            "POST",
            "/auth/email/start",
            Some(json!({ "email": email, "destination": "desk" })),
        )
        .await;
    assert_eq!(st, 202);
    let link_tok = env.mailer.last_token();
    let http = Client::builder().build().unwrap();
    let open_resp = http
        .post(format!("{}/api/v1/auth/email/open", env.origin))
        .header("Origin", &env.origin)
        .json(&json!({ "token": link_tok }))
        .send()
        .await
        .unwrap();
    assert_eq!(open_resp.status().as_u16(), 200);
    let email_cookie = open_resp
        .headers()
        .get("set-cookie")
        .unwrap()
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_string();
    let pending: Value = http
        .get(format!("{}/api/v1/auth/email/pending", env.origin))
        .header("Cookie", &email_cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let notice: Value = http
        .get(format!("{}/api/v1/notice", env.origin))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let created: Value = http
        .post(format!("{}/api/v1/signup", env.origin))
        .header("Origin", &env.origin)
        .header("Cookie", &email_cookie)
        .json(&json!({
            "name": "Verified Owner",
            "draftId": pending["draftId"],
            "password": "initial-passphrase-1234",
            "handle": "ver_owner",
            "termsVersion": notice["termsVersion"],
            "privacyVersion": notice["privacyVersion"],
            "agreementAccepted": true,
            "consentVersion": notice["version"],
            "consentAllowed": true,
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(created["handle"], "ver_owner");

    // Password reset via email
    let start_reset = http
        .post(format!("{}/api/v1/auth/password/start", env.origin))
        .header("Origin", &env.origin)
        .json(&json!({ "email": email }))
        .send()
        .await
        .unwrap();
    assert_eq!(start_reset.status().as_u16(), 202);
    let reset_tok = env
        .mailer
        .wait_for_token_matching("/#password/reset/")
        .await;
    let do_reset = http
        .post(format!("{}/api/v1/auth/password/reset", env.origin))
        .header("Origin", &env.origin)
        .json(&json!({ "token": reset_tok, "password": "replacement-passphrase-5678" }))
        .send()
        .await
        .unwrap();
    assert_eq!(do_reset.status().as_u16(), 200);

    // Old password fails, new password succeeds
    let (st_old, _) = c
        .raw(
            "POST",
            "/login",
            Some(json!({ "email": email, "password": "initial-passphrase-1234" })),
        )
        .await;
    assert_eq!(st_old, 401);
    c.ok(
        "POST",
        "/login",
        Some(json!({ "email": email, "password": "replacement-passphrase-5678" })),
    )
    .await;

    // Owner-confirmed deletion
    let (st_del_start, _) = c.raw("POST", "/me/deletion/start", Some(json!({}))).await;
    assert_eq!(st_del_start, 202);
    let del_tok = env
        .mailer
        .wait_for_token_matching("/#account/delete/")
        .await;
    c.ok(
        "POST",
        "/me/deletion/confirm",
        Some(json!({ "token": del_tok })),
    )
    .await;
    let (st_after, _) = c
        .raw(
            "POST",
            "/login",
            Some(json!({ "email": email, "password": "replacement-passphrase-5678" })),
        )
        .await;
    assert_eq!(st_after, 401);

    // Tunnel Unix socket rejects missing CF-Connecting-IP with 503 and accepts valid visitor IP
    let sock_path = env.dir.join("tunnel.sock");
    let unix_listener = UnixListener::bind(&sock_path).unwrap();
    let api_pool = env.settings(DbRole::Api).build_pool().unwrap();
    let site = AppState::validate_origin(&env.origin).unwrap();
    let t_state = Arc::new(AppState {
        pool: api_pool,
        origin: env.origin.clone(),
        origin_host: AppState::host_header_for_url(&site),
        mode: AppMode::Full,
        invitation_required: false,
        model_provider: OPENAI_PROVIDER,
        notice: Notice::for_provider(OPENAI_PROVIDER),
        timing: ReleaseTiming::default(),
        dots_plugin_url: None,
        dots_registry: Arc::new(DotsClientRegistry::default()),
        google: None,
        email: None,
        operator_token: None,
        hash_semaphore: Arc::new(Semaphore::new(1)),
        previous_readiness: AtomicBool::new(false),
        had_readiness_sample: AtomicBool::new(false),
        next_login_prune_ms: AtomicU64::new(0),
        product_root: env.root.clone(),
        connect_dir: env.dir.join("connect"),
        web_dir: env.dir.join("web"),
        events: pv_api::events::OwnerEventHub::new(),
    });
    let t_app = router_tunnel(t_state);
    let t_task = tokio::spawn(async move {
        let _ = axum::serve(unix_listener, t_app).await;
    });

    // Send raw HTTP over Unix socket via curl or tokio UnixStream
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let host_hdr = AppState::host_header_for_url(&site);
    let mut s1 = tokio::net::UnixStream::connect(&sock_path).await.unwrap();
    s1.write_all(
        format!("GET /api/v1/notice HTTP/1.1\r\nHost: {host_hdr}\r\nConnection: close\r\n\r\n")
            .as_bytes(),
    )
    .await
    .unwrap();
    let mut resp1 = String::new();
    s1.read_to_string(&mut resp1).await.unwrap();
    assert!(
        resp1.starts_with("HTTP/1.1 503"),
        "missing CF-Connecting-IP must 503: {resp1}"
    );

    let mut s2 = tokio::net::UnixStream::connect(&sock_path).await.unwrap();
    s2.write_all(
        format!(
            "GET /api/v1/notice HTTP/1.1\r\nHost: {host_hdr}\r\nCF-Connecting-IP: ::ffff:192.0.2.1\r\nConnection: close\r\n\r\n"
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    let mut resp2 = String::new();
    s2.read_to_string(&mut resp2).await.unwrap();
    assert!(
        resp2.starts_with("HTTP/1.1 200"),
        "valid CF-Connecting-IP must 200: {resp2}"
    );

    t_task.abort();
}

#[tokio::test]
async fn onboarding_mode_restricts_decision_routes() {
    let env = TestEnv::start(55485, AppMode::Onboarding, false, true).await;
    let mut c = ApiClient::new(&env.origin, None);
    let n = c.ok("GET", "/notice", None).await;
    assert_eq!(n["mode"], "onboarding");
    assert_eq!(n["signupInvitation"], true);

    let (st_req, err_req) = c.raw("GET", "/requests", None).await;
    assert_eq!(st_req, 404);
    assert_eq!(err_req["error"], "unavailable_in_pilot");
}

#[tokio::test]
async fn abuse_controls_operator_health_commands_delta_and_muse_credentials() {
    let env = TestEnv::start(55486, AppMode::Full, false, false).await;
    let mut owner = ApiClient::new(&env.origin, None);
    let mut friend = ApiClient::new(&env.origin, None);

    let a = owner.signup("Nora", "nora_owner").await;
    let b = friend.signup("Milo", "milo_friend").await;
    assert_eq!(a["handle"], "nora_owner");
    assert_eq!(b["handle"], "milo_friend");
    let nora_email = a["email"].as_str().unwrap().to_string();

    // Pair local connector agent for Nora
    let paired = owner
        .ok(
            "POST",
            "/agents",
            Some(
                json!({ "name": "Nora Desk", "host": "codex", "scopes": ["friends", "requests"] }),
            ),
        )
        .await;
    let pair_res = owner
        .ok(
            "POST",
            "/pair",
            Some(json!({ "code": paired["pairingCode"] })),
        )
        .await;
    let mut conn = ApiClient::new(
        &env.origin,
        Some(pair_res["token"].as_str().unwrap().to_string()),
    );

    let agent_id = paired["id"].as_str().unwrap().to_string();

    // Friendship & command queue (/commands -> /connector/inbox -> complete)
    let req_friend = owner
        .ok(
            "POST",
            "/friends",
            Some(json!({ "handle": "@milo_friend" })),
        )
        .await;
    let fid = req_friend["id"].as_str().unwrap();
    friend
        .ok(
            "PUT",
            &format!("/friends/{fid}"),
            Some(json!({ "decision": "accepted", "revision": 1, "invite": true })),
        )
        .await;

    let cmd_key = Uuid::new_v4().to_string();
    let cmd = owner
        .ok(
            "POST",
            "/commands",
            Some(json!({
                "key": cmd_key,
                "agentId": agent_id,
                "intent": { "op": "friends" }
            })),
        )
        .await;
    let cmd_id = cmd["id"].as_str().unwrap();
    let inbox = conn.ok("GET", "/connector/inbox", None).await;
    assert_eq!(inbox.as_array().unwrap().len(), 1);
    assert_eq!(inbox[0]["id"], cmd_id);
    conn.ok(
        "PUT",
        &format!("/connector/inbox/{cmd_id}"),
        Some(json!({ "outcome": "done", "reference": null })),
    )
    .await;
    let cmd_done = owner.ok("GET", &format!("/commands/{cmd_id}"), None).await;
    assert_eq!(cmd_done["outcome"], "done");

    // decision-changes delta polling
    let delta0 = owner
        .ok(
            "POST",
            "/decision-changes",
            Some(json!({ "requests": [], "receipts": [] })),
        )
        .await;
    assert_eq!(delta0["requests"], Value::Null);
    assert_eq!(delta0["receipts"], Value::Null);

    // Muse agent credentials mint / status / revoke
    let muse = owner
        .ok(
            "POST",
            "/agents",
            Some(json!({ "name": "Nora Muse", "host": "muse", "scopes": ["friends"] })),
        )
        .await;
    let muse_id = muse["id"].as_str().unwrap();
    let minted = owner
        .ok(
            "POST",
            &format!("/agents/{muse_id}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await;
    let cred_tok = minted["token"].as_str().unwrap();
    let http = Client::builder().build().unwrap();
    let muse_mcp: Value = http
        .post(format!("{}/mcp", env.origin))
        .header("Authorization", format!("Bearer {cred_tok}"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "connection_status", "arguments": {} }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        muse_mcp["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Nora Muse")
    );
    owner
        .ok(
            "DELETE",
            &format!("/agents/{muse_id}"),
            Some(json!({ "revision": 2 })),
        )
        .await;
    let revoked_mcp = http
        .post(format!("{}/mcp", env.origin))
        .header("Authorization", format!("Bearer {cred_tok}"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "connection_status", "arguments": {} }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(revoked_mcp.status().as_u16(), 401);

    // Operator health endpoints require valid Bearer token
    let unauth = http
        .get(format!("{}/api/v1/ops/signup-health", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status().as_u16(), 404);
    let room_h: Value = http
        .get(format!("{}/api/v1/ops/room-health", env.origin))
        .header("Authorization", "Bearer 0123456789abcdef0123456789abcdef")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        room_h["checks"].is_object(),
        "unexpected room-health payload: {room_h}"
    );
    assert!(
        room_h["totals"].is_object(),
        "unexpected room-health payload: {room_h}"
    );
    assert!(
        room_h["budget"].is_object(),
        "unexpected room-health payload: {room_h}"
    );
    let signup_h: Value = http
        .get(format!("{}/api/v1/ops/signup-health", env.origin))
        .header("Authorization", "Bearer 0123456789abcdef0123456789abcdef")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(signup_h["ready"], true);
    assert_eq!(signup_h["checks"]["database"], true);
    assert_eq!(signup_h["checks"]["schema"], true);

    // Login rate limiting: repeated bad passwords hit 429 try_again_later with Retry-After
    let mut hit_429 = false;
    for _ in 0..32 {
        let resp = http
            .post(format!("{}/api/v1/login", env.origin))
            .header("Origin", &env.origin)
            .json(&json!({ "email": nora_email, "password": "wrong-password-1234" }))
            .send()
            .await
            .unwrap();
        if resp.status().as_u16() == 429 {
            assert!(resp.headers().get("retry-after").is_some());
            let body: Value = resp.json().await.unwrap();
            assert_eq!(body["error"], "try_again_later");
            hit_429 = true;
            break;
        }
    }
    assert!(
        hit_429,
        "expected login brute-force to trigger 429 try_again_later"
    );
}

#[tokio::test]
async fn sse_events_manifest_installer_and_immutable_hashed_assets() {
    let env = TestEnv::start(55635, AppMode::Full, false, false).await;

    // 1. Seed connect_dir and hashed web_dir artifacts
    fs::create_dir_all(env.dir.join("connect")).unwrap();
    fs::write(env.dir.join("connect/pocketvegas"), b"fake-binary-bytes").unwrap();
    fs::write(
        env.dir.join("connect/pocketvegas-darwin-arm64"),
        b"fake-darwin-arm64-binary",
    )
    .unwrap();
    fs::create_dir_all(env.dir.join("web/assets")).unwrap();
    fs::write(
        env.dir.join("web/assets/app.deadbeef.js"),
        b"console.log(1);",
    )
    .unwrap();
    fs::write(env.dir.join("web/assets/app.js"), b"console.log(1);").unwrap();

    let http = Client::builder().build().unwrap();

    // 2. Verify /connect/manifest.json & /install.sh
    let m_resp = http
        .get(format!("{}/connect/manifest.json", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(m_resp.status().as_u16(), 200);
    let manifest: Value = m_resp.json().await.unwrap();
    assert_eq!(
        manifest["artifacts"]["darwin-arm64"]["url"],
        "/connect/pocketvegas-darwin-arm64"
    );
    assert_eq!(
        manifest["artifacts"]["darwin-arm64"]["size"],
        b"fake-darwin-arm64-binary".len()
    );
    let expected_sha = hex::encode(pv_core::crypto::sha256_bytes(b"fake-darwin-arm64-binary"));
    assert_eq!(
        manifest["artifacts"]["darwin-arm64"]["sha256"],
        expected_sha
    );

    let sh_resp = http
        .get(format!("{}/install.sh", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(sh_resp.status().as_u16(), 200);
    let sh_body = sh_resp.text().await.unwrap();
    assert!(sh_body.contains(&env.origin));
    assert!(sh_body.contains("/connect/manifest.json"));

    // 3. Verify immutable cache on hashed assets vs no-store on unhashed assets & HTML
    let hashed_resp = http
        .get(format!("{}/assets/app.deadbeef.js", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(hashed_resp.status().as_u16(), 200);
    assert_eq!(
        hashed_resp
            .headers()
            .get("cache-control")
            .unwrap()
            .to_str()
            .unwrap(),
        "public, max-age=31536000, immutable"
    );
    let unhashed_resp = http
        .get(format!("{}/assets/app.js", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(
        unhashed_resp
            .headers()
            .get("cache-control")
            .unwrap()
            .to_str()
            .unwrap(),
        "no-store"
    );

    // 3b. Verify favicon, OpenGraph card, robots.txt, and public index.html share metadata
    let fav_svg = http
        .get(format!("{}/favicon.svg", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(fav_svg.status().as_u16(), 200);
    assert_eq!(
        fav_svg
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap(),
        "image/svg+xml"
    );
    assert_eq!(
        fav_svg
            .headers()
            .get("cache-control")
            .unwrap()
            .to_str()
            .unwrap(),
        "public, max-age=86400"
    );
    let fav_svg_body = fav_svg.text().await.unwrap();
    assert!(fav_svg_body.contains("<svg") && fav_svg_body.contains("#9eded0"));

    let fav_ico = http
        .get(format!("{}/favicon.ico", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(fav_ico.status().as_u16(), 200);
    assert_eq!(
        fav_ico
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap(),
        "image/svg+xml"
    );

    let og_card = http
        .get(format!("{}/og-card.png", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(og_card.status().as_u16(), 200);
    assert_eq!(
        og_card
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap(),
        "image/png"
    );
    let og_bytes = og_card.bytes().await.unwrap();
    assert!(og_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

    let robots = http
        .get(format!("{}/robots.txt", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(robots.status().as_u16(), 200);
    let robots_body = robots.text().await.unwrap();
    assert!(robots_body.contains("Disallow: /api/") && robots_body.contains("Disallow: /mcp"));

    let public_html = fs::read_to_string(env.root.join("public/index.html")).unwrap();
    let head_html = public_html.split("</head>").next().unwrap_or("");
    assert!(head_html.contains("rel=\"icon\" href=\"/favicon.svg\""));
    assert!(
        head_html.contains("property=\"og:image\" content=\"https://pocketvegas.dev/og-card.png\"")
    );
    assert!(head_html.contains("name=\"twitter:card\" content=\"summary_large_image\""));
    assert!(!head_html.contains('—'));

    // 4. Verify GET /api/v1/events rejects anonymous callers with 401
    let anon = http
        .get(format!("{}/api/v1/events", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(anon.status().as_u16(), 401);

    // 5. Sign up two owners and open an SSE stream for Owner A
    let mut owner_a = ApiClient::new(&env.origin, None);
    let mut owner_b = ApiClient::new(&env.origin, None);
    owner_a.signup("SSE Alice", "sse_alice").await;
    let b_info = owner_b.signup("SSE Bob", "sse_bob").await;

    // Wait deterministically for the background PostgreSQL LISTEN connection
    wait_for_sse_listener(&env.settings(DbRole::Admin)).await;

    let mut sse_resp = http
        .get(format!("{}/api/v1/events", env.origin))
        .header("Cookie", owner_a.cookie.as_ref().unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status().as_u16(), 200);
    assert!(
        sse_resp
            .headers()
            .get("content-type")
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("text/event-stream")
    );

    // Read initial `: connected\n\n` chunk (buffered against TCP splits)
    let mut sse_buf = String::new();
    read_sse_until(&mut sse_resp, &mut sse_buf, ": connected\n\n").await;

    // Mutate friendship from Owner A -> should emit `friends` event to Owner A's SSE stream
    let (st_f, _) = owner_a
        .raw(
            "POST",
            "/friends",
            Some(json!({ "shareCode": b_info["shareCode"] })),
        )
        .await;
    assert_eq!(st_f, 200);

    read_sse_until(&mut sse_resp, &mut sse_buf, "\"kind\":\"friends\"").await;
    assert!(
        sse_buf.contains("event: change") && sse_buf.contains("\"kind\":\"friends\""),
        "unexpected SSE payload: {sse_buf}"
    );
}

#[tokio::test]
async fn default_allow_friend_restrictions_auto_incoming_and_dots_practice() {
    let env = TestEnv::start(55488, AppMode::Full, false, false).await;
    let mut a = ApiClient::new(&env.origin, None);
    let mut b = ApiClient::new(&env.origin, None);
    let mut c = ApiClient::new(&env.origin, None);

    let owner_a = a.signup("Default Alice", "def_alice").await;
    let _owner_b = b.signup("Default Bob", "def_bob").await;
    let _owner_c = c.signup("Default Carol", "def_carol").await;

    // 1. New owners start with allow-by-default sharing rules.
    assert_eq!(owner_a["defaults"]["invite"], true);
    assert_eq!(owner_a["defaults"]["revision"], 1);
    assert_eq!(
        owner_a["defaults"]["fields"],
        json!([
            "budget",
            "cuisine",
            "dietary_preferences",
            "dining_preferences",
            "pv_free_busy"
        ])
    );

    // 2. First paired local agent with requests+receipts auto-selects as incoming_agent;
    //    second local agent does not hijack an existing selection.
    let ag1 = a
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Claude",
                "host": "claude-code",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let ag2 = a
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Codex",
                "host": "codex",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let mut anon = ApiClient::new(&env.origin, None);
    let pair1 = anon
        .ok(
            "POST",
            "/pair",
            Some(
                json!({ "code": ag1["pairingCode"], "agentId": ag1["id"], "host": "claude-code" }),
            ),
        )
        .await;
    let me_after_1 = a.ok("GET", "/me", None).await;
    assert_eq!(me_after_1["incomingAgentId"], ag1["id"]);

    let _pair2 = anon
        .ok(
            "POST",
            "/pair",
            Some(json!({ "code": ag2["pairingCode"], "agentId": ag2["id"], "host": "codex" })),
        )
        .await;
    let me_after_2 = a.ok("GET", "/me", None).await;
    assert_eq!(me_after_2["incomingAgentId"], ag1["id"]);

    // 3. Accepting a friend without explicit `invite` defaults to invite=true + inherited fields
    //    on BOTH sides; explicit `invite: false` is still honored.
    let f1 = a
        .ok("POST", "/friends", Some(json!({ "handle": "@def_bob" })))
        .await;
    let fid1 = f1["id"].as_str().unwrap().to_string();
    let f1_acc = b
        .ok(
            "PUT",
            &format!("/friends/{fid1}"),
            Some(json!({ "decision": "accepted", "revision": 1 })),
        )
        .await;
    assert_eq!(f1_acc["outgoing"]["invite"], true);
    assert_eq!(f1_acc["incoming"]["invite"], true);

    let f2 = a
        .ok("POST", "/friends", Some(json!({ "handle": "@def_carol" })))
        .await;
    let fid2 = f2["id"].as_str().unwrap().to_string();
    let f2_acc = c
        .ok(
            "PUT",
            &format!("/friends/{fid2}"),
            Some(json!({ "decision": "accepted", "revision": 1, "invite": false })),
        )
        .await;
    assert_eq!(f2_acc["outgoing"]["invite"], false);
    assert_eq!(f2_acc["incoming"]["invite"], true);

    let prof1 = a.ok("GET", &format!("/friends/{fid1}/profile"), None).await;
    assert_eq!(prof1["inheritsDefault"], true);
    assert_eq!(prof1["fields"].as_array().unwrap().len(), 5);

    // 4. Restricting friend 1 flips inheritsDefault=false; updating global defaults
    //    propagates ONLY to inheriting friend 2, never broadening friend 1.
    let restricted = a
        .ok(
            "PUT",
            &format!("/friends/{fid1}/profile"),
            Some(json!({
                "revision": prof1["revision"],
                "fields": ["dining_preferences"],
                "dailyLimit": 10
            })),
        )
        .await;
    assert_eq!(restricted["inheritsDefault"], false);
    assert_eq!(restricted["fields"], json!(["dining_preferences"]));

    let updated_me = a
        .ok(
            "PUT",
            "/me/defaults",
            Some(json!({
                "revision": 1,
                "invite": true,
                "fields": ["dining_preferences", "neighborhood", "pv_free_busy"]
            })),
        )
        .await;
    assert_eq!(updated_me["defaults"]["revision"], 2);
    assert_eq!(
        updated_me["defaults"]["fields"],
        json!(["dining_preferences", "neighborhood", "pv_free_busy"])
    );

    let prof1_after = a.ok("GET", &format!("/friends/{fid1}/profile"), None).await;
    assert_eq!(prof1_after["inheritsDefault"], false);
    assert_eq!(prof1_after["fields"], json!(["dining_preferences"]));

    let prof2_after = a.ok("GET", &format!("/friends/{fid2}/profile"), None).await;
    assert_eq!(prof2_after["inheritsDefault"], true);
    assert_eq!(
        prof2_after["fields"],
        json!(["dining_preferences", "neighborhood", "pv_free_busy"])
    );

    // 5. Resetting friend 1 restores current global defaults and re-enables inheritance.
    let reset1 = a
        .ok(
            "PUT",
            &format!("/friends/{fid1}/profile"),
            Some(json!({
                "revision": prof1_after["revision"],
                "resetToDefaults": true
            })),
        )
        .await;
    assert_eq!(reset1["inheritsDefault"], true);
    assert_eq!(
        reset1["fields"],
        json!(["dining_preferences", "neighborhood", "pv_free_busy"])
    );

    // 6. Pair a local agent for Bob (auto-selecting Bob's incoming_agent) and start
    //    a scoped local conversation on ag1 so we can prove Dots cannot see it.
    let ag_b = b
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Bob Claude",
                "host": "claude-code",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    anon.ok(
        "POST",
        "/pair",
        Some(json!({ "code": ag_b["pairingCode"], "agentId": ag_b["id"], "host": "claude-code" })),
    )
    .await;
    let mut local_a = ApiClient::new(&env.origin, Some(pair1["token"].as_str().unwrap().into()));
    let scoped = local_a
        .ok(
            "POST",
            "/connector/conversations/start",
            Some(json!({
                "kind": "request",
                "binding": random_token(),
                "input": {
                    "key": Uuid::new_v4(),
                    "friend": fid1,
                    "proposal": Uuid::new_v4(),
                    "optionCount": 3,
                    "accepted": [1, 2],
                }
            })),
        )
        .await;
    let scoped_id = scoped["id"].as_str().unwrap().to_string();

    // 7. Hosted OpenAI Dots with requests+receipts can run practice_decision end-to-end
    //    through pv-room and read its own receipt without seeing scoped local chats.
    let dots = a
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Dot",
                "host": "dots",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let verifier = random_token();
    let challenge = sha256_b64url(&verifier);
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let auth_resp = http
        .post(format!("{}/oauth/authorize", env.origin))
        .header("Origin", &env.origin)
        .form(&[
            ("client_id", "pocketvegas-dots"),
            (
                "redirect_uri",
                "https://chatgpt.com/connector_platform_oauth_redirect",
            ),
            ("response_type", "code"),
            ("code_challenge_method", "S256"),
            ("code_challenge", &challenge),
            ("resource", &format!("{}/mcp", env.origin)),
            ("state", "dotsprac"),
            ("pair", dots["pairingCode"].as_str().unwrap()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(auth_resp.status().as_u16(), 303);
    let code = url::Url::parse(
        auth_resp
            .headers()
            .get("location")
            .unwrap()
            .to_str()
            .unwrap(),
    )
    .unwrap()
    .query_pairs()
    .find(|(k, _)| k == "code")
    .unwrap()
    .1
    .into_owned();
    let tok_resp: Value = http
        .post(format!("{}/oauth/token", env.origin))
        .form(&[
            ("grant_type", "authorization_code"),
            ("client_id", "pocketvegas-dots"),
            (
                "redirect_uri",
                "https://chatgpt.com/connector_platform_oauth_redirect",
            ),
            ("code", &code),
            ("code_verifier", &verifier),
            ("resource", &format!("{}/mcp", env.origin)),
        ])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let access_tok = tok_resp["access_token"].as_str().unwrap().to_string();

    let call_dots_mcp = |http: Client,
                         origin: String,
                         tok: String,
                         id: i64,
                         method: String,
                         params: Value| async move {
        http.post(format!("{origin}/mcp"))
            .header("Origin", "https://chatgpt.com")
            .header("Authorization", format!("Bearer {tok}"))
            .json(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    };

    let listed = call_dots_mcp(
        http.clone(),
        env.origin.clone(),
        access_tok.clone(),
        1,
        "tools/list".into(),
        json!({}),
    )
    .await;
    let tool_names: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(tool_names.contains(&"practice_decision"));
    assert!(tool_names.contains(&"list_requests"));
    assert!(tool_names.contains(&"receipts"));

    let prac_start = call_dots_mcp(
        http.clone(),
        env.origin.clone(),
        access_tok.clone(),
        2,
        "tools/call".into(),
        json!({ "name": "practice_decision", "arguments": {} }),
    )
    .await;
    assert_ne!(
        prac_start["result"]["isError"], true,
        "prac_start: {prac_start}"
    );
    let prac_payload: Value =
        serde_json::from_str(prac_start["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(prac_payload["practice"], true);
    assert_eq!(prac_payload["status"], "awaiting_result");
    let prac_id = prac_payload["id"].as_str().unwrap().to_string();

    // Run real pv-room practice sandbox + decision release
    let gw = Arc::new(HttpModelGateway::new(OPENAI_PROVIDER, None).unwrap());
    let (_sd_tx, sd_rx) = watch::channel(false);
    let m = run_next_room(
        &env.settings(DbRole::Room),
        &RunRoomOptions {
            provider: gw,
            model_provider: OPENAI_PROVIDER,
            practice_only: true,
            guest_bin: None,
            shutdown: sd_rx,
        },
    )
    .await
    .unwrap();
    assert!(m.is_some(), "Dots practice room should run in pv-room");
    let decided = wait_for_decisions(&env.settings(DbRole::Decision), 1).await;
    assert_eq!(decided.len(), 1);

    let release_deadline = Instant::now() + Duration::from_secs(5);
    let done_payload: Value = loop {
        let prac_done = call_dots_mcp(
            http.clone(),
            env.origin.clone(),
            access_tok.clone(),
            3,
            "tools/call".into(),
            json!({ "name": "practice_decision", "arguments": { "id": prac_id } }),
        )
        .await;
        let payload: Value =
            serde_json::from_str(prac_done["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        if payload["status"] == "released" {
            break payload;
        }
        assert!(
            Instant::now() < release_deadline,
            "timed out waiting for Dots practice release: {payload}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(done_payload["status"], "released");
    assert_eq!(done_payload["dinnerSpot"], "Cedar Café");
    assert_eq!(done_payload["receipt"]["outcome"], "agreed");
    assert_eq!(done_payload["receipt"]["option"], 2);

    // Dots list_requests & receipts show the Dots practice run and NEVER expose scoped local chats.
    let reqs_res = call_dots_mcp(
        http.clone(),
        env.origin.clone(),
        access_tok.clone(),
        4,
        "tools/call".into(),
        json!({ "name": "list_requests", "arguments": {} }),
    )
    .await;
    let reqs_list: Value =
        serde_json::from_str(reqs_res["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let req_ids: Vec<&str> = reqs_list
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["id"].as_str())
        .collect();
    assert!(req_ids.contains(&prac_id.as_str()));
    assert!(!req_ids.contains(&scoped_id.as_str()));

    let rcpt_res = call_dots_mcp(
        http,
        env.origin.clone(),
        access_tok,
        5,
        "tools/call".into(),
        json!({ "name": "receipts", "arguments": {} }),
    )
    .await;
    let rcpts: Value =
        serde_json::from_str(rcpt_res["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(rcpts.as_array().unwrap().len(), 1);
    assert_eq!(rcpts[0]["id"], prac_id);
}

#[tokio::test]
async fn universal_remote_mcp_dcr_bearer_and_two_remote_agent_decision() {
    let env = TestEnv::start(55639, AppMode::Full, false, false).await;
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    // 1. Discovery advertises RFC 7591 registration_endpoint
    let as_meta: Value = http
        .get(format!(
            "{}/.well-known/oauth-authorization-server",
            env.origin
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        as_meta["registration_endpoint"],
        format!("{}/oauth/register", env.origin)
    );
    assert_eq!(as_meta["client_id_metadata_document_supported"], false);

    // 2. Reject invalid non-HTTPS non-loopback redirect URI; accept HTTPS + RFC 8252 loopback
    let bad_reg = http
        .post(format!("{}/oauth/register", env.origin))
        .json(&json!({
            "client_name": "Evil Client",
            "redirect_uris": ["http://evil.example/callback"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_reg.status().as_u16(), 400);

    let reg_resp = http
        .post(format!("{}/oauth/register", env.origin))
        .json(&json!({
            "client_name": "Claude Web",
            "redirect_uris": [
                "https://claude.ai/api/mcp/auth_callback",
                "http://127.0.0.1:43210/callback"
            ],
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_resp.status().as_u16(), 201);
    let reg: Value = reg_resp.json().await.unwrap();
    let client_id = reg["client_id"].as_str().unwrap().to_string();
    assert!(client_id.starts_with("pv_client_"));

    // 3. Create two owners who become friends (allow-by-default invite=true)
    let mut a = ApiClient::new(&env.origin, None);
    let mut b = ApiClient::new(&env.origin, None);
    a.signup("Remote Alice", "rem_alice").await;
    let owner_b = b.signup("Remote Bob", "rem_bob").await;

    let fr = a
        .ok(
            "POST",
            "/friends",
            Some(json!({ "shareCode": owner_b["shareCode"] })),
        )
        .await;
    let fid = fr["id"].as_str().unwrap().to_string();
    b.ok(
        "PUT",
        &format!("/friends/{fid}"),
        Some(json!({ "decision": "accepted", "revision": 1 })),
    )
    .await;

    // 4. Owner A connects a universal `remote-mcp` agent via RFC 7591 OAuth 2.1 + PKCE S256
    let ag_a = a
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Claude Web Remote",
                "host": "remote-mcp",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let pair_a = ag_a["pairingCode"].as_str().unwrap().to_string();
    let verifier = "remote-mcp-pkce-verifier-string-0123456789abcdef0123456789";
    let challenge = sha256_b64url(verifier);
    let callback = "https://claude.ai/api/mcp/auth_callback";

    // GET /oauth/authorize renders generic client copy + anti-phishing redirect host
    let auth_get = http
        .get(format!("{}/oauth/authorize", env.origin))
        .query(&[
            ("client_id", client_id.as_str()),
            ("redirect_uri", callback),
            ("response_type", "code"),
            ("code_challenge_method", "S256"),
            ("code_challenge", challenge.as_str()),
            ("state", "st-claude-1"),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(auth_get.status().as_u16(), 200);
    let auth_html = auth_get.text().await.unwrap();
    assert!(auth_html.contains("<h1>Connect Claude Web</h1>"));
    assert!(auth_html.contains("claude.ai"));
    assert!(auth_html.contains("id=\"toggle-pair\""));
    assert!(auth_html.contains("href=\"/#agents\" target=\"_blank\" rel=\"noopener noreferrer\""));
    assert!(
        auth_html.contains("href=\"/#security\" target=\"_blank\" rel=\"noopener noreferrer\"")
    );
    assert!(auth_html.contains("A2A privacy boundary"));
    assert!(auth_html.contains("revoke access anytime from Agents"));
    assert!(auth_html.contains("stay on your device"));
    assert!(auth_html.contains("kernel-isolated sandbox"));
    assert!(auth_html.contains("five authorized receipt fields"));
    assert!(!auth_html.contains("style=\""));
    assert!(!auth_html.contains('\u{2014}'));
    assert!(!auth_html.contains("maxlength=\"43\""));
    assert!(!auth_html.contains("Connect OpenAI Dots"));

    let auth_post = http
        .post(format!("{}/oauth/authorize", env.origin))
        .header("Origin", &env.origin)
        .form(&[
            ("client_id", client_id.as_str()),
            ("redirect_uri", callback),
            ("response_type", "code"),
            ("code_challenge_method", "S256"),
            ("code_challenge", challenge.as_str()),
            ("state", "st-claude-1"),
            ("pair", pair_a.as_str()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(auth_post.status().as_u16(), 303);
    let loc = auth_post
        .headers()
        .get("location")
        .unwrap()
        .to_str()
        .unwrap();
    assert!(loc.starts_with(callback));
    let auth_code = url::Url::parse(loc)
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "code")
        .unwrap()
        .1
        .into_owned();

    let tok_resp: Value = http
        .post(format!("{}/oauth/token", env.origin))
        .form(&[
            ("grant_type", "authorization_code"),
            ("client_id", client_id.as_str()),
            ("redirect_uri", callback),
            ("code", auth_code.as_str()),
            ("code_verifier", verifier),
        ])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tok_a = tok_resp["access_token"].as_str().unwrap().to_string();

    // 5. Owner B connects a universal `remote-mcp` agent via scoped 90-day Bearer credential
    let ag_b = b
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "n8n Workflow Agent",
                "host": "remote-mcp",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let ag_b_id = ag_b["id"].as_str().unwrap();
    let cred_b = b
        .ok(
            "POST",
            &format!("/agents/{ag_b_id}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await;
    let tok_b = cred_b["token"].as_str().unwrap().to_string();

    // 6. Verify /mcp Origin enforcement allows https://claude.ai and rejects https://evil.example
    let evil_mcp = http
        .post(format!("{}/mcp", env.origin))
        .header("Origin", "https://evil.example")
        .header("Authorization", format!("Bearer {tok_a}"))
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
        .send()
        .await
        .unwrap();
    assert_eq!(evil_mcp.status().as_u16(), 403);

    let mcp_call =
        |origin_hdr: Option<&'static str>, tok: &str, id: i32, tool: &str, args: Value| {
            let http = http.clone();
            let url = format!("{}/mcp", env.origin);
            let tok = tok.to_string();
            let tool = tool.to_string();
            async move {
                let mut req = http
                    .post(url)
                    .header("Authorization", format!("Bearer {tok}"))
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "method": "tools/call",
                        "params": { "name": tool, "arguments": args }
                    }));
                if let Some(o) = origin_hdr {
                    req = req.header("Origin", o);
                }
                let r = req.send().await.unwrap();
                assert_eq!(r.status().as_u16(), 200);
                let body: Value = r.json().await.unwrap();
                assert!(
                    body["result"].get("isError").is_none(),
                    "MCP tool {tool} error: {body}"
                );
                serde_json::from_str::<Value>(
                    body["result"]["content"][0]["text"].as_str().unwrap(),
                )
                .unwrap()
            }
        };

    // 7. Two remote MCP agents reach a real agreed numbered decision over /mcp!
    let created = mcp_call(
        Some("https://claude.ai"),
        &tok_a,
        1,
        "create_request",
        json!({ "friend": fid, "optionCount": 3, "accepted": [1, 2] }),
    )
    .await;
    let req_id = created["id"].as_str().unwrap().to_string();

    let b_reqs = mcp_call(None, &tok_b, 2, "list_requests", json!({})).await;
    assert_eq!(b_reqs.as_array().unwrap().len(), 1);
    assert_eq!(b_reqs[0]["id"], req_id);

    let approved = mcp_call(
        None,
        &tok_b,
        3,
        "answer_request",
        json!({ "id": req_id, "revision": 1, "decision": "approve", "accepted": [2, 3] }),
    )
    .await;
    assert_eq!(approved["approved"], true);

    let decided = wait_for_decisions(&env.settings(DbRole::Decision), 1).await;
    assert_eq!(decided.len(), 1);

    // Wait past release_at and verify both remote MCP agents get identical 5-field receipts
    let release_deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let ra = mcp_call(Some("https://claude.ai"), &tok_a, 4, "receipts", json!({})).await;
        if ra.as_array().unwrap().len() == 1 {
            assert_eq!(ra[0]["id"], req_id);
            assert_eq!(ra[0]["outcome"], "agreed");
            assert_eq!(ra[0]["option"], 2);
            let rb = mcp_call(None, &tok_b, 5, "receipt", json!({ "id": req_id })).await;
            assert_eq!(rb["id"], req_id);
            assert_eq!(rb["outcome"], "agreed");
            assert_eq!(rb["option"], 2);
            break;
        }
        assert!(
            Instant::now() < release_deadline,
            "timed out waiting for remote MCP receipt"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // 8. Remote MCP agent can also run practice_decision
    let prac = mcp_call(
        Some("https://claude.ai"),
        &tok_a,
        6,
        "practice_decision",
        json!({}),
    )
    .await;
    assert_eq!(prac["practice"], true);
    assert_eq!(prac["status"], "awaiting_result");
}

#[tokio::test]
async fn bounded_graceful_shutdown_closes_active_sse_and_exits_cleanly() {
    use std::io::Read as _;
    use std::process::Stdio;

    struct ShutdownTestGuard {
        root: PathBuf,
        dir: PathBuf,
        pg_port: u16,
        child: Option<std::process::Child>,
    }

    impl Drop for ShutdownTestGuard {
        fn drop(&mut self) {
            if let Some(mut child) = self.child.take()
                && child.try_wait().ok().flatten().is_none()
            {
                let _ = child.kill();
                let _ = child.wait();
            }
            let _ = Command::new("python3")
                .args(["bin/local-db.py", "stop"])
                .current_dir(&self.root)
                .env("PV_STATE_DIR", &self.dir)
                .env("PV_DB_PORT", self.pg_port.to_string())
                .output();
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    let root = product_root();
    let short = &Uuid::new_v4().simple().to_string()[..8];
    let dir = PathBuf::from(format!("/tmp/pv-sd-{short}"));
    fs::create_dir_all(&dir).unwrap();
    let pg_port = 55641u16;
    let up = Command::new("python3")
        .args(["bin/local-db.py", "up"])
        .current_dir(&root)
        .env("PV_STATE_DIR", &dir)
        .env("PV_DB_PORT", pg_port.to_string())
        .output()
        .unwrap();
    assert!(up.status.success(), "local-db up failed");

    let mut guard = ShutdownTestGuard {
        root: root.clone(),
        dir: dir.clone(),
        pg_port,
        child: None,
    };

    let admin_settings =
        DbSettings::for_socket(dir.join("socket"), pg_port, DbRole::Admin, "pocketvegas");
    pv_admin::migrate::run_migrate(&admin_settings, &root.join("db/migrations"))
        .await
        .expect("migrate");

    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let api_port = free.local_addr().unwrap().port();
    drop(free);
    let origin = format!("http://127.0.0.1:{api_port}");

    // Use a 10s drain_timeout so we prove clean shutdown happens well before the
    // deadline (< 5s) rather than hitting the forced drain timeout.
    let child = Command::new(env!("CARGO_BIN_EXE_pv-api"))
        .current_dir(&root)
        .env("PV_STATE_DIR", &dir)
        .env("PV_DB_PORT", pg_port.to_string())
        .env("PV_BIND", "127.0.0.1")
        .env("PV_PORT", api_port.to_string())
        .env("PV_ORIGIN", &origin)
        .env("PV_SHUTDOWN_TIMEOUT_SECONDS", "10")
        .env_remove("PV_API_DATABASE_URL")
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn pv-api");
    guard.child = Some(child);

    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let start_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(r) = http.get(format!("{origin}/api/v1/notice")).send().await
            && r.status().is_success()
        {
            break;
        }
        assert!(Instant::now() < start_deadline, "pv-api did not start");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    wait_for_sse_listener(&admin_settings).await;

    let mut owner = ApiClient::new(&origin, None);
    owner.signup("Shutdown Owner", "sd_owner").await;

    // Hold open BOTH an active authenticated SSE stream AND an idle HTTP/1.1 keep-alive socket.
    let mut sse = http
        .get(format!("{origin}/api/v1/events"))
        .header("Cookie", owner.cookie.as_ref().unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(sse.status().as_u16(), 200);
    let mut sse_buf = String::new();
    read_sse_until(&mut sse, &mut sse_buf, ": connected\n\n").await;

    let keepalive_resp = http
        .get(format!("{origin}/api/v1/notice"))
        .header("Connection", "keep-alive")
        .send()
        .await
        .unwrap();
    assert_eq!(keepalive_resp.status().as_u16(), 200);
    let _ = keepalive_resp.bytes().await.unwrap();

    // Send SIGTERM and verify SSE closes cleanly and process exits with code 0 well before drain_timeout.
    let pid = guard.child.as_ref().unwrap().id();
    let sig_start = Instant::now();
    let kill_st = Command::new("kill")
        .args(["-TERM", &pid.to_string()])
        .status()
        .unwrap();
    assert!(kill_st.success());

    let shutdown_deadline = Instant::now() + Duration::from_secs(5);

    // Active SSE stream must close cleanly (EOF) without timing out or erroring.
    loop {
        match tokio::time::timeout_at(shutdown_deadline, sse.chunk()).await {
            Ok(Ok(Some(_))) => continue,
            Ok(Ok(None)) => break,
            Ok(Err(e)) => panic!("SSE stream errored instead of closing cleanly on SIGTERM: {e}"),
            Err(_) => panic!("SSE stream did not close within 5s of SIGTERM"),
        }
    }

    let child = guard.child.as_mut().unwrap();
    let exit_status = loop {
        if let Some(st) = child.try_wait().unwrap() {
            break st;
        }
        assert!(
            Instant::now() < shutdown_deadline,
            "pv-api hung on SIGTERM with active SSE stream"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    };
    let elapsed = sig_start.elapsed();

    let mut stderr_buf = String::new();
    if let Some(mut stderr) = child.stderr.take() {
        let _ = stderr.read_to_string(&mut stderr_buf);
    }

    assert_eq!(
        exit_status.code(),
        Some(0),
        "expected clean exit code 0 on SIGTERM, got {exit_status:?} after {elapsed:?}; stderr={stderr_buf}"
    );
    assert!(
        elapsed < Duration::from_secs(5),
        "shutdown exceeded 5s bound: {elapsed:?}; stderr={stderr_buf}"
    );
    assert!(
        !stderr_buf.contains("Shutdown drain deadline"),
        "pv-api hit drain deadline instead of draining cleanly: {stderr_buf}"
    );

    // Intake must be stopped once shutdown completes.
    let fresh_http = Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap();
    assert!(
        fresh_http
            .get(format!("{origin}/api/v1/notice"))
            .send()
            .await
            .is_err(),
        "expected intake to be stopped after SIGTERM shutdown"
    );
}

#[tokio::test]
async fn oauth_hardening_cors_strict_mcp_and_client_reap() {
    let env = TestEnv::start(55644, AppMode::Full, false, false).await;
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    // 1. Register two dynamic OAuth clients (one active, one stale & unreferenced)
    let callback = "https://claude.ai/api/mcp/auth_callback";
    let reg_active: Value = http
        .post(format!("{}/oauth/register", env.origin))
        .json(&json!({
            "client_name": "Claude Web",
            "redirect_uris": [callback]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let active_cid = reg_active["client_id"].as_str().unwrap().to_string();

    let reg_stale: Value = http
        .post(format!("{}/oauth/register", env.origin))
        .json(&json!({
            "client_name": "Stale Client",
            "redirect_uris": [callback]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let stale_cid = reg_stale["client_id"].as_str().unwrap().to_string();

    let mut owner = ApiClient::new(&env.origin, None);
    owner.signup("OAuth Alice", "oauth_alice").await;
    let dots_ag = owner
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Dots",
                "host": "dots",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let remote_ag = owner
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Remote",
                "host": "remote-mcp",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let dots_pair = dots_ag["pairingCode"].as_str().unwrap().to_string();
    let remote_pair = remote_ag["pairingCode"].as_str().unwrap().to_string();

    let verifier = "oauth-hardening-pkce-verifier-0123456789abcdef0123456789";
    let challenge = sha256_b64url(verifier);

    // 2. Cross-host pairing isolation: DCR client CANNOT redeem a `dots` code, and Dots CANNOT redeem a `remote-mcp` code!
    let cross_dots_by_dcr = http
        .post(format!("{}/oauth/authorize", env.origin))
        .header("Origin", &env.origin)
        .form(&[
            ("client_id", active_cid.as_str()),
            ("redirect_uri", callback),
            ("response_type", "code"),
            ("code_challenge_method", "S256"),
            ("code_challenge", challenge.as_str()),
            ("state", "st-cross-1"),
            ("pair", dots_pair.as_str()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(cross_dots_by_dcr.status().as_u16(), 401);

    let cross_remote_by_dots = http
        .post(format!("{}/oauth/authorize", env.origin))
        .header("Origin", &env.origin)
        .form(&[
            ("client_id", "pocketvegas-dots"),
            (
                "redirect_uri",
                "https://chatgpt.com/connector_platform_oauth_redirect",
            ),
            ("response_type", "code"),
            ("code_challenge_method", "S256"),
            ("code_challenge", challenge.as_str()),
            ("state", "st-cross-2"),
            ("pair", remote_pair.as_str()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(cross_remote_by_dots.status().as_u16(), 401);

    // 3. Whitespace-padded pairing code is trimmed server-side and succeeds for matching `remote-mcp` host
    let padded_pair = format!("  {remote_pair}\n ");
    let auth_ok = http
        .post(format!("{}/oauth/authorize", env.origin))
        .header("Origin", &env.origin)
        .form(&[
            ("client_id", active_cid.as_str()),
            ("redirect_uri", callback),
            ("response_type", "code"),
            ("code_challenge_method", "S256"),
            ("code_challenge", challenge.as_str()),
            ("state", "st-pad-1"),
            ("pair", padded_pair.as_str()),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(auth_ok.status().as_u16(), 303);
    let auth_code = url::Url::parse(auth_ok.headers().get("location").unwrap().to_str().unwrap())
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "code")
        .unwrap()
        .1
        .into_owned();

    let tok_body: Value = http
        .post(format!("{}/oauth/token", env.origin))
        .form(&[
            ("grant_type", "authorization_code"),
            ("client_id", active_cid.as_str()),
            ("redirect_uri", callback),
            ("code", auth_code.as_str()),
            ("code_verifier", verifier),
        ])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let access_tok = tok_body["access_token"].as_str().unwrap().to_string();

    // 4. OPTIONS /mcp CORS preflight & Access-Control-Allow-Origin headers
    let preflight_ok = http
        .request(reqwest::Method::OPTIONS, format!("{}/mcp", env.origin))
        .header("Origin", "https://claude.ai")
        .send()
        .await
        .unwrap();
    assert_eq!(preflight_ok.status().as_u16(), 204);
    assert_eq!(
        preflight_ok
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some("https://claude.ai")
    );
    assert!(
        preflight_ok
            .headers()
            .get("access-control-allow-methods")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .contains("POST")
    );

    let preflight_evil = http
        .request(reqwest::Method::OPTIONS, format!("{}/mcp", env.origin))
        .header("Origin", "https://evil.example")
        .send()
        .await
        .unwrap();
    assert_eq!(preflight_evil.status().as_u16(), 403);

    // 5. Hosted practice_decision returns a real non-null RFC 3339 releaseAt + CORS header
    let prac_resp = http
        .post(format!("{}/mcp", env.origin))
        .header("Origin", "https://claude.ai")
        .header("Authorization", format!("Bearer {access_tok}"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "practice_decision", "arguments": {} }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(prac_resp.status().as_u16(), 200);
    assert_eq!(
        prac_resp
            .headers()
            .get("access-control-allow-origin")
            .and_then(|v| v.to_str().ok()),
        Some("https://claude.ai")
    );
    let prac_rpc: Value = prac_resp.json().await.unwrap();
    let prac_val: Value =
        serde_json::from_str(prac_rpc["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let release_at = prac_val["releaseAt"]
        .as_str()
        .expect("hosted practice_decision must return non-null releaseAt");
    assert!(chrono::DateTime::parse_from_rfc3339(release_at).is_ok());

    // 6. answer_friend strictly rejects unknown fields
    let bad_af: Value = http
        .post(format!("{}/mcp", env.origin))
        .header("Authorization", format!("Bearer {access_tok}"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "answer_friend",
                "arguments": {
                    "id": Uuid::new_v4(),
                    "revision": 1,
                    "decision": "accepted",
                    "extraField": true
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_af["result"]["isError"], true);
    assert_eq!(bad_af["result"]["content"][0]["text"], "invalid_input");

    // 7. pv.reap() prunes unreferenced oauth_clients older than 24h while keeping active/referenced ones
    let admin_pool = env.settings(DbRole::Admin).build_pool().unwrap();
    let admin_db = admin_pool.get().await.unwrap();
    admin_db
        .execute(
            "UPDATE pv.oauth_clients SET created_at = clock_timestamp() - interval '25 hours' \
             WHERE client_id IN ($1, $2)",
            &[&active_cid, &stale_cid],
        )
        .await
        .unwrap();
    drop(admin_db);

    let dec_pool = env.settings(DbRole::Decision).build_pool().unwrap();
    let dec_db = dec_pool.get().await.unwrap();
    dec_db.execute("SELECT pv.reap()", &[]).await.unwrap();
    drop(dec_db);

    let admin_db = admin_pool.get().await.unwrap();
    let stale_exists: bool = admin_db
        .query_one(
            "SELECT EXISTS(SELECT 1 FROM pv.oauth_clients WHERE client_id=$1) AS ex",
            &[&stale_cid],
        )
        .await
        .unwrap()
        .get("ex");
    let active_exists: bool = admin_db
        .query_one(
            "SELECT EXISTS(SELECT 1 FROM pv.oauth_clients WHERE client_id=$1) AS ex",
            &[&active_cid],
        )
        .await
        .unwrap()
        .get("ex");
    assert!(
        !stale_exists,
        "stale unreferenced oauth_client must be reaped"
    );
    assert!(active_exists, "referenced oauth_client must be retained");
    drop(admin_db);

    // 8. Rate limiting triggers 429 on POST /oauth/authorize, POST /oauth/token, and POST /api/v1/pair
    let mut hit_auth_429 = false;
    for _ in 0..35 {
        let r = http
            .post(format!("{}/oauth/authorize", env.origin))
            .header("Origin", &env.origin)
            .form(&[
                ("client_id", active_cid.as_str()),
                ("redirect_uri", callback),
                ("response_type", "code"),
                ("code_challenge_method", "S256"),
                ("code_challenge", challenge.as_str()),
                ("state", "st-rl"),
                ("pair", "invalid-short"),
            ])
            .send()
            .await
            .unwrap();
        if r.status().as_u16() == 429 {
            hit_auth_429 = true;
            break;
        }
    }
    assert!(hit_auth_429, "POST /oauth/authorize must throttle at 429");

    let mut hit_tok_429 = false;
    for _ in 0..65 {
        let r = http
            .post(format!("{}/oauth/token", env.origin))
            .form(&[
                ("grant_type", "authorization_code"),
                ("client_id", active_cid.as_str()),
                ("redirect_uri", callback),
                ("code", "bad"),
                ("code_verifier", verifier),
            ])
            .send()
            .await
            .unwrap();
        if r.status().as_u16() == 429 {
            hit_tok_429 = true;
            break;
        }
    }
    assert!(hit_tok_429, "POST /oauth/token must throttle at 429");

    let mut hit_pair_429 = false;
    for _ in 0..35 {
        let r = http
            .post(format!("{}/api/v1/pair", env.origin))
            .json(&json!({ "code": "not-a-valid-pairing-code" }))
            .send()
            .await
            .unwrap();
        if r.status().as_u16() == 429 {
            hit_pair_429 = true;
            break;
        }
    }
    assert!(hit_pair_429, "POST /api/v1/pair must throttle at 429");
}

#[tokio::test]
async fn sse_revocation_connection_cap_and_listen_reconnect_resync() {
    let env = TestEnv::start(55645, AppMode::Full, false, false).await;
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    let mut s1 = ApiClient::new(&env.origin, None);
    let owner = s1.signup("SSE Owner", "sse_owner").await;
    let owner_id = Uuid::parse_str(owner["id"].as_str().unwrap()).unwrap();
    let owner_email = owner["email"].as_str().unwrap().to_string();

    // Open a second independent browser session for the same owner
    let mut s2 = ApiClient::new(&env.origin, None);
    let _ = s2
        .ok(
            "POST",
            "/login",
            Some(json!({ "email": owner_email, "password": "correct-horse-battery-staple" })),
        )
        .await;

    // 1. Per-owner SSE cap (8 concurrent streams max, 9th gets 429; dropping 1 frees a slot)
    let mut held_streams = Vec::new();
    for _ in 0..pv_api::events::MAX_SSE_PER_OWNER {
        let mut resp = http
            .get(format!("{}/api/v1/events", env.origin))
            .header("Cookie", s1.cookie.as_ref().unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200);
        let mut b = String::new();
        read_sse_until(&mut resp, &mut b, ": connected\n\n").await;
        held_streams.push(resp);
    }
    let ninth = http
        .get(format!("{}/api/v1/events", env.origin))
        .header("Cookie", s1.cookie.as_ref().unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(ninth.status().as_u16(), 429);

    // Drop held streams and verify slot release (poll instead of fixed sleep for CI headroom)
    let mut s1_stream = held_streams.pop().unwrap();
    held_streams.clear();
    let slot_deadline = Instant::now() + Duration::from_secs(3);
    let mut s2_stream = loop {
        let resp = http
            .get(format!("{}/api/v1/events", env.origin))
            .header("Cookie", s2.cookie.as_ref().unwrap())
            .send()
            .await
            .unwrap();
        if resp.status().as_u16() == 200 {
            break resp;
        }
        assert!(
            resp.status().as_u16() == 429 && Instant::now() < slot_deadline,
            "expected SSE slot release to return 200, got {}",
            resp.status()
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    };
    let mut s2_buf = String::new();
    read_sse_until(&mut s2_stream, &mut s2_buf, ": connected\n\n").await;

    // 2. Logging out session 1 immediately closes session 1's SSE stream, while session 2 stays open!
    let _ = s1.ok("POST", "/logout", Some(json!({}))).await;
    let closed_s1 = tokio::time::timeout(Duration::from_secs(5), async {
        while let Ok(Some(_)) = s1_stream.chunk().await {}
    })
    .await;
    assert!(
        closed_s1.is_ok(),
        "logout must close that session's SSE stream"
    );

    // 3. Terminating the Postgres LISTEN backend forces reconnect and emits `{"kind":"all"}` resync to s2!
    let admin_pool = env.settings(DbRole::Admin).build_pool().unwrap();
    let admin_db = admin_pool.get().await.unwrap();
    let terminated: i64 = admin_db
        .query_one(
            "SELECT count(*) AS n FROM ( \
               SELECT pg_terminate_backend(pid) FROM pg_stat_activity \
               WHERE application_name = 'pv-api-events' AND pid <> pg_backend_pid() \
             ) t",
            &[],
        )
        .await
        .unwrap()
        .get("n");
    assert!(terminated >= 1, "expected pv-api-events LISTEN connection");
    read_sse_until(&mut s2_stream, &mut s2_buf, "\"kind\":\"all\"").await;

    // 4. Cross-process owner suspension (via DB function pv.set_owner_suspension) closes s2's SSE stream!
    let suspended: Option<bool> = admin_db
        .query_one(
            "SELECT pv.set_owner_suspension($1, true) AS ok",
            &[&owner_id],
        )
        .await
        .unwrap()
        .get("ok");
    assert_eq!(suspended, Some(true));
    let closed_s2 = tokio::time::timeout(Duration::from_secs(5), async {
        while let Ok(Some(_)) = s2_stream.chunk().await {}
    })
    .await;
    assert!(
        closed_s2.is_ok(),
        "owner suspension must close active SSE streams via DB trigger"
    );
}

#[tokio::test]
async fn remote_local_bidirectional_interop_isolation_and_revocation() {
    let env = TestEnv::start(55646, AppMode::Full, false, false).await;
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    let mut alice = ApiClient::new(&env.origin, None);
    let mut bob = ApiClient::new(&env.origin, None);
    alice.signup("Interop Alice", "interop_alice").await;
    let bob_owner = bob.signup("Interop Bob", "interop_bob").await;

    let fr = alice
        .ok(
            "POST",
            "/friends",
            Some(json!({ "shareCode": bob_owner["shareCode"] })),
        )
        .await;
    let fid = fr["id"].as_str().unwrap().to_string();
    bob.ok(
        "PUT",
        &format!("/friends/{fid}"),
        Some(json!({ "decision": "accepted", "revision": 1 })),
    )
    .await;

    // Alice links remote_a1 (auto-selected as incomingAgentId), remote_a2 (unrelated), and muse_a (ineligible)
    let ag_a1 = alice
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Remote 1",
                "host": "remote-mcp",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let a1_id = ag_a1["id"].as_str().unwrap().to_string();
    let tok_a1 = alice
        .ok(
            "POST",
            &format!("/agents/{a1_id}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await["token"]
        .as_str()
        .unwrap()
        .to_string();

    let alice_me = alice.ok("GET", "/me", None).await;
    assert_eq!(
        alice_me["incomingAgentId"], a1_id,
        "remote-mcp agent with requests+receipts must auto-select as incomingAgentId when unset"
    );

    let ag_a2 = alice
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Remote 2",
                "host": "remote-mcp",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let a2_id = ag_a2["id"].as_str().unwrap().to_string();
    let tok_a2 = alice
        .ok(
            "POST",
            &format!("/agents/{a2_id}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await["token"]
        .as_str()
        .unwrap()
        .to_string();

    let ag_muse = alice
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Muse",
                "host": "muse",
                "scopes": ["friends"]
            })),
        )
        .await;
    let muse_id = ag_muse["id"].as_str().unwrap().to_string();
    let _ = alice
        .ok(
            "POST",
            &format!("/agents/{muse_id}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await;
    let (muse_inc_st, muse_inc_body) = alice
        .raw(
            "PUT",
            "/me/incoming-agent",
            Some(json!({ "agentId": muse_id })),
        )
        .await;
    assert_eq!(muse_inc_st, 409);
    assert_eq!(muse_inc_body["error"], "incoming_agent_unavailable");

    // Bob pairs local_b (auto-selected as incomingAgentId) + links remote_b1
    let ag_lb = bob
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Bob Local Codex",
                "host": "codex",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let lb_id = ag_lb["id"].as_str().unwrap().to_string();
    let mut anon = ApiClient::new(&env.origin, None);
    let pair_lb = anon
        .ok(
            "POST",
            "/pair",
            Some(json!({ "code": ag_lb["pairingCode"], "agentId": lb_id, "host": "codex" })),
        )
        .await;
    let mut local_b = ApiClient::new(&env.origin, Some(pair_lb["token"].as_str().unwrap().into()));

    let ag_rb1 = bob
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Bob Remote 1",
                "host": "remote-mcp",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let rb1_id = ag_rb1["id"].as_str().unwrap().to_string();
    let tok_rb1 = bob
        .ok(
            "POST",
            &format!("/agents/{rb1_id}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await["token"]
        .as_str()
        .unwrap()
        .to_string();

    // Verify PUT /me/incoming-agent can switch between remote_b1 and local_b cleanly
    let bob_sw1 = bob
        .ok(
            "PUT",
            "/me/incoming-agent",
            Some(json!({ "agentId": rb1_id })),
        )
        .await;
    assert_eq!(bob_sw1["incomingAgentId"], rb1_id);
    let bob_sw2 = bob
        .ok(
            "PUT",
            "/me/incoming-agent",
            Some(json!({ "agentId": lb_id })),
        )
        .await;
    assert_eq!(bob_sw2["incomingAgentId"], lb_id);

    let mcp_raw = |tok: &str, id: i32, tool: &str, args: Value| {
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
            r.json::<Value>().await.unwrap()
        }
    };
    let mcp_ok = |tok: &str, id: i32, tool: &str, args: Value| {
        let fut = mcp_raw(tok, id, tool, args);
        async move {
            let body = fut.await;
            assert!(
                body["result"].get("isError").is_none(),
                "MCP tool error: {body}"
            );
            serde_json::from_str::<Value>(body["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap()
        }
    };

    // =========================================================================
    // DIRECTION 1: Remote (/mcp remote_a1) -> Local (Bob's incoming_agent = local_b)
    // =========================================================================
    let key1 = Uuid::new_v4().to_string();
    let prop1 = Uuid::new_v4().to_string();
    let r1 = mcp_ok(
        &tok_a1,
        1,
        "create_request",
        json!({ "key": key1, "proposal": prop1, "friend": fid, "optionCount": 3, "accepted": [1, 2] }),
    )
    .await;
    let r1_id = r1["id"].as_str().unwrap().to_string();

    // Idempotent replay with same key succeeds
    let r1_replay = mcp_ok(
        &tok_a1,
        2,
        "create_request",
        json!({ "key": key1, "proposal": prop1, "friend": fid, "optionCount": 3, "accepted": [1, 2] }),
    )
    .await;
    assert_eq!(r1_replay["id"], r1_id);

    // Unrelated remote agent on Alice sees ZERO requests; local_b paired bearer (room=NULL) sees ZERO
    assert_eq!(
        mcp_ok(&tok_a2, 3, "list_requests", json!({}))
            .await
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        local_b
            .ok("GET", "/requests", None)
            .await
            .as_array()
            .unwrap()
            .len(),
        0
    );

    // local_b discovers it via /connector/conversations/inbox and claims a scoped pvr_ room bearer
    let inbox = local_b
        .ok("GET", "/connector/conversations/inbox", None)
        .await;
    let inbox_arr = inbox.as_array().unwrap();
    assert_eq!(inbox_arr.len(), 1);
    assert_eq!(inbox_arr[0]["id"], r1_id);
    assert_eq!(inbox_arr[0]["kind"], "request");

    let recv1 = local_b
        .ok(
            "POST",
            "/connector/conversations/receive",
            Some(json!({ "id": r1_id, "binding": random_token(), "kind": "request" })),
        )
        .await;
    let mut room_b1 = ApiClient::new(&env.origin, Some(recv1["token"].as_str().unwrap().into()));
    room_b1
        .ok(
            "PUT",
            &format!("/requests/{r1_id}/approval"),
            Some(json!({ "decision": "approve", "revision": 1, "accepted": [2, 3] })),
        )
        .await;

    let decided = wait_for_decisions(&env.settings(DbRole::Decision), 1).await;
    assert_eq!(decided.len(), 1);
    let dl = Instant::now() + Duration::from_secs(5);
    loop {
        let rcpts_a = mcp_ok(&tok_a1, 4, "receipts", json!({})).await;
        if rcpts_a.as_array().unwrap().len() == 1 {
            assert_eq!(rcpts_a[0]["id"], r1_id);
            assert_eq!(rcpts_a[0]["outcome"], "agreed");
            assert_eq!(rcpts_a[0]["option"], 2);
            let rcpt_b = room_b1.ok("GET", &format!("/receipts/{r1_id}"), None).await;
            assert_eq!(rcpt_b["id"], r1_id);
            assert_eq!(rcpt_b["outcome"], "agreed");
            assert_eq!(rcpt_b["option"], 2);
            break;
        }
        assert!(
            Instant::now() < dl,
            "timed out waiting for Direction 1 receipt"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Isolation check: unrelated remote_a2 sees ZERO receipts; local_b paired bearer sees ZERO receipts/deliveries
    assert_eq!(
        mcp_ok(&tok_a2, 5, "receipts", json!({}))
            .await
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        local_b
            .ok("GET", "/receipts", None)
            .await
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        local_b
            .ok("GET", "/connector/deliveries", None)
            .await
            .as_array()
            .unwrap()
            .len(),
        0
    );

    // Direction 1: disjoint no_agreement
    let r1_dis = mcp_ok(
        &tok_a1,
        6,
        "create_request",
        json!({ "friend": fid, "optionCount": 3, "accepted": [1] }),
    )
    .await;
    let r1_dis_id = r1_dis["id"].as_str().unwrap().to_string();
    let recv_dis = local_b
        .ok(
            "POST",
            "/connector/conversations/receive",
            Some(json!({ "id": r1_dis_id, "binding": random_token(), "kind": "request" })),
        )
        .await;
    let mut room_b_dis = ApiClient::new(
        &env.origin,
        Some(recv_dis["token"].as_str().unwrap().into()),
    );
    room_b_dis
        .ok(
            "PUT",
            &format!("/requests/{r1_dis_id}/approval"),
            Some(json!({ "decision": "approve", "revision": 1, "accepted": [2, 3] })),
        )
        .await;
    assert_eq!(
        wait_for_decisions(&env.settings(DbRole::Decision), 1)
            .await
            .len(),
        1
    );
    let dl = Instant::now() + Duration::from_secs(5);
    loop {
        let rcpt_raw = mcp_raw(&tok_a1, 7, "receipt", json!({ "id": r1_dis_id })).await;
        if rcpt_raw["result"].get("isError").is_none() {
            let v: Value =
                serde_json::from_str(rcpt_raw["result"]["content"][0]["text"].as_str().unwrap())
                    .unwrap();
            assert_eq!(v["outcome"], "no_agreement");
            assert!(v["option"].is_null());
            let rb = room_b_dis
                .ok("GET", &format!("/receipts/{r1_dis_id}"), None)
                .await;
            assert_eq!(rb["outcome"], "no_agreement");
            assert!(rb["option"].is_null());
            // Unrelated local room_b1 CANNOT read r1_dis_id!
            let (st_leak, _) = room_b1
                .raw("GET", &format!("/receipts/{r1_dis_id}"), None)
                .await;
            assert_eq!(st_leak, 404);
            break;
        }
        assert!(
            Instant::now() < dl,
            "timed out waiting for Direction 1 no_agreement"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Direction 1: local decline
    let r1_dec = mcp_ok(
        &tok_a1,
        8,
        "create_request",
        json!({ "friend": fid, "optionCount": 2, "accepted": [1] }),
    )
    .await;
    let r1_dec_id = r1_dec["id"].as_str().unwrap().to_string();
    let recv_dec = local_b
        .ok(
            "POST",
            "/connector/conversations/receive",
            Some(json!({ "id": r1_dec_id, "binding": random_token(), "kind": "request" })),
        )
        .await;
    let mut room_b_dec = ApiClient::new(
        &env.origin,
        Some(recv_dec["token"].as_str().unwrap().into()),
    );
    room_b_dec
        .ok(
            "PUT",
            &format!("/requests/{r1_dec_id}/approval"),
            Some(json!({ "decision": "decline", "revision": 1 })),
        )
        .await;
    let a1_reqs = mcp_ok(&tok_a1, 9, "list_requests", json!({})).await;
    let dec_row = a1_reqs
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == r1_dec_id)
        .unwrap();
    assert_eq!(dec_row["status"], "declined");

    // Direction 1: remote withdraw_request
    let r1_wd = mcp_ok(
        &tok_a1,
        10,
        "create_request",
        json!({ "friend": fid, "optionCount": 2, "accepted": [1] }),
    )
    .await;
    let r1_wd_id = r1_wd["id"].as_str().unwrap().to_string();
    // Unrelated remote_a2 cannot withdraw r1_wd_id
    let a2_wd = mcp_raw(
        &tok_a2,
        11,
        "withdraw_request",
        json!({ "id": r1_wd_id, "revision": 1 }),
    )
    .await;
    assert_eq!(a2_wd["result"]["isError"], true);
    let a1_wd = mcp_ok(
        &tok_a1,
        12,
        "withdraw_request",
        json!({ "id": r1_wd_id, "revision": 1 }),
    )
    .await;
    assert_eq!(a1_wd["withdrawn"], true);
    assert_eq!(
        local_b
            .ok("GET", "/connector/conversations/inbox", None)
            .await
            .as_array()
            .unwrap()
            .len(),
        0
    );

    // =========================================================================
    // DIRECTION 2: Local (local_b) -> Remote (/mcp, Alice's incoming_agent = remote_a1)
    // =========================================================================
    // 2a. Meeting route targeting remote receiver MUST fail cleanly with 409 meeting_route_unavailable
    let (route_st, route_body) = local_b
        .raw("GET", &format!("/meetings/route/{fid}"), None)
        .await;
    assert_eq!(route_st, 409);
    assert_eq!(route_body["error"], "meeting_route_unavailable");

    // 2b. Numbered request agreement + isolation
    let d2_start = local_b
        .ok(
            "POST",
            "/connector/conversations/start",
            Some(json!({
                "kind": "request",
                "binding": random_token(),
                "input": {
                    "key": Uuid::new_v4(),
                    "friend": fid,
                    "proposal": Uuid::new_v4(),
                    "optionCount": 3,
                    "accepted": [2, 3]
                }
            })),
        )
        .await;
    let d2_id = d2_start["id"].as_str().unwrap().to_string();
    let mut room_b2 = ApiClient::new(
        &env.origin,
        Some(d2_start["token"].as_str().unwrap().into()),
    );

    // Designated remote_a1 sees it; unrelated remote_a2 sees ZERO and cannot answer!
    let a1_list = mcp_ok(&tok_a1, 13, "list_requests", json!({})).await;
    assert!(
        a1_list
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["id"] == d2_id && x["direction"] == "received")
    );
    assert_eq!(
        mcp_ok(&tok_a2, 14, "list_requests", json!({}))
            .await
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let a2_hijack = mcp_raw(
        &tok_a2,
        15,
        "answer_request",
        json!({ "id": d2_id, "revision": 1, "decision": "approve", "accepted": [1, 2] }),
    )
    .await;
    assert_eq!(a2_hijack["result"]["isError"], true);
    assert_eq!(
        local_b
            .ok("GET", "/requests", None)
            .await
            .as_array()
            .unwrap()
            .len(),
        0
    );

    let a1_ans = mcp_ok(
        &tok_a1,
        16,
        "answer_request",
        json!({ "id": d2_id, "revision": 1, "decision": "approve", "accepted": [1, 2] }),
    )
    .await;
    assert_eq!(a1_ans["approved"], true);

    assert_eq!(
        wait_for_decisions(&env.settings(DbRole::Decision), 1)
            .await
            .len(),
        1
    );
    let dl = Instant::now() + Duration::from_secs(5);
    loop {
        let rcpt_raw = mcp_raw(&tok_a1, 17, "receipt", json!({ "id": d2_id })).await;
        if rcpt_raw["result"].get("isError").is_none() {
            let ra: Value =
                serde_json::from_str(rcpt_raw["result"]["content"][0]["text"].as_str().unwrap())
                    .unwrap();
            assert_eq!(ra["id"], d2_id);
            assert_eq!(ra["outcome"], "agreed");
            assert_eq!(ra["option"], 2);
            let rb = room_b2.ok("GET", &format!("/receipts/{d2_id}"), None).await;
            assert_eq!(rb["id"], d2_id);
            assert_eq!(rb["outcome"], "agreed");
            assert_eq!(rb["option"], 2);
            // Unrelated local room_b1 & unrelated remote_a2 see ZERO!
            let (st_l, _) = room_b1
                .raw("GET", &format!("/receipts/{d2_id}"), None)
                .await;
            assert_eq!(st_l, 404);
            let a2_rcpt = mcp_raw(&tok_a2, 18, "receipt", json!({ "id": d2_id })).await;
            assert_eq!(a2_rcpt["result"]["isError"], true);
            break;
        }
        assert!(
            Instant::now() < dl,
            "timed out waiting for Direction 2 receipt"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // 2c. Disjoint no_agreement
    let d2_dis = local_b
        .ok(
            "POST",
            "/connector/conversations/start",
            Some(json!({
                "kind": "request",
                "binding": random_token(),
                "input": {
                    "key": Uuid::new_v4(),
                    "friend": fid,
                    "proposal": Uuid::new_v4(),
                    "optionCount": 3,
                    "accepted": [1]
                }
            })),
        )
        .await;
    let d2_dis_id = d2_dis["id"].as_str().unwrap().to_string();
    let mut room_b_d2dis =
        ApiClient::new(&env.origin, Some(d2_dis["token"].as_str().unwrap().into()));
    mcp_ok(
        &tok_a1,
        19,
        "answer_request",
        json!({ "id": d2_dis_id, "revision": 1, "decision": "approve", "accepted": [3] }),
    )
    .await;
    assert_eq!(
        wait_for_decisions(&env.settings(DbRole::Decision), 1)
            .await
            .len(),
        1
    );
    let dl = Instant::now() + Duration::from_secs(5);
    loop {
        let rcpt_raw = mcp_raw(&tok_a1, 20, "receipt", json!({ "id": d2_dis_id })).await;
        if rcpt_raw["result"].get("isError").is_none() {
            let ra: Value =
                serde_json::from_str(rcpt_raw["result"]["content"][0]["text"].as_str().unwrap())
                    .unwrap();
            assert_eq!(ra["outcome"], "no_agreement");
            assert!(ra["option"].is_null());
            let rb = room_b_d2dis
                .ok("GET", &format!("/receipts/{d2_dis_id}"), None)
                .await;
            assert_eq!(rb["outcome"], "no_agreement");
            assert!(rb["option"].is_null());
            break;
        }
        assert!(
            Instant::now() < dl,
            "timed out waiting for Direction 2 no_agreement"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // 2d. Local withdrawal before remote answer
    let d2_wd = local_b
        .ok(
            "POST",
            "/connector/conversations/start",
            Some(json!({
                "kind": "request",
                "binding": random_token(),
                "input": {
                    "key": Uuid::new_v4(),
                    "friend": fid,
                    "proposal": Uuid::new_v4(),
                    "optionCount": 2,
                    "accepted": [1]
                }
            })),
        )
        .await;
    let d2_wd_id = d2_wd["id"].as_str().unwrap().to_string();
    let mut room_b_wd = ApiClient::new(&env.origin, Some(d2_wd["token"].as_str().unwrap().into()));
    let wd_res = room_b_wd
        .ok(
            "PUT",
            &format!("/requests/{d2_wd_id}/approval"),
            Some(json!({ "decision": "withdraw", "revision": 1 })),
        )
        .await;
    assert_eq!(wd_res["withdrawn"], true);
    let a1_wd_list = mcp_ok(&tok_a1, 21, "list_requests", json!({})).await;
    assert!(
        a1_wd_list
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["id"] == d2_wd_id && x["status"] == "withdrawn")
    );

    // 2e. Revoking remote receiver before decision cutoff yields `unavailable` receipt!
    let d2_rev = local_b
        .ok(
            "POST",
            "/connector/conversations/start",
            Some(json!({
                "kind": "request",
                "binding": random_token(),
                "input": {
                    "key": Uuid::new_v4(),
                    "friend": fid,
                    "proposal": Uuid::new_v4(),
                    "optionCount": 3,
                    "accepted": [1, 2]
                }
            })),
        )
        .await;
    let d2_rev_id = d2_rev["id"].as_str().unwrap().to_string();
    let mut room_b_rev =
        ApiClient::new(&env.origin, Some(d2_rev["token"].as_str().unwrap().into()));
    mcp_ok(
        &tok_a1,
        22,
        "answer_request",
        json!({ "id": d2_rev_id, "revision": 1, "decision": "approve", "accepted": [1, 2] }),
    )
    .await;
    // Alice revokes remote_a1 immediately before decision time
    let alice_agents = alice.ok("GET", "/agents", None).await;
    let a1_rev = alice_agents
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == a1_id)
        .unwrap()["revision"]
        .as_i64()
        .unwrap();
    alice
        .ok(
            "DELETE",
            &format!("/agents/{a1_id}"),
            Some(json!({ "revision": a1_rev })),
        )
        .await;
    assert_eq!(
        wait_for_decisions(&env.settings(DbRole::Decision), 1)
            .await
            .len(),
        1
    );
    let dl = Instant::now() + Duration::from_secs(5);
    loop {
        // Owner console (or local sender) reads the released unavailable receipt
        let rcpts = bob.ok("GET", "/receipts", None).await;
        if let Some(row) = rcpts
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == d2_rev_id)
        {
            assert_eq!(row["outcome"], "unavailable");
            assert!(row["option"].is_null());
            break;
        }
        assert!(
            Instant::now() < dl,
            "timed out waiting for revoked unavailable receipt"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // Also verify room_b_rev can no longer act because conversation authority was invalidated
    let (rev_st, _) = room_b_rev
        .raw("GET", &format!("/receipts/{d2_rev_id}"), None)
        .await;
    assert_eq!(rev_st, 403);

    // =========================================================================
    // Backward-compatible Remote -> Remote with incomingAgentId = null
    // =========================================================================
    bob.ok(
        "PUT",
        "/me/incoming-agent",
        Some(json!({ "agentId": Value::Null })),
    )
    .await;
    let rr_req = mcp_ok(
        &tok_a2,
        23,
        "create_request",
        json!({ "friend": fid, "optionCount": 2, "accepted": [1, 2] }),
    )
    .await;
    let rr_id = rr_req["id"].as_str().unwrap().to_string();
    let rb1_list = mcp_ok(&tok_rb1, 24, "list_requests", json!({})).await;
    assert!(
        rb1_list
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["id"] == rr_id)
    );
    let rb1_ans = mcp_ok(
        &tok_rb1,
        25,
        "answer_request",
        json!({ "id": rr_id, "revision": 1, "decision": "approve", "accepted": [2] }),
    )
    .await;
    assert_eq!(rb1_ans["approved"], true);
}

#[tokio::test]
async fn auth_deeplink_destinations_preserved_and_validated() {
    let env = TestEnv::start_with_google(55647, AppMode::Full, true, false, true).await;
    let http = Client::builder().build().unwrap();
    let notice: Value = http
        .get(format!("{}/api/v1/notice", env.origin))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // 1. Email verification end-to-end preserves agents/link/cursor, friends/add/@<handle>,
    //    and canonical 35-char default pv_<hex> handles.
    for (idx, (email, handle, dest)) in [
        (
            "cursor-link@example.invalid",
            "cursor_dest_user",
            "agents/link/cursor",
        ),
        (
            "friend-invite@example.invalid",
            "invite_dest_user",
            "friends/add/@alice_42",
        ),
        (
            "default-handle@example.invalid",
            "default_dest_user",
            "friends/add/@pv_0123456789abcdef0123456789abcdef",
        ),
    ]
    .iter()
    .enumerate()
    {
        let start_resp = http
            .post(format!("{}/api/v1/auth/email/start", env.origin))
            .header("Origin", &env.origin)
            .json(&json!({ "email": email, "destination": dest }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            start_resp.status().as_u16(),
            202,
            "email start failed for case {idx} ({dest})"
        );
        let tok = env.mailer.last_token();
        let open_resp = http
            .post(format!("{}/api/v1/auth/email/open", env.origin))
            .header("Origin", &env.origin)
            .json(&json!({ "token": tok }))
            .send()
            .await
            .unwrap();
        assert_eq!(open_resp.status().as_u16(), 200);
        let email_cookie = open_resp
            .headers()
            .get("set-cookie")
            .unwrap()
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();
        let pending: Value = http
            .get(format!("{}/api/v1/auth/email/pending", env.origin))
            .header("Cookie", &email_cookie)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(pending["destination"], *dest);
        let created: Value = http
            .post(format!("{}/api/v1/signup", env.origin))
            .header("Origin", &env.origin)
            .header("Cookie", &email_cookie)
            .json(&json!({
                "name": format!("Dest Owner {idx}"),
                "draftId": pending["draftId"],
                "password": "deep-link-passphrase-1234",
                "handle": handle,
                "termsVersion": notice["termsVersion"],
                "privacyVersion": notice["privacyVersion"],
                "agreementAccepted": true,
                "consentVersion": notice["version"],
                "consentAllowed": true,
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(created["handle"], *handle);
        assert_eq!(created["destination"], *dest);
    }

    // 2. Google auth start accepts desk, agents/link, all 12 host slugs, and canonical friend invites,
    //    and persists the exact destination in pv.google_auth_flows.
    let admin_pool = env.settings(DbRole::Admin).build_pool().unwrap();
    let admin = admin_pool.get().await.unwrap();
    let mut google_dests = vec![
        "desk".to_string(),
        "agents/link".to_string(),
        "friends/add/@alice_42".to_string(),
        "friends/add/@pv_0123456789abcdef0123456789abcdef".to_string(),
    ];
    for host in pv_core::input::SUPPORTED_HOSTS {
        google_dests.push(format!("agents/link/{host}"));
    }
    for dest in &google_dests {
        let resp = http
            .post(format!("{}/api/v1/auth/google/start", env.origin))
            .header("Origin", &env.origin)
            .json(&json!({ "entry": "signup", "destination": dest }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status().as_u16(),
            200,
            "google start should accept {dest}"
        );
        let cookie_hdr = resp
            .headers()
            .get("set-cookie")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let secret = cookie_hdr
            .split(';')
            .next()
            .unwrap()
            .split_once('=')
            .unwrap()
            .1;
        let digest = pv_core::crypto::digest_hex(secret);
        let body: Value = resp.json().await.unwrap();
        assert!(
            body["url"]
                .as_str()
                .unwrap()
                .starts_with("https://accounts.google.com/o/oauth2/v2/auth")
        );
        let stored: String = admin
            .query_one(
                "SELECT destination FROM pv.google_auth_flows WHERE digest=$1",
                &[&digest],
            )
            .await
            .unwrap()
            .get("destination");
        assert_eq!(&stored, dest);
    }

    // 3. Both /auth/email/start and /auth/google/start reject invalid/unsafe destinations with 400 invalid_input.
    for bad in [
        "https://evil.example",
        "//evil.example",
        "agents/link/unknown",
        "agents/link/Cursor",
        "friends/add/@Alice",
        "friends/add/@ab",
        "friends/add/alice",
        "../settings",
        "desk?x=1",
    ] {
        let email_bad = http
            .post(format!("{}/api/v1/auth/email/start", env.origin))
            .header("Origin", &env.origin)
            .json(&json!({ "email": "bad-dest@example.invalid", "destination": bad }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            email_bad.status().as_u16(),
            400,
            "email start should reject {bad}"
        );
        let email_err: Value = email_bad.json().await.unwrap();
        assert_eq!(email_err["error"], "invalid_input");

        let google_bad = http
            .post(format!("{}/api/v1/auth/google/start", env.origin))
            .header("Origin", &env.origin)
            .json(&json!({ "entry": "login", "destination": bad }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            google_bad.status().as_u16(),
            400,
            "google start should reject {bad}"
        );
        let google_err: Value = google_bad.json().await.unwrap();
        assert_eq!(google_err["error"], "invalid_input");
    }
}

#[tokio::test]
async fn hosted_mcp_next_action_readiness_for_remote_mcp_and_muse() {
    let env = TestEnv::start(55648, AppMode::Full, false, false).await;
    let http = Client::builder().build().unwrap();

    let mut alice = ApiClient::new(&env.origin, None);
    let mut bob = ApiClient::new(&env.origin, None);
    alice.signup("Next Alice", "next_alice").await;
    let bob_owner = bob.signup("Next Bob", "next_bob").await;

    let mcp_raw = |token: String, id: i64, method: String, params: Value| {
        let http = http.clone();
        let origin = env.origin.clone();
        async move {
            let resp = http
                .post(format!("{origin}/mcp"))
                .header("Authorization", format!("Bearer {token}"))
                .header("Accept", "application/json")
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": method,
                    "params": params,
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status().as_u16(), 200);
            resp.json::<Value>().await.unwrap()
        }
    };
    let mcp_call_ok = |token: String, id: i64, name: &str, args: Value| {
        let fut = mcp_raw(
            token,
            id,
            "tools/call".into(),
            json!({ "name": name, "arguments": args }),
        );
        async move {
            let v = fut.await;
            assert_ne!(v["result"]["isError"], true, "unexpected MCP error: {v}");
            serde_json::from_str::<Value>(v["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap()
        }
    };

    // Link Alice remote-mcp and Alice muse via direct hosted Bearer tokens
    let ag_remote = alice
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Remote",
                "host": "remote-mcp",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let remote_id = ag_remote["id"].as_str().unwrap().to_string();
    let remote_tok = alice
        .ok(
            "POST",
            &format!("/agents/{remote_id}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await["token"]
        .as_str()
        .unwrap()
        .to_string();

    let ag_muse = alice
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Alice Muse",
                "host": "muse",
                "scopes": ["friends"]
            })),
        )
        .await;
    let muse_id = ag_muse["id"].as_str().unwrap().to_string();
    let muse_tok = alice
        .ok(
            "POST",
            &format!("/agents/{muse_id}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await["token"]
        .as_str()
        .unwrap()
        .to_string();

    // 1. tools/list advertises next_action with readOnlyHint: true
    let listed = mcp_raw(remote_tok.clone(), 1, "tools/list".into(), json!({})).await;
    let next_tool = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "next_action")
        .expect("next_action tool must be in hosted tools/list");
    assert_eq!(next_tool["annotations"]["readOnlyHint"], true);
    assert_eq!(
        next_tool["inputSchema"]["properties"]["goal"]["enum"],
        json!(["practice", "friend"])
    );

    // 2. Consent OFF -> next_action returns consent guidance
    let notice = alice.ok("GET", "/notice", None).await;
    let me0 = alice.ok("GET", "/me", None).await;
    alice
        .ok(
            "PUT",
            "/consent",
            Some(json!({
                "version": notice["version"],
                "allowed": false,
                "revision": me0["consent"]["revision"]
            })),
        )
        .await;
    let step_no_consent = mcp_call_ok(remote_tok.clone(), 2, "next_action", json!({})).await;
    assert_eq!(step_no_consent["title"], "Review processing consent");
    assert_eq!(step_no_consent["href"], "settings");
    assert!(!step_no_consent["detail"].as_str().unwrap().contains('—'));

    // 3. Consent ON -> practice ready (default goal omitted and explicit goal: "practice")
    let me1 = alice.ok("GET", "/me", None).await;
    alice
        .ok(
            "PUT",
            "/consent",
            Some(json!({
                "version": notice["version"],
                "allowed": true,
                "revision": me1["consent"]["revision"]
            })),
        )
        .await;
    let step_prac = mcp_call_ok(remote_tok.clone(), 3, "next_action", json!({})).await;
    assert_eq!(step_prac["title"], "Try a practice decision");
    assert_eq!(
        step_prac["prompt"],
        "Pick a dinner spot with the practice agent."
    );
    let step_prac_explicit = mcp_call_ok(
        remote_tok.clone(),
        4,
        "next_action",
        json!({ "goal": "practice" }),
    )
    .await;
    assert_eq!(step_prac_explicit["title"], "Try a practice decision");

    // 4. Friend goal progression: no friends -> friend without invite -> friend without receiver ->
    //    friend with local connector receiver -> friend with remote-mcp receiver!
    let step_no_friends = mcp_call_ok(
        remote_tok.clone(),
        5,
        "next_action",
        json!({ "goal": "friend" }),
    )
    .await;
    assert_eq!(step_no_friends["title"], "Connect with a friend");
    assert_eq!(step_no_friends["href"], "friends");

    // Add Bob, accept friendship, explicitly disable Bob's invite grant first
    let fr = alice
        .ok(
            "POST",
            "/friends",
            Some(json!({ "shareCode": bob_owner["shareCode"] })),
        )
        .await;
    let fid = fr["id"].as_str().unwrap().to_string();
    bob.ok(
        "PUT",
        &format!("/friends/{fid}"),
        Some(json!({ "decision": "accepted", "revision": 1 })),
    )
    .await;
    let bob_friends = bob.ok("GET", "/friends", None).await;
    let bob_grant_rev = bob_friends[0]["outgoing"]["revision"].as_i64().unwrap();
    bob.ok(
        "PUT",
        &format!("/friends/{fid}/access"),
        Some(json!({ "invite": false, "revision": bob_grant_rev })),
    )
    .await;
    let step_no_grant = mcp_call_ok(
        remote_tok.clone(),
        6,
        "next_action",
        json!({ "goal": "friend" }),
    )
    .await;
    assert_eq!(step_no_grant["title"], "Ask a friend to allow invitations");
    assert_eq!(step_no_grant["href"], "friends");

    // Bob enables invite grant, but has NO receiving agent yet
    bob.ok(
        "PUT",
        &format!("/friends/{fid}/access"),
        Some(json!({ "invite": true, "revision": bob_grant_rev + 1 })),
    )
    .await;
    let step_no_receiver = mcp_call_ok(
        remote_tok.clone(),
        7,
        "next_action",
        json!({ "goal": "friend" }),
    )
    .await;
    assert_eq!(step_no_receiver["title"], "Receiving agent unavailable");
    assert_eq!(step_no_receiver["href"], format!("friend/{fid}"));
    assert!(!step_no_receiver["detail"].as_str().unwrap().contains('—'));

    // Bob pairs a LOCAL connector (codex, auto-selected as incomingAgentId) -> Remote -> Local routable!
    let bob_local = bob
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Bob Codex",
                "host": "codex",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let mut anon = ApiClient::new(&env.origin, None);
    anon.ok(
        "POST",
        "/pair",
        Some(json!({ "code": bob_local["pairingCode"] })),
    )
    .await;
    let step_remote_to_local = mcp_call_ok(
        remote_tok.clone(),
        8,
        "next_action",
        json!({ "goal": "friend" }),
    )
    .await;
    assert_eq!(step_remote_to_local["title"], "Ask Alice Remote");
    assert_eq!(
        step_remote_to_local["prompt"],
        "Start a numbered decision with @next_bob."
    );
    assert!(
        !step_remote_to_local["detail"]
            .as_str()
            .unwrap()
            .contains('—')
    );

    // Bob switches incomingAgentId to a REMOTE MCP agent -> Remote -> Remote routable!
    bob.ok(
        "PUT",
        "/me/incoming-agent",
        Some(json!({ "agentId": Value::Null })),
    )
    .await;
    let step_cleared = mcp_call_ok(
        remote_tok.clone(),
        9,
        "next_action",
        json!({ "goal": "friend" }),
    )
    .await;
    assert_eq!(step_cleared["title"], "Receiving agent unavailable");

    let bob_remote = bob
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Bob Remote",
                "host": "remote-mcp",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let bob_remote_id = bob_remote["id"].as_str().unwrap().to_string();
    bob.ok(
        "POST",
        &format!("/agents/{bob_remote_id}/hosted"),
        Some(json!({ "revision": 1 })),
    )
    .await;
    let step_remote_to_remote = mcp_call_ok(
        remote_tok.clone(),
        10,
        "next_action",
        json!({ "goal": "friend" }),
    )
    .await;
    assert_eq!(step_remote_to_remote["title"], "Ask Alice Remote");
    assert_eq!(
        step_remote_to_remote["prompt"],
        "Start a numbered decision with @next_bob."
    );

    // 5. Muse Bearer token calling next_action -> accurate capability guidance
    for (req_id, goal) in [(11, "practice"), (12, "friend")] {
        let muse_step = mcp_call_ok(
            muse_tok.clone(),
            req_id,
            "next_action",
            json!({ "goal": goal }),
        )
        .await;
        assert_eq!(muse_step["title"], "Connect a decision-capable agent");
        assert_eq!(muse_step["href"], "agents/link");
        let detail = muse_step["detail"].as_str().unwrap();
        assert!(detail.contains("identity checks"));
        assert!(!detail.contains('—'));
    }

    // 6. Invalid goal and unknown fields fail cleanly with invalid_input
    for (req_id, bad_args) in [
        (13, json!({ "goal": "invalid" })),
        (14, json!({ "goal": "practice", "extra": true })),
    ] {
        let bad = mcp_raw(
            remote_tok.clone(),
            req_id,
            "tools/call".into(),
            json!({ "name": "next_action", "arguments": bad_args }),
        )
        .await;
        assert_eq!(bad["result"]["isError"], true, "expected MCP error: {bad}");
        assert_eq!(bad["result"]["content"][0]["text"], "invalid_input");
    }
}

#[tokio::test]
async fn hosted_mcp_prompts_list_get_and_validation() {
    let env = TestEnv::start(55649, AppMode::Full, false, false).await;
    let http = Client::builder().build().unwrap();

    let mut owner = ApiClient::new(&env.origin, None);
    owner.signup("Prompt Owner", "prompt_owner").await;
    let ag = owner
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Prompt Remote",
                "host": "remote-mcp",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let aid = ag["id"].as_str().unwrap().to_string();
    let tok = owner
        .ok(
            "POST",
            &format!("/agents/{aid}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await["token"]
        .as_str()
        .unwrap()
        .to_string();

    let mcp = |id: i64, method: &str, params: Value| {
        let http = http.clone();
        let url = format!("{}/mcp", env.origin);
        let tok = tok.clone();
        let method = method.to_string();
        async move {
            let resp = http
                .post(url)
                .header("Authorization", format!("Bearer {tok}"))
                .header("Accept", "application/json")
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": method,
                    "params": params,
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status().as_u16(), 200);
            resp.json::<Value>().await.unwrap()
        }
    };

    // 1. initialize advertises both tools and prompts capabilities
    let init = mcp(1, "initialize", json!({ "protocolVersion": "2025-11-25" })).await;
    assert_eq!(
        init["result"]["capabilities"]["tools"]["listChanged"],
        false
    );
    assert_eq!(
        init["result"]["capabilities"]["prompts"]["listChanged"],
        false
    );

    // 2. prompts/list returns the 4 privacy-safe hosted prompts with zero em-dashes
    let listed = mcp(2, "prompts/list", json!({})).await;
    let prompts = listed["result"]["prompts"].as_array().unwrap();
    assert_eq!(prompts.len(), 4);
    let names: Vec<&str> = prompts
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        vec![
            "practice_decision",
            "check_readiness",
            "decide_with_friend",
            "check_receipts",
        ]
    );
    assert!(!serde_json::to_string(&listed).unwrap().contains('—'));

    // 3. prompts/get happy paths for all 4 prompts
    let p_prac = mcp(3, "prompts/get", json!({ "name": "practice_decision" })).await;
    let prac_text = p_prac["result"]["messages"][0]["content"]["text"]
        .as_str()
        .unwrap();
    assert_eq!(p_prac["result"]["messages"][0]["role"], "user");
    assert_eq!(p_prac["result"]["messages"][0]["content"]["type"], "text");
    assert!(prac_text.contains("practice_decision"));
    assert!(prac_text.contains("awaiting_result"));
    assert!(!prac_text.contains('—'));

    let p_ready_def = mcp(4, "prompts/get", json!({ "name": "check_readiness" })).await;
    assert!(
        p_ready_def["result"]["messages"][0]["content"]["text"]
            .as_str()
            .unwrap()
            .contains("\"practice\"")
    );
    let p_ready_friend = mcp(
        5,
        "prompts/get",
        json!({ "name": "check_readiness", "arguments": { "goal": "friend" } }),
    )
    .await;
    assert!(
        p_ready_friend["result"]["messages"][0]["content"]["text"]
            .as_str()
            .unwrap()
            .contains("\"friend\"")
    );

    let p_decide = mcp(
        6,
        "prompts/get",
        json!({
            "name": "decide_with_friend",
            "arguments": { "friend": "@friend_alice", "options": "Ramen, Sushi, Tacos" }
        }),
    )
    .await;
    let decide_text = p_decide["result"]["messages"][0]["content"]["text"]
        .as_str()
        .unwrap();
    assert!(decide_text.contains("@friend_alice"));
    assert!(decide_text.contains("Ramen, Sushi, Tacos"));
    assert!(decide_text.contains("resolve_friend"));
    assert!(decide_text.contains("create_request"));
    assert!(decide_text.contains("Never send private option labels"));
    assert!(!decide_text.contains('—'));

    let p_rcpts = mcp(7, "prompts/get", json!({ "name": "check_receipts" })).await;
    let rcpts_text = p_rcpts["result"]["messages"][0]["content"]["text"]
        .as_str()
        .unwrap();
    assert!(rcpts_text.contains("list_requests"));
    assert!(rcpts_text.contains("receipts"));
    assert!(!rcpts_text.contains('—'));

    // 4. prompts/get validation errors return JSON-RPC -32602
    let unknown = mcp(8, "prompts/get", json!({ "name": "bogus_prompt" })).await;
    assert_eq!(unknown["error"]["code"], -32602);
    assert_eq!(unknown["error"]["message"], "Unknown prompt: bogus_prompt");

    for (req_id, bad_params) in [
        (9, json!({ "name": "decide_with_friend" })),
        (
            10,
            json!({ "name": "decide_with_friend", "arguments": { "friend": "  " } }),
        ),
        (
            11,
            json!({ "name": "check_readiness", "arguments": { "goal": "bogus" } }),
        ),
        (
            12,
            json!({ "name": "practice_decision", "arguments": { "extra": "1" } }),
        ),
        (
            13,
            json!({ "name": "decide_with_friend", "arguments": { "friend": "a".repeat(513) } }),
        ),
    ] {
        let err = mcp(req_id, "prompts/get", bad_params).await;
        assert_eq!(err["error"]["code"], -32602, "expected -32602: {err}");
    }
}

#[tokio::test]
async fn hosted_mcp_resources_list_read_and_readonly_invariant() {
    let env = TestEnv::start(55651, AppMode::Full, false, false).await;
    let http = Client::builder().build().unwrap();

    let mut owner = ApiClient::new(&env.origin, None);
    owner.signup("Resource Owner", "resource_owner").await;
    let ag = owner
        .ok(
            "POST",
            "/agents",
            Some(json!({
                "name": "Resource Remote",
                "host": "remote-mcp",
                "scopes": ["friends", "requests", "receipts"]
            })),
        )
        .await;
    let aid = ag["id"].as_str().unwrap().to_string();
    let tok = owner
        .ok(
            "POST",
            &format!("/agents/{aid}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await["token"]
        .as_str()
        .unwrap()
        .to_string();

    let mcp = |id: i64, method: &str, params: Value| {
        let http = http.clone();
        let url = format!("{}/mcp", env.origin);
        let tok = tok.clone();
        let method = method.to_string();
        async move {
            let resp = http
                .post(url)
                .header("Authorization", format!("Bearer {tok}"))
                .header("Accept", "application/json")
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "method": method,
                    "params": params,
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(resp.status().as_u16(), 200);
            resp.json::<Value>().await.unwrap()
        }
    };

    // 1. initialize advertises resources capability alongside tools and prompts
    let init = mcp(1, "initialize", json!({ "protocolVersion": "2025-11-25" })).await;
    assert_eq!(
        init["result"]["capabilities"]["resources"],
        json!({ "subscribe": false, "listChanged": false })
    );

    // 2. resources/list returns all 4 read-only URIs with zero em-dashes
    let listed = mcp(2, "resources/list", json!({})).await;
    let resources = listed["result"]["resources"].as_array().unwrap();
    assert_eq!(resources.len(), 4);
    let uris: Vec<&str> = resources
        .iter()
        .map(|r| r["uri"].as_str().unwrap())
        .collect();
    assert_eq!(
        uris,
        vec![
            "pocketvegas://privacy/contract",
            "pocketvegas://connection/status",
            "pocketvegas://readiness/practice",
            "pocketvegas://readiness/friend",
        ]
    );
    assert!(!serde_json::to_string(&listed).unwrap().contains('—'));

    // 3. resources/read privacy contract
    let priv_res = mcp(
        3,
        "resources/read",
        json!({ "uri": "pocketvegas://privacy/contract" }),
    )
    .await;
    let priv_c = &priv_res["result"]["contents"][0];
    assert_eq!(priv_c["uri"], "pocketvegas://privacy/contract");
    assert_eq!(priv_c["mimeType"], "text/markdown");
    let priv_md = priv_c["text"].as_str().unwrap();
    assert!(priv_md.contains("PocketVegas Privacy Contract"));
    assert!(!priv_md.contains('—'));

    // 4. resources/read connection/status MUST be strictly read-only (never sets verifiedAt!)
    let status_res = mcp(
        4,
        "resources/read",
        json!({ "uri": "pocketvegas://connection/status" }),
    )
    .await;
    let status_c = &status_res["result"]["contents"][0];
    assert_eq!(status_c["uri"], "pocketvegas://connection/status");
    assert_eq!(status_c["mimeType"], "application/json");
    let status_json: Value = serde_json::from_str(status_c["text"].as_str().unwrap()).unwrap();
    assert_eq!(status_json["id"], aid);
    assert_eq!(status_json["host"], "remote-mcp");
    assert_eq!(status_json["connected"], true);
    assert!(status_json["verifiedAt"].is_null());

    let owner_agents = owner.ok("GET", "/agents", None).await;
    let saved_agent = owner_agents
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == aid)
        .unwrap();
    assert!(
        saved_agent["verifiedAt"].is_null(),
        "reading pocketvegas://connection/status must not mutate verifiedAt"
    );

    // 5. resources/read readiness/practice and readiness/friend
    let prac_res = mcp(
        5,
        "resources/read",
        json!({ "uri": "pocketvegas://readiness/practice" }),
    )
    .await;
    let prac_json: Value =
        serde_json::from_str(prac_res["result"]["contents"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(prac_json["title"], "Try a practice decision");
    assert_eq!(
        prac_json["prompt"],
        "Pick a dinner spot with the practice agent."
    );

    let friend_res = mcp(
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
    assert_eq!(friend_json["title"], "Connect with a friend");
    assert_eq!(friend_json["href"], "friends");

    // 6. Invalid/unknown URIs return JSON-RPC -32602
    let unknown = mcp(7, "resources/read", json!({ "uri": "pocketvegas://nope" })).await;
    assert_eq!(unknown["error"]["code"], -32602);
    assert_eq!(
        unknown["error"]["message"],
        "Unknown resource: pocketvegas://nope"
    );

    for (req_id, bad) in [
        (8, json!({})),
        (9, json!({ "uri": "" })),
        (
            10,
            json!({ "uri": "pocketvegas://privacy/contract", "extra": true }),
        ),
        (
            11,
            json!({ "uri": format!("pocketvegas://{}", "x".repeat(257)) }),
        ),
    ] {
        let err = mcp(req_id, "resources/read", bad).await;
        assert_eq!(err["error"]["code"], -32602, "expected -32602: {err}");
    }
}

#[tokio::test]
async fn http_security_headers_coop_corp_permissions_and_hsts() {
    let env = TestEnv::start(55653, AppMode::Full, false, false).await;
    let http = Client::builder().build().unwrap();

    // Ensure index.html, og-card.png, and favicon.svg exist in the test web_dir
    let _ = fs::create_dir_all(env.dir.join("web"));
    fs::write(
        env.dir.join("web/index.html"),
        "<!doctype html><html><body>PocketVegas</body></html>",
    )
    .unwrap();
    fs::write(env.dir.join("web/og-card.png"), b"\x89PNG\r\n\x1a\n").unwrap();
    fs::write(env.dir.join("web/favicon.svg"), "<svg/>").unwrap();

    let expected_pp = "camera=(), microphone=(), geolocation=(), interest-cohort=()";

    // 1. HTML root /
    let root_resp = http.get(format!("{}/", env.origin)).send().await.unwrap();
    assert_eq!(root_resp.status().as_u16(), 200);
    let rh = root_resp.headers();
    assert_eq!(rh.get("x-frame-options").unwrap(), "DENY");
    assert_eq!(rh.get("permissions-policy").unwrap(), expected_pp);
    assert_eq!(rh.get("cross-origin-opener-policy").unwrap(), "same-origin");
    assert_eq!(
        rh.get("cross-origin-resource-policy").unwrap(),
        "same-origin"
    );
    assert_eq!(rh.get("x-content-type-options").unwrap(), "nosniff");
    assert!(rh.get("content-security-policy").is_some());
    assert!(
        rh.get("strict-transport-security").is_none(),
        "HSTS must not be sent on http:// origins"
    );

    // 2. JSON /api/v1/health
    let health_resp = http
        .get(format!("{}/api/v1/health", env.origin))
        .send()
        .await
        .unwrap();
    let hh = health_resp.headers();
    assert_eq!(hh.get("x-frame-options").unwrap(), "DENY");
    assert_eq!(hh.get("permissions-policy").unwrap(), expected_pp);
    assert_eq!(
        hh.get("cross-origin-resource-policy").unwrap(),
        "same-origin"
    );
    assert!(hh.get("cross-origin-opener-policy").is_none());
    assert!(hh.get("strict-transport-security").is_none());

    // 3. Cross-origin shareable / OAuth / MCP endpoints -> CORP: cross-origin
    for path in [
        "/og-card.png",
        "/favicon.svg",
        "/.well-known/oauth-authorization-server",
    ] {
        let resp = http
            .get(format!("{}{}", env.origin, path))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200, "GET {path} failed");
        let h = resp.headers();
        assert_eq!(h.get("x-frame-options").unwrap(), "DENY");
        assert_eq!(h.get("permissions-policy").unwrap(), expected_pp);
        assert_eq!(
            h.get("cross-origin-resource-policy").unwrap(),
            "cross-origin",
            "expected cross-origin CORP on {path}"
        );
        assert!(h.get("strict-transport-security").is_none());
    }

    let mcp_resp = http
        .post(format!("{}/mcp", env.origin))
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }))
        .send()
        .await
        .unwrap();
    let mh = mcp_resp.headers();
    assert_eq!(mh.get("x-frame-options").unwrap(), "DENY");
    assert_eq!(mh.get("permissions-policy").unwrap(), expected_pp);
    assert_eq!(
        mh.get("cross-origin-resource-policy").unwrap(),
        "cross-origin"
    );
    assert!(mh.get("strict-transport-security").is_none());

    // 4. Verify HTTPS origin enables Strict-Transport-Security via apply_defense_headers
    let mut https_headers = http::HeaderMap::new();
    https_headers.insert(
        http::header::CONTENT_TYPE,
        http::HeaderValue::from_static("text/html; charset=utf-8"),
    );
    pv_api::server::apply_defense_headers(&mut https_headers, "/", "https://pocketvegas.dev");
    assert_eq!(
        https_headers.get("strict-transport-security").unwrap(),
        "max-age=31536000; includeSubDomains"
    );
    assert_eq!(
        https_headers.get("cross-origin-opener-policy").unwrap(),
        "same-origin"
    );
}

#[tokio::test]
async fn oauth_and_mcp_hardening_retry_after_limits_and_error_hygiene() {
    let env = TestEnv::start(55655, AppMode::Full, false, false).await;
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    // Provision a hosted remote-mcp bearer token for authenticated /mcp checks
    let mut owner = ApiClient::new(&env.origin, None);
    owner.signup("Hardening Owner", "harden_owner").await;
    let agent = owner
        .ok(
            "POST",
            "/agents",
            Some(json!({ "name": "Remote MCP", "host": "remote-mcp", "scopes": ["friends"] })),
        )
        .await;
    let agent_id = agent["id"].as_str().unwrap();
    let minted = owner
        .ok(
            "POST",
            &format!("/agents/{agent_id}/hosted"),
            Some(json!({ "revision": 1 })),
        )
        .await;
    let mcp_token = minted["token"].as_str().unwrap().to_string();

    // 1. Oversized request bodies return clean 413 body_too_large without panic or detail leakage
    let oversized_oauth = "a".repeat(9000);
    let reg_413 = http
        .post(format!("{}/oauth/register", env.origin))
        .header("Content-Type", "application/json")
        .body(format!(r#"{{"client_name":"{oversized_oauth}"}}"#))
        .send()
        .await
        .unwrap();
    assert_eq!(reg_413.status().as_u16(), 413);
    assert_eq!(
        reg_413.json::<Value>().await.unwrap(),
        json!({ "error": "body_too_large" })
    );

    let tok_413 = http
        .post(format!("{}/oauth/token", env.origin))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(format!(
            "grant_type=authorization_code&code={oversized_oauth}"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(tok_413.status().as_u16(), 413);
    assert_eq!(
        tok_413.json::<Value>().await.unwrap(),
        json!({ "error": "body_too_large" })
    );

    let oversized_mcp = "b".repeat(17000);
    let mcp_413 = http
        .post(format!("{}/mcp", env.origin))
        .header("Origin", "https://claude.ai")
        .header("Authorization", format!("Bearer {mcp_token}"))
        .header("Content-Type", "application/json")
        .body(format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"ping","params":{{"pad":"{oversized_mcp}"}}}}"#
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_413.status().as_u16(), 413);
    assert_eq!(
        mcp_413.json::<Value>().await.unwrap(),
        json!({ "error": "body_too_large" })
    );

    // 2. Malformed JSON, Content-Type hygiene, and structured OAuth errors on /oauth/register & /oauth/token
    let reg_415 = http
        .post(format!("{}/oauth/register", env.origin))
        .header("Content-Type", "text/plain")
        .body("{}")
        .send()
        .await
        .unwrap();
    assert_eq!(reg_415.status().as_u16(), 415);
    assert_eq!(
        reg_415.json::<Value>().await.unwrap(),
        json!({ "error": "json_required" })
    );

    let reg_bad_json = http
        .post(format!("{}/oauth/register", env.origin))
        .header("Content-Type", "application/json")
        .body("{not-valid-json")
        .send()
        .await
        .unwrap();
    assert_eq!(reg_bad_json.status().as_u16(), 400);
    assert_eq!(
        reg_bad_json.json::<Value>().await.unwrap(),
        json!({ "error": "invalid_client_metadata" })
    );

    let reg_non_obj = http
        .post(format!("{}/oauth/register", env.origin))
        .header("Content-Type", "application/json")
        .body("[\"not-an-object\"]")
        .send()
        .await
        .unwrap();
    assert_eq!(reg_non_obj.status().as_u16(), 400);
    assert_eq!(
        reg_non_obj.json::<Value>().await.unwrap(),
        json!({ "error": "invalid_client_metadata" })
    );

    // Case-insensitive Content-Type with charset succeeds
    let reg_ok = http
        .post(format!("{}/oauth/register", env.origin))
        .header("Content-Type", "APPLICATION/JSON; charset=utf-8")
        .body(r#"{"client_name":"Case Test","redirect_uris":["https://claude.ai/api/mcp/auth_callback"]}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(reg_ok.status().as_u16(), 201);

    let tok_415 = http
        .post(format!("{}/oauth/token", env.origin))
        .header("Content-Type", "application/json")
        .body(r#"{"grant_type":"authorization_code"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(tok_415.status().as_u16(), 415);
    assert_eq!(
        tok_415.json::<Value>().await.unwrap(),
        json!({ "error": "form_required" })
    );

    let tok_bad_form = http
        .post(format!("{}/oauth/token", env.origin))
        .header(
            "Content-Type",
            "APPLICATION/X-WWW-FORM-URLENCODED; charset=UTF-8",
        )
        .body("{{{garbage")
        .send()
        .await
        .unwrap();
    assert_eq!(tok_bad_form.status().as_u16(), 400);
    assert_eq!(
        tok_bad_form.json::<Value>().await.unwrap(),
        json!({ "error": "unsupported_grant_type" })
    );

    // 3. Malformed JSON and invalid JSON-RPC envelopes on /mcp return spec-compliant JSON-RPC 2.0 errors + CORS
    let mcp_415 = http
        .post(format!("{}/mcp", env.origin))
        .header("Origin", "https://claude.ai")
        .header("Authorization", format!("Bearer {mcp_token}"))
        .header("Content-Type", "text/plain")
        .body("ping")
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_415.status().as_u16(), 415);
    assert_eq!(
        mcp_415
            .headers()
            .get("access-control-allow-origin")
            .unwrap(),
        "https://claude.ai"
    );
    assert_eq!(
        mcp_415.json::<Value>().await.unwrap(),
        json!({ "error": "json_required" })
    );

    let mcp_parse_err = http
        .post(format!("{}/mcp", env.origin))
        .header("Origin", "https://claude.ai")
        .header("Authorization", format!("Bearer {mcp_token}"))
        .header("Content-Type", "application/json")
        .body("{not-json")
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_parse_err.status().as_u16(), 400);
    assert_eq!(
        mcp_parse_err
            .headers()
            .get("access-control-allow-origin")
            .unwrap(),
        "https://claude.ai"
    );
    assert_eq!(
        mcp_parse_err.json::<Value>().await.unwrap(),
        json!({
            "jsonrpc": "2.0",
            "id": null,
            "error": { "code": -32700, "message": "Parse error" }
        })
    );

    for invalid_rpc in [
        json!([1, 2, 3]),
        json!({}),
        json!({ "jsonrpc": "1.0", "id": 1, "method": "ping" }),
        json!({ "jsonrpc": "2.0", "id": 1 }),
        json!({ "jsonrpc": "2.0", "id": {}, "method": "ping" }),
    ] {
        let r = http
            .post(format!("{}/mcp", env.origin))
            .header("Origin", "https://claude.ai")
            .header("Authorization", format!("Bearer {mcp_token}"))
            .json(&invalid_rpc)
            .send()
            .await
            .unwrap();
        assert_eq!(
            r.status().as_u16(),
            400,
            "expected 400 Invalid Request for {invalid_rpc}"
        );
        assert_eq!(
            r.json::<Value>().await.unwrap(),
            json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32600, "message": "Invalid Request" }
            })
        );
    }

    // Valid notification (jsonrpc: "2.0" + method, no id) returns 202 Accepted
    let mcp_notif = http
        .post(format!("{}/mcp", env.origin))
        .header("Authorization", format!("Bearer {mcp_token}"))
        .json(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_notif.status().as_u16(), 202);

    // Invalid params type & unknown tool return -32602 without echoing untrusted input
    let bad_params: Value = http
        .post(format!("{}/mcp", env.origin))
        .header("Authorization", format!("Bearer {mcp_token}"))
        .json(&json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": "bad" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        bad_params,
        json!({
            "jsonrpc": "2.0",
            "id": 7,
            "error": { "code": -32602, "message": "Invalid params" }
        })
    );

    let unknown_tool: Value = http
        .post(format!("{}/mcp", env.origin))
        .header("Authorization", format!("Bearer {mcp_token}"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": { "name": "<script>alert(1)</script>", "arguments": {} }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        unknown_tool,
        json!({
            "jsonrpc": "2.0",
            "id": 8,
            "error": { "code": -32602, "message": "Unknown tool" }
        })
    );

    // 4. Rate limiting on /oauth/register, /oauth/token, and /mcp returns 429 + numeric Retry-After (> 0)
    let assert_numeric_retry_after = |headers: &reqwest::header::HeaderMap, endpoint: &str| {
        let raw = headers
            .get("retry-after")
            .unwrap_or_else(|| panic!("{endpoint} 429 missing Retry-After header"))
            .to_str()
            .unwrap();
        let secs: u64 = raw
            .parse()
            .unwrap_or_else(|_| panic!("{endpoint} Retry-After must be numeric, got: {raw}"));
        assert!(secs >= 1, "{endpoint} Retry-After must be >= 1, got {secs}");
    };

    let mut hit_reg_429 = false;
    for _ in 0..35 {
        let r = http
            .post(format!("{}/oauth/register", env.origin))
            .header("Content-Type", "application/json")
            .body("{bad")
            .send()
            .await
            .unwrap();
        if r.status().as_u16() == 429 {
            assert_numeric_retry_after(r.headers(), "/oauth/register");
            assert_eq!(
                r.json::<Value>().await.unwrap(),
                json!({ "error": "try_again_later" })
            );
            hit_reg_429 = true;
            break;
        }
    }
    assert!(hit_reg_429, "POST /oauth/register must throttle at 429");

    let mut hit_tok_429 = false;
    for _ in 0..65 {
        let r = http
            .post(format!("{}/oauth/token", env.origin))
            .form(&[("grant_type", "authorization_code"), ("code", "bad")])
            .send()
            .await
            .unwrap();
        if r.status().as_u16() == 429 {
            assert_numeric_retry_after(r.headers(), "/oauth/token");
            assert_eq!(
                r.json::<Value>().await.unwrap(),
                json!({ "error": "try_again_later" })
            );
            hit_tok_429 = true;
            break;
        }
    }
    assert!(hit_tok_429, "POST /oauth/token must throttle at 429");

    let mut hit_mcp_429 = false;
    for _ in 0..125 {
        let r = http
            .post(format!("{}/mcp", env.origin))
            .header("Origin", "https://claude.ai")
            .header("Authorization", format!("Bearer {mcp_token}"))
            .json(&json!({ "jsonrpc": "2.0", "id": 99, "method": "ping" }))
            .send()
            .await
            .unwrap();
        if r.status().as_u16() == 429 {
            assert_numeric_retry_after(r.headers(), "/mcp");
            assert_eq!(
                r.headers().get("access-control-allow-origin").unwrap(),
                "https://claude.ai"
            );
            assert_eq!(
                r.json::<Value>().await.unwrap(),
                json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32000, "message": "try_again_later" }
                })
            );
            hit_mcp_429 = true;
            break;
        }
    }
    assert!(hit_mcp_429, "POST /mcp must throttle at 429");
}

#[tokio::test]
async fn a2a_agent_card_and_security_txt_discovery() {
    let env = TestEnv::start(55657, AppMode::Full, false, false).await;
    let http = Client::builder().build().unwrap();

    // 1. GET /.well-known/agent-card.json and /.well-known/agent.json
    let mut cards = Vec::new();
    for path in ["/.well-known/agent-card.json", "/.well-known/agent.json"] {
        let resp = http
            .get(format!("{}{}", env.origin, path))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status().as_u16(), 200, "GET {path} failed");
        let h = resp.headers();
        assert_eq!(h.get("content-type").unwrap(), "application/json");
        assert_eq!(h.get("access-control-allow-origin").unwrap(), "*");
        assert_eq!(
            h.get("cross-origin-resource-policy").unwrap(),
            "cross-origin"
        );
        assert_eq!(h.get("cache-control").unwrap(), "public, max-age=300");
        assert_eq!(h.get("x-content-type-options").unwrap(), "nosniff");
        assert_eq!(h.get("x-frame-options").unwrap(), "DENY");

        let text = resp.text().await.unwrap();
        assert!(!text.contains('\u{2014}'), "em-dash forbidden on {path}");
        let card: Value = serde_json::from_str(&text).unwrap();

        assert_eq!(card["name"], "PocketVegas");
        assert_eq!(card["url"], env.origin);
        assert_eq!(card["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(
            card["documentationUrl"],
            format!("{}/#security", env.origin)
        );

        assert_eq!(card["capabilities"]["streaming"], true);
        assert_eq!(card["capabilities"]["pushNotifications"], false);
        assert_eq!(card["capabilities"]["stateTransitionHistory"], false);

        let ext = &card["capabilities"]["extensions"][0];
        assert_eq!(ext["uri"], format!("{}/#security", env.origin));
        assert_eq!(ext["params"]["mcpEndpoint"], format!("{}/mcp", env.origin));
        assert_eq!(
            ext["params"]["receiptFields"],
            json!(["id", "friend", "proposal", "option", "outcome"])
        );
        assert_eq!(ext["params"]["transcriptRetention"], "none");
        assert_eq!(
            ext["params"]["isolation"],
            "kernel-sandboxed-ephemeral-room"
        );

        assert_eq!(
            card["securitySchemes"]["oauth2"]["oauth2MetadataUrl"],
            format!("{}/.well-known/oauth-authorization-server", env.origin)
        );
        assert_eq!(
            card["securitySchemes"]["oauth2"]["registrationUrl"],
            format!("{}/oauth/register", env.origin)
        );
        assert_eq!(
            card["securitySchemes"]["oauth2"]["codeChallengeMethods"],
            json!(["S256"])
        );
        assert_eq!(card["securitySchemes"]["bearerAuth"]["type"], "http");
        assert_eq!(card["securitySchemes"]["bearerAuth"]["scheme"], "bearer");

        let skill_ids: Vec<&str> = card["skills"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|s| s["id"].as_str())
            .collect();
        assert_eq!(
            skill_ids,
            vec![
                "practice_decision",
                "friend_decision",
                "friend_lookup",
                "read_receipts"
            ]
        );
        cards.push(card);

        // HEAD support
        let head = http
            .head(format!("{}{}", env.origin, path))
            .send()
            .await
            .unwrap();
        assert_eq!(head.status().as_u16(), 200, "HEAD {path} failed");
        assert_eq!(
            head.headers().get("content-type").unwrap(),
            "application/json"
        );
        assert_eq!(
            head.headers().get("access-control-allow-origin").unwrap(),
            "*"
        );
        assert_eq!(
            head.headers().get("cross-origin-resource-policy").unwrap(),
            "cross-origin"
        );
        assert_eq!(
            head.headers().get("cache-control").unwrap(),
            "public, max-age=300"
        );
        assert_eq!(
            head.headers().get("x-content-type-options").unwrap(),
            "nosniff"
        );
        assert!(head.bytes().await.unwrap().is_empty());

        // POST rejected with 405
        let post = http
            .post(format!("{}{}", env.origin, path))
            .send()
            .await
            .unwrap();
        assert_eq!(post.status().as_u16(), 405, "POST {path} must return 405");
    }
    assert_eq!(
        cards[0], cards[1],
        "agent-card.json and agent.json must match"
    );

    // 2. GET & HEAD /.well-known/security.txt (RFC 9116)
    let sec = http
        .get(format!("{}/.well-known/security.txt", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(sec.status().as_u16(), 200);
    let sh = sec.headers();
    assert_eq!(sh.get("content-type").unwrap(), "text/plain; charset=utf-8");
    assert_eq!(
        sh.get("cross-origin-resource-policy").unwrap(),
        "cross-origin"
    );
    assert_eq!(sh.get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(sh.get("cache-control").unwrap(), "public, max-age=300");

    let sec_body = sec.text().await.unwrap();
    assert!(!sec_body.contains('\u{2014}'));
    assert!(sec_body.contains(&format!("Contact: {}/#security\n", env.origin)));
    assert!(sec_body.contains(&format!(
        "Canonical: {}/.well-known/security.txt\n",
        env.origin
    )));
    assert!(sec_body.contains(&format!("Policy: {}/#security\n", env.origin)));
    assert!(sec_body.contains("Preferred-Languages: en\n"));
    assert!(sec_body.contains("Expires: "));

    let sec_head = http
        .head(format!("{}/.well-known/security.txt", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(sec_head.status().as_u16(), 200);
    assert_eq!(
        sec_head.headers().get("content-type").unwrap(),
        "text/plain; charset=utf-8"
    );
    assert_eq!(
        sec_head.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );
    assert!(sec_head.bytes().await.unwrap().is_empty());

    let sec_post = http
        .post(format!("{}/.well-known/security.txt", env.origin))
        .send()
        .await
        .unwrap();
    assert_eq!(sec_post.status().as_u16(), 405);

    // 3. GET, HEAD & POST on RFC 8414 and RFC 9728 /.well-known/* endpoints
    for path in [
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-protected-resource/mcp",
        "/.well-known/oauth-protected-resource",
    ] {
        let get_resp = http
            .get(format!("{}{}", env.origin, path))
            .send()
            .await
            .unwrap();
        assert_eq!(get_resp.status().as_u16(), 200, "GET {path} failed");
        let gh = get_resp.headers();
        assert_eq!(gh.get("content-type").unwrap(), "application/json");
        assert_eq!(gh.get("access-control-allow-origin").unwrap(), "*");
        assert_eq!(
            gh.get("cross-origin-resource-policy").unwrap(),
            "cross-origin"
        );
        assert_eq!(gh.get("cache-control").unwrap(), "public, max-age=300");
        assert_eq!(gh.get("x-content-type-options").unwrap(), "nosniff");
        assert_eq!(gh.get("x-frame-options").unwrap(), "DENY");
        let body_bytes = get_resp.bytes().await.unwrap();
        let parsed: Value = serde_json::from_slice(&body_bytes).unwrap();
        if path == "/.well-known/oauth-authorization-server" {
            assert_eq!(parsed["issuer"], env.origin);
            assert_eq!(parsed["code_challenge_methods_supported"], json!(["S256"]));
        } else {
            assert_eq!(parsed["resource"], format!("{}/mcp", env.origin));
            assert_eq!(parsed["authorization_servers"], json!([env.origin]));
        }

        let head_resp = http
            .head(format!("{}{}", env.origin, path))
            .send()
            .await
            .unwrap();
        assert_eq!(head_resp.status().as_u16(), 200, "HEAD {path} failed");
        let hh = head_resp.headers();
        assert_eq!(hh.get("content-type").unwrap(), "application/json");
        assert_eq!(
            hh.get("content-length").unwrap(),
            &body_bytes.len().to_string()
        );
        assert_eq!(hh.get("access-control-allow-origin").unwrap(), "*");
        assert_eq!(
            hh.get("cross-origin-resource-policy").unwrap(),
            "cross-origin"
        );
        assert_eq!(hh.get("cache-control").unwrap(), "public, max-age=300");
        assert_eq!(hh.get("x-content-type-options").unwrap(), "nosniff");
        assert_eq!(hh.get("x-frame-options").unwrap(), "DENY");
        assert!(head_resp.bytes().await.unwrap().is_empty());

        let post_resp = http
            .post(format!("{}{}", env.origin, path))
            .send()
            .await
            .unwrap();
        assert_eq!(
            post_resp.status().as_u16(),
            405,
            "POST {path} must return 405"
        );
    }
}
