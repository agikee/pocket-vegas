use std::collections::BTreeMap;
use std::env;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use deadpool_postgres::Pool;
use pv_core::model_provider::model_provider_from_env;
use pv_db::{DbRole, DbSettings, verify_role};
use serde_json::{Map, Value};
use tokio::sync::watch;
use uuid::Uuid;

use crate::gateway::HttpModelGateway;
use crate::supervisor::{RoomMetrics, RunRoomOptions, run_next_room};
use crate::work_notifications::WorkNotifications;

pub async fn decide_one(pool: &Pool) -> Result<bool, String> {
    let db = pool.get().await.map_err(|e| e.to_string())?;
    let id: Option<Uuid> = db
        .query_one("SELECT pv.decide() AS id", &[])
        .await
        .map_err(|e| e.to_string())?
        .get("id");
    Ok(id.is_some())
}

pub async fn decide_due(pool: &Pool, batch_size: i32) -> Result<Vec<Uuid>, String> {
    let db = pool.get().await.map_err(|e| e.to_string())?;
    let rows = db
        .query("SELECT pv.decide_due($1) AS id", &[&batch_size])
        .await
        .map_err(|e| e.to_string())?;
    Ok(rows.into_iter().map(|r| r.get::<_, Uuid>("id")).collect())
}

#[derive(Default)]
struct IntervalTotals {
    jobs: usize,
    turns: usize,
    guest_starts: usize,
    guest_startup_ms: u64,
    guest_rss_bytes: u64,
    max_queue_ms: u64,
    peak_guest_rss: u64,
    max_receipt_late_ms: u64,
    reasons: BTreeMap<String, usize>,
}

impl IntervalTotals {
    fn record_room(&mut self, m: &RoomMetrics) {
        self.jobs += 1;
        self.turns += m.turns;
        *self.reasons.entry(m.reason.clone()).or_insert(0) += 1;
        self.max_queue_ms = self.max_queue_ms.max(m.queue_ms.ceil() as u64);
        self.peak_guest_rss = self.peak_guest_rss.max(m.rss);
        if m.startup_ms > 0.0 {
            self.guest_starts += 1;
            self.guest_startup_ms += m.startup_ms.round() as u64;
            self.guest_rss_bytes += m.rss;
        }
    }

    fn flush_json(&mut self, role: &str) -> Option<String> {
        if self.jobs == 0 {
            return None;
        }
        let mut obj = Map::new();
        obj.insert("role".into(), Value::from(role));
        obj.insert("intervalSeconds".into(), Value::from(60));
        obj.insert("jobs".into(), Value::from(self.jobs));
        obj.insert("turns".into(), Value::from(self.turns));
        obj.insert("guestStarts".into(), Value::from(self.guest_starts));
        obj.insert("guestStartupMs".into(), Value::from(self.guest_startup_ms));
        obj.insert("guestRssBytes".into(), Value::from(self.guest_rss_bytes));
        if self.max_queue_ms > 0 {
            obj.insert("maxQueueMs".into(), Value::from(self.max_queue_ms));
        }
        if self.peak_guest_rss > 0 {
            obj.insert("peakGuestRss".into(), Value::from(self.peak_guest_rss));
        }
        if self.max_receipt_late_ms > 0 {
            obj.insert(
                "maxReceiptLateMs".into(),
                Value::from(self.max_receipt_late_ms),
            );
        }
        for (k, v) in &self.reasons {
            obj.insert(k.clone(), Value::from(*v));
        }
        *self = Self::default();
        serde_json::to_string(&Value::Object(obj)).ok()
    }
}

