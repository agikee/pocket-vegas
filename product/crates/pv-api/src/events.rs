use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, Response, StatusCode, header};
use chrono::{DateTime, Utc};
use futures_util::stream;
use pv_core::error::{Problem, Result};
use pv_db::{DbSettings, connect_live, map_db_err};
use serde_json::json;
use tokio::sync::{broadcast, watch};
use uuid::Uuid;

use crate::auth::identify;
use crate::state::AppState;

pub const MAX_SSE_PER_OWNER: usize = 8;

#[derive(Debug, Clone)]
pub enum OwnerEvent {
    Change {
        owner_id: Uuid,
        kind: &'static str,
    },
    ResyncAll,
    SessionRevoked {
        owner_id: Uuid,
        digest: Option<String>,
    },
}

struct StreamSlotGuard {
    active: Arc<Mutex<HashMap<Uuid, usize>>>,
    owner_id: Uuid,
}

impl Drop for StreamSlotGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.active.lock()
            && let Some(count) = map.get_mut(&self.owner_id)
        {
            if *count <= 1 {
                map.remove(&self.owner_id);
            } else {
                *count -= 1;
            }
        }
    }
}

#[derive(Clone)]
pub struct OwnerEventHub {
    tx: broadcast::Sender<OwnerEvent>,
    shutdown_tx: watch::Sender<bool>,
    active_streams: Arc<Mutex<HashMap<Uuid, usize>>>,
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
        Self {
            tx,
            shutdown_tx,
            active_streams: Arc::new(Mutex::new(HashMap::new())),
        }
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
        let _ = self.tx.send(OwnerEvent::Change { owner_id, kind });
    }

    pub fn publish_resync_all(&self) {
        let _ = self.tx.send(OwnerEvent::ResyncAll);
    }

    pub fn revoke_session(&self, owner_id: Uuid, digest: Option<String>) {
        let _ = self
            .tx
            .send(OwnerEvent::SessionRevoked { owner_id, digest });
    }

    pub fn revoke_owner(&self, owner_id: Uuid) {
        self.revoke_session(owner_id, None);
    }

    fn acquire_stream_slot(&self, owner_id: Uuid) -> Result<StreamSlotGuard> {
        let mut map = self
            .active_streams
            .lock()
            .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
        let count = map.entry(owner_id).or_insert(0);
        if *count >= MAX_SSE_PER_OWNER {
            return Err(Problem::new(429, "too_many_connections").with_retry_after(5));
        }
        *count += 1;
        Ok(StreamSlotGuard {
            active: self.active_streams.clone(),
            owner_id,
        })
    }

    /// Spawn a background PostgreSQL LISTEN loop on `pv_owner_events` with automatic
    /// reconnection (emitting a resync event after any dropped connection) and
    /// release-hold delay scheduling so receipts are never advertised before `release_at`.
    pub fn spawn_listener(&self, db_settings: DbSettings, mut shutdown: watch::Receiver<bool>) {
        let hub = self.clone();
        tokio::spawn(async move {
            let mut backoff = Duration::from_millis(250);
            let mut listen_cfg = db_settings.with_no_timeouts();
            listen_cfg.pg_config.application_name("pv-api-events");
            let mut had_connected = false;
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
                if had_connected {
                    hub.publish_resync_all();
                }
                had_connected = true;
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
                                Err(broadcast::error::RecvError::Lagged(_)) => {
                                    hub.publish_resync_all();
                                }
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
        if kind_raw == "revoke" {
            let digest = parts.next().filter(|s| !s.is_empty()).map(str::to_string);
            self.revoke_session(owner_id, digest);
            return;
        }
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
    // Subscribe before session validation so concurrent revocations cannot be missed.
    let rx = state.events.subscribe();
    let shutdown_rx = state.events.subscribe_shutdown();

    // Owner browser session only — reject agent/room bearers and anonymous callers.
    let db = state
        .pool
        .get()
        .await
        .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
    let who = identify(&db, headers, &state.origin, false).await?;
    who.owner_only()?;
    let owner_id = who.owner;
    let session_digest = who
        .session
        .clone()
        .ok_or_else(|| Problem::unauthorized("unauthenticated"))?;
    let session_row = db
        .query_opt(
            "SELECT expires_at FROM pv.sessions WHERE digest=$1 AND expires_at>clock_timestamp()",
            &[&session_digest],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::unauthorized("unauthenticated"))?;
    let expires_at: DateTime<Utc> = session_row.get("expires_at");
    drop(db);

    let slot_guard = state.events.acquire_stream_slot(owner_id)?;

    let initial = stream::once(async { Ok::<Vec<u8>, Infallible>(b": connected\n\n".to_vec()) });
    let live = stream::unfold(
        (rx, shutdown_rx, slot_guard),
        move |(mut rx, mut shutdown, slot_guard)| {
            let session_digest = session_digest.clone();
            async move {
                if *shutdown.borrow() || Utc::now() >= expires_at {
                    return None;
                }
                loop {
                    let now = Utc::now();
                    if now >= expires_at {
                        return None;
                    }
                    let until_expiry = (expires_at - now).to_std().unwrap_or(Duration::ZERO);
                    if until_expiry.is_zero() {
                        return None;
                    }
                    let wait = until_expiry.min(Duration::from_secs(25));
                    tokio::select! {
                        _ = shutdown.changed() => return None,
                        res = tokio::time::timeout(wait, rx.recv()) => {
                            match res {
                                Ok(Ok(OwnerEvent::Change { owner_id: ev_owner, kind }))
                                    if ev_owner == owner_id =>
                                {
                                    let frame = format!("event: change\ndata: {}\n\n", json!({ "kind": kind }));
                                    return Some((Ok::<Vec<u8>, Infallible>(frame.into_bytes()), (rx, shutdown, slot_guard)));
                                }
                                Ok(Ok(OwnerEvent::ResyncAll)) => {
                                    let frame = b"event: change\ndata: {\"kind\":\"all\"}\n\n".to_vec();
                                    return Some((Ok::<Vec<u8>, Infallible>(frame), (rx, shutdown, slot_guard)));
                                }
                                Ok(Ok(OwnerEvent::SessionRevoked { owner_id: rev_owner, digest }))
                                    if rev_owner == owner_id
                                        && digest.as_deref().is_none_or(|d| d == session_digest) =>
                                {
                                    return None;
                                }
                                Ok(Ok(_)) => continue,
                                Ok(Err(broadcast::error::RecvError::Lagged(_))) => {
                                    let frame = b"event: change\ndata: {\"kind\":\"all\"}\n\n".to_vec();
                                    return Some((Ok::<Vec<u8>, Infallible>(frame), (rx, shutdown, slot_guard)));
                                }
                                Ok(Err(broadcast::error::RecvError::Closed)) => return None,
                                Err(_) => {
                                    if Utc::now() >= expires_at {
                                        return None;
                                    }
                                    return Some((Ok::<Vec<u8>, Infallible>(b": keepalive\n\n".to_vec()), (rx, shutdown, slot_guard)));
                                }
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
