use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, Response, StatusCode, header};
use futures_util::stream;
use pv_core::error::{Problem, Result};
use pv_db::{DbSettings, connect_live};
use serde_json::json;
use tokio::sync::{broadcast, watch};
use uuid::Uuid;

use crate::auth::identify;
use crate::state::AppState;

#[derive(Debug, Clone, Copy)]
pub struct OwnerEvent {
    pub owner_id: Uuid,
    pub kind: &'static str,
}

#[derive(Clone)]
pub struct OwnerEventHub {
    tx: broadcast::Sender<OwnerEvent>,
    shutdown_tx: watch::Sender<bool>,
}

impl Default for OwnerEventHub {
    fn default() -> Self {
        Self::new()
    }
}

impl OwnerEventHub {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(512);
        let (shutdown_tx, _) = watch::channel(false);
        Self { tx, shutdown_tx }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<OwnerEvent> {
        self.tx.subscribe()
    }

    pub fn subscribe_shutdown(&self) -> watch::Receiver<bool> {
        self.shutdown_tx.subscribe()
    }

    pub fn trigger_shutdown(&self) {
        let _ = self.shutdown_tx.send(true);
    }

    pub fn publish(&self, owner_id: Uuid, kind: &'static str) {
        let _ = self.tx.send(OwnerEvent { owner_id, kind });
    }

    /// Spawn a background PostgreSQL LISTEN loop on `pv_owner_events` with automatic
    /// reconnection and release-hold delay scheduling so receipts are never advertised
    /// before `release_at`.
    pub fn spawn_listener(&self, db_settings: DbSettings, mut shutdown: watch::Receiver<bool>) {
        let hub = self.clone();
        tokio::spawn(async move {
            let mut backoff = Duration::from_millis(250);
            let mut listen_cfg = db_settings.with_no_timeouts();
            listen_cfg.pg_config.application_name("pv-api-events");
            loop {
                if *shutdown.borrow() {
                    break;
                }
                let Ok(mut conn) = connect_live(&listen_cfg).await else {
                    tokio::select! {
                        _ = shutdown.changed() => break,
                        _ = tokio::time::sleep(backoff) => {}
                    }
                    backoff = (backoff * 2).min(Duration::from_secs(5));
                    continue;
                };
                if conn
                    .client
                    .batch_execute("LISTEN pv_owner_events")
                    .await
                    .is_err()
                {
                    tokio::select! {
                        _ = shutdown.changed() => break,
                        _ = tokio::time::sleep(backoff) => {}
                    }
                    backoff = (backoff * 2).min(Duration::from_secs(5));
                    continue;
                }
                backoff = Duration::from_millis(250);
                let mut closed = conn.closed.clone();
                loop {
                    tokio::select! {
                        _ = shutdown.changed() => return,
                        _ = closed.changed() => break,
                        msg = conn.notifications.recv() => {
                            match msg {
                                Ok(n) if n.channel() == "pv_owner_events" => {
                                    hub.dispatch_payload(n.payload());
                                }
                                Ok(_) => {}
                                Err(broadcast::error::RecvError::Lagged(_)) => {}
                                Err(broadcast::error::RecvError::Closed) => break,
                            }
                        }
                    }
                }
            }
        });
    }

    fn dispatch_payload(&self, payload: &str) {
        let mut parts = payload.split(':');
        let Some(owner_raw) = parts.next() else {
            return;
        };
        let Some(kind_raw) = parts.next() else {
            return;
        };
        let Ok(owner_id) = Uuid::parse_str(owner_raw) else {
            return;
        };
        let Some(kind) = parse_kind(kind_raw) else {
            return;
        };
        let delay_ms: u64 = parts
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0)
            .min(120_000);
        if delay_ms > 0 {
            let hub = self.clone();
            tokio::spawn(async move {
                // Add 50ms cushion past release_at so an immediate client fetch succeeds.
                tokio::time::sleep(Duration::from_millis(delay_ms + 50)).await;
                hub.publish(owner_id, kind);
            });
        } else {
            self.publish(owner_id, kind);
        }
    }
}

fn parse_kind(raw: &str) -> Option<&'static str> {
    match raw {
        "friends" => Some("friends"),
        "agents" => Some("agents"),
        "requests" => Some("requests"),
        "receipts" => Some("receipts"),
        _ => None,
    }
}

pub async fn sse_events(state: &Arc<AppState>, headers: &HeaderMap) -> Result<Response<Body>> {
    // Owner browser session only — reject agent/room bearers and anonymous callers.
    let db = state
        .pool
        .get()
        .await
        .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
    let who = identify(&db, headers, &state.origin, false).await?;
    who.owner_only()?;
    let owner_id = who.owner;
    drop(db);

    let rx = state.events.subscribe();
    let shutdown_rx = state.events.subscribe_shutdown();
    let initial = stream::once(async { Ok::<Vec<u8>, Infallible>(b": connected\n\n".to_vec()) });
    let live = stream::unfold(
        (rx, shutdown_rx),
        move |(mut rx, mut shutdown)| async move {
            if *shutdown.borrow() {
                return None;
            }
            loop {
                tokio::select! {
                    _ = shutdown.changed() => return None,
                    res = tokio::time::timeout(Duration::from_secs(25), rx.recv()) => {
                        match res {
                            Ok(Ok(ev)) if ev.owner_id == owner_id => {
                                let frame = format!("event: change\ndata: {}\n\n", json!({ "kind": ev.kind }));
                                return Some((Ok::<Vec<u8>, Infallible>(frame.into_bytes()), (rx, shutdown)));
                            }
                            Ok(Ok(_)) => continue,
                            Ok(Err(broadcast::error::RecvError::Lagged(_))) => {
                                let frame = b"event: change\ndata: {\"kind\":\"all\"}\n\n".to_vec();
                                return Some((Ok::<Vec<u8>, Infallible>(frame), (rx, shutdown)));
                            }
                            Ok(Err(broadcast::error::RecvError::Closed)) => return None,
                            Err(_) => {
                                return Some((Ok::<Vec<u8>, Infallible>(b": keepalive\n\n".to_vec()), (rx, shutdown)));
                            }
                        }
                    }
                }
            }
        },
    );

    let body = Body::from_stream(futures_util::StreamExt::chain(initial, live));
    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .body(body)
        .unwrap();
    resp.headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));
    Ok(resp)
}