pub async fn run_worker(role_str: &str) -> Result<(), String> {
    let role = match role_str {
        "decision" => DbRole::Decision,
        "room" => DbRole::Room,
        _ => return Err("Choose decision or room".to_string()),
    };

    let settings = DbSettings::for_role(role)?;
    let pool = settings.build_pool()?;
    verify_role(&pool, role).await?;

    let concurrency: usize = env::var("PV_WORKER_CONCURRENCY")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4);
    if !(1..=64).contains(&concurrency) {
        return Err("Invalid worker concurrency".to_string());
    }

    let model_provider = model_provider_from_env()?;
    let api_key = env::var(model_provider.key_env).ok();
    let gateway = Arc::new(HttpModelGateway::new(model_provider, api_key)?);
    let practice_only = !gateway.has_key();

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let wake = WorkNotifications::new(role_str);
    let totals = Arc::new(Mutex::new(IntervalTotals::default()));

    // Graceful SIGINT / SIGTERM handler
    let sig_tx = shutdown_tx.clone();
    let sig_wake = wake.clone();
    tokio::spawn(async move {
        let ctrl_c = tokio::signal::ctrl_c();
        #[cfg(unix)]
        {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("SIGTERM handler");
            tokio::select! {
                _ = ctrl_c => {}
                _ = term.recv() => {}
            }
        }
        #[cfg(not(unix))]
        {
            let _ = ctrl_c.await;
        }
        let _ = sig_tx.send(true);
        sig_wake.wake();
    });

    // Periodic 60s aggregate metrics log
    let log_totals = totals.clone();
    let mut log_shutdown = shutdown_rx.clone();
    let log_role = role_str.to_string();
    let log_task = tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        tick.tick().await;
        loop {
            tokio::select! {
                _ = log_shutdown.changed() => break,
                _ = tick.tick() => {
                    if let Ok(mut guard) = log_totals.lock()
                        && let Some(line) = guard.flush_json(&log_role)
                    {
                        println!("{line}");
                    }
                }
            }
        }
    });

    // Background LISTEN/NOTIFY task
    let listen_task = tokio::spawn(wake.clone().listen(settings.clone(), shutdown_rx.clone()));

    // 3s heartbeat + 60s reap maintenance task
    let hb_pool = pool.clone();
    let mut hb_shutdown = shutdown_rx.clone();
    let hb_task = tokio::spawn(async move {
        let mut next_reap = Instant::now();
        while !*hb_shutdown.borrow() {
            if let Ok(db) = hb_pool.get().await {
                let res = if role == DbRole::Room {
                    db.execute("SELECT pv.beat_room($1)", &[&(!practice_only)])
                        .await
                } else {
                    let r = db
                        .execute("SELECT pv.beat(), pv.fold_room_misses()", &[])
                        .await;
                    if r.is_ok() && Instant::now() >= next_reap {
                        let _ = db.execute("SELECT pv.reap()", &[]).await;
                        next_reap = Instant::now() + Duration::from_secs(60);
                    }
                    r
                };
                if res.is_err() {
                    eprintln!("Worker heartbeat interrupted");
                }
            } else {
                eprintln!("Worker heartbeat interrupted");
            }
            tokio::select! {
                _ = hb_shutdown.changed() => break,
                _ = tokio::time::sleep(Duration::from_secs(3)) => {}
            }
        }
    });

    println!("PocketVegas {role_str} worker ready");

    let lanes = if role == DbRole::Room { concurrency } else { 1 };
    let mut lane_handles = Vec::with_capacity(lanes);
    for _ in 0..lanes {
        let lane_pool = pool.clone();
        let lane_settings = settings.clone();
        let lane_wake = wake.clone();
        let lane_shutdown = shutdown_rx.clone();
        let lane_totals = totals.clone();
        let lane_gateway = gateway.clone();

        lane_handles.push(tokio::spawn(async move {
            let mut retry_ms: u64 = 250;
            while !*lane_shutdown.borrow() {
                let before = lane_wake.generation();
                let outcome = if role == DbRole::Decision {
                    async {
                        let ids = decide_due(&lane_pool, 16).await?;
                        if !ids.is_empty() {
                            if let Ok(db) = lane_pool.get().await
                                && let Ok(row) = db
                                    .query_one("SELECT pv.batch_lag_ms($1) AS lag", &[&ids])
                                    .await
                            {
                                let lag: f64 = row.get("lag");
                                if let Ok(mut guard) = lane_totals.lock() {
                                    guard.jobs += ids.len();
                                    guard.max_receipt_late_ms =
                                        guard.max_receipt_late_ms.max(lag.ceil() as u64);
                                }
                            }
                            return Ok(true);
                        }
                        Ok(false)
                    }
                    .await
                } else {
                    let opts = RunRoomOptions {
                        provider: lane_gateway.clone(),
                        model_provider,
                        practice_only,
                        guest_bin: None,
                        shutdown: lane_shutdown.clone(),
                    };
                    match run_next_room(&lane_settings, &opts).await {
                        Ok(Some(metrics)) => {
                            lane_wake.wake();
                            if let Ok(mut guard) = lane_totals.lock() {
                                guard.record_room(&metrics);
                            }
                            Ok(true)
                        }
                        Ok(None) => Ok(false),
                        Err(e) => Err(e),
                    }
                };

                match outcome {
                    Ok(true) => {
                        retry_ms = 250;
                        continue;
                    }
                    Ok(false) => {
                        retry_ms = 250;
                        let mut next_wake_ms: u64 = 10_000;
                        if role == DbRole::Decision
                            && let Ok(db) = lane_pool.get().await
                            && let Ok(row) = db
                                .query_one("SELECT pv.next_decision_ms() AS due", &[])
                                .await
                        {
                            let due: Option<f64> = row.get("due");
                            if let Some(d) = due {
                                next_wake_ms = (d.ceil().max(0.0) as u64).clamp(25, 10_000);
                            }
                        }
                        lane_wake
                            .wait(
                                before,
                                Duration::from_millis(next_wake_ms),
                                lane_shutdown.clone(),
                            )
                            .await;
                    }
                    Err(_) => {
                        if retry_ms == 250 {
                            eprintln!("Worker iteration interrupted");
                        }
                        let mut sd = lane_shutdown.clone();
                        tokio::select! {
                            _ = sd.changed() => break,
                            _ = tokio::time::sleep(Duration::from_millis(retry_ms)) => {}
                        }
                        retry_ms = (retry_ms * 2).min(5000);
                    }
                }
            }
        }));
    }

    for h in lane_handles {
        let _ = h.await;
    }
    let _ = shutdown_tx.send(true);
    let _ = hb_task.await;
    let _ = listen_task.await;
    let _ = log_task.await;
    Ok(())
}
