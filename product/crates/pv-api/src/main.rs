use std::env;
use std::net::SocketAddr;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64};

use pv_api::dots::{DotsClientRegistry, shared_plugin_link};
use pv_api::email_verification::EmailVerificationConfig;
use pv_api::events::OwnerEventHub;
use pv_api::google_login::GoogleProvider;
use pv_api::server::{router_tcp, router_tunnel};
use pv_api::state::{AppMode, AppState};
use pv_api::tunnel::{has_tunnel_socket, inherit_tunnel_listener};
use pv_core::model_provider::{Notice, model_provider_from_env};
use pv_core::types::ReleaseTiming;
use pv_db::{DbRole, DbSettings, product_root, state_dir, verify_role};
use tokio::net::TcpListener;
use tokio::sync::Semaphore;

async fn run() -> Result<(), String> {
    let settings = DbSettings::for_role(DbRole::Api)?;
    let pool = settings.build_pool()?;
    verify_role(&pool, DbRole::Api).await?;

    let port: u16 = env::var("PV_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4410);
    let origin = env::var("PV_ORIGIN").unwrap_or_else(|_| format!("http://127.0.0.1:{port}"));
    let site = AppState::validate_origin(&origin)?;
    let origin_host = AppState::host_header_for_url(&site);

    let mode = match env::var("PV_MODE").ok().as_deref() {
        None | Some("") | Some("full") => AppMode::Full,
        Some("onboarding") => AppMode::Onboarding,
        _ => return Err("invalid_mode".to_string()),
    };
    let require_invite = env::var("PV_REQUIRE_SIGNUP_INVITE").ok().as_deref() == Some("true");
    let invitation_required = mode == AppMode::Onboarding || require_invite;

    let hash_limit: usize = env::var("PV_PASSWORD_HASH_CONCURRENCY")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1);
    if !(1..=8).contains(&hash_limit) {
        return Err("PV_PASSWORD_HASH_CONCURRENCY must be an integer from 1 to 8".to_string());
    }

    let model_provider = model_provider_from_env()?;
    let notice = Notice::for_provider(model_provider);
    let dots_plugin_url =
        shared_plugin_link(env::var("PV_DOTS_PLUGIN_URL").ok().as_deref()).map_err(|e| e.code)?;
    let google = GoogleProvider::new(
        env::var("PV_GOOGLE_CLIENT_ID").ok().as_deref(),
        env::var("PV_GOOGLE_CLIENT_SECRET").ok().as_deref(),
        None,
        None,
    )
    .map(Arc::new);
    let email_limit: i32 = env::var("PV_EMAIL_DAILY_LIMIT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(100);
    let resend_key = env::var("PV_RESEND_API_KEY").ok();
    let resend_from = env::var("PV_EMAIL_FROM").ok();
    let custom_mailer: Option<Arc<dyn pv_api::resend::Mailer>> = if site.scheme() == "http"
        && let Ok(ep) = env::var("PV_RESEND_ENDPOINT")
        && (ep.starts_with("http://127.0.0.1:") || ep.starts_with("http://localhost:"))
    {
        pv_api::resend::ResendMailer::new(resend_key.as_deref(), resend_from.as_deref(), Some(ep))
            .map(|m| Arc::new(m) as Arc<dyn pv_api::resend::Mailer>)
    } else {
        None
    };
    let email = EmailVerificationConfig::from_settings(
        &origin,
        mode.as_str(),
        invitation_required,
        resend_key.as_deref(),
        resend_from.as_deref(),
        env::var("PV_REQUIRE_EMAIL_VERIFICATION").ok().as_deref() == Some("true"),
        email_limit,
        custom_mailer,
    )
    .map_err(|e| e.code)?
    .map(Arc::new);

    let root = product_root();
    let local_state = state_dir();
    let connect_dir = env::var("PV_CONNECT_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| local_state.join("connect"));
    let web_dir = env::var("PV_WEB_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| local_state.join("web/assets"));
    let mut timing = ReleaseTiming::default();
    if site.scheme() == "http" {
        if let Ok(raw) = env::var("PV_TEST_DECISION_SECONDS")
            && let Ok(val) = raw.parse::<f64>()
            && (1.0..=300.0).contains(&val)
        {
            timing.decision_seconds = val;
        }
        if let Ok(raw) = env::var("PV_TEST_RELEASE_SECONDS")
            && let Ok(val) = raw.parse::<f64>()
            && (timing.decision_seconds..=300.0).contains(&val)
        {
            timing.release_seconds = val;
        }
    }
    let events = OwnerEventHub::new();
    let state = Arc::new(AppState {
        pool,
        origin: origin.clone(),
        origin_host,
        mode,
        invitation_required,
        model_provider,
        notice,
        timing,
        dots_plugin_url,
        dots_registry: Arc::new(DotsClientRegistry::default()),
        google,
        email,
        operator_token: env::var("PV_OPERATOR_HEALTH_TOKEN").ok(),
        hash_semaphore: Arc::new(Semaphore::new(hash_limit)),
        previous_readiness: AtomicBool::new(false),
        had_readiness_sample: AtomicBool::new(false),
        next_login_prune_ms: AtomicU64::new(0),
        product_root: root,
        connect_dir,
        web_dir,
        events: events.clone(),
    });

    let bind = env::var("PV_BIND").unwrap_or_else(|_| "127.0.0.1".to_string());
    let tunnel_active = has_tunnel_socket()?;
    if tunnel_active && !matches!(bind.as_str(), "127.0.0.1" | "::1") {
        return Err("Tunnel mode requires a loopback TCP bind".to_string());
    }

    let addr: SocketAddr = format!("{bind}:{port}")
        .parse()
        .map_err(|e| format!("Invalid bind address {bind}:{port}: {e}"))?;
    let tcp_listener = TcpListener::bind(addr)
        .await
        .map_err(|e| format!("Failed to bind {addr}: {e}"))?;

    let drain_secs: u64 = env::var("PV_SHUTDOWN_TIMEOUT_SECONDS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .map(|v| v.clamp(1, 60))
        .unwrap_or(10);
    let drain_timeout = std::time::Duration::from_secs(drain_secs);

    let (shutdown_tx, mut main_rx) = tokio::sync::watch::channel(false);
    events.spawn_listener(settings, main_rx.clone());
    let events_for_signal = events.clone();
    let signal_tx = shutdown_tx.clone();
    tokio::spawn(async move {
        let ctrl_c = tokio::signal::ctrl_c();
        #[cfg(unix)]
        {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("SIGTERM");
            tokio::select! {
                _ = ctrl_c => {}
                _ = term.recv() => {}
            }
        }
        #[cfg(not(unix))]
        {
            let _ = ctrl_c.await;
        }
        events_for_signal.trigger_shutdown();
        let _ = signal_tx.send(true);
    });

    let mut tunnel_task = if tunnel_active {
        let unix_listener = inherit_tunnel_listener()?;
        let t_app = router_tunnel(state.clone());
        let mut t_rx = main_rx.clone();
        Some(tokio::spawn(async move {
            axum::serve(unix_listener, t_app)
                .with_graceful_shutdown(async move {
                    let _ = t_rx.changed().await;
                })
                .await
        }))
    } else {
        None
    };

    println!("PocketVegas console {origin}");
    let app = router_tcp(state);
    let mut tcp_rx = main_rx.clone();
    let mut tcp_task = tokio::spawn(async move {
        axum::serve(
            tcp_listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = tcp_rx.changed().await;
        })
        .await
    });

    tokio::select! {
        res = &mut tcp_task => {
            events.trigger_shutdown();
            let _ = shutdown_tx.send(true);
            if let Some(t) = tunnel_task.take() {
                let _ = tokio::time::timeout(drain_timeout, t).await;
            }
            res.map_err(|e| format!("HTTP server task failed: {e}"))?
                .map_err(|e| format!("HTTP server error: {e}"))?;
            return Ok(());
        }
        res = async {
            match tunnel_task.as_mut() {
                Some(t) => t.await,
                None => std::future::pending().await,
            }
        } => {
            events.trigger_shutdown();
            let _ = shutdown_tx.send(true);
            let _ = tokio::time::timeout(drain_timeout, tcp_task).await;
            res.map_err(|e| format!("Tunnel server task failed: {e}"))?
                .map_err(|e| format!("Tunnel server error: {e}"))?;
            return Ok(());
        }
        _ = main_rx.changed() => {}
    }

    // Shutdown signal received: intake stopped and SSE streams closed; drain bounded.
    let drain = async {
        let _ = tcp_task.await;
        if let Some(t) = tunnel_task {
            let _ = t.await;
        }
    };
    if tokio::time::timeout(drain_timeout, drain).await.is_err() {
        eprintln!(
            "Shutdown drain deadline ({drain_secs}s) reached; closing remaining idle connections."
        );
    }
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("{msg}");
            ExitCode::FAILURE
        }
    }
}
