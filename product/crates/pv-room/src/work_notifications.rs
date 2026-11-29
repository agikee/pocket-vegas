use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use pv_db::{DbSettings, connect_live};
use tokio::sync::{Notify, watch};

pub struct WorkNotifications {
    channel: &'static str,
    generation: AtomicU64,
    notify: Notify,
}

impl WorkNotifications {
    pub fn new(role: &str) -> Arc<Self> {
        let channel = if role == "room" {
            "pv_room_work"
        } else {
            "pv_decision_work"
        };
        Arc::new(Self {
            channel,
            generation: AtomicU64::new(0),
            notify: Notify::new(),
        })
    }

    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    pub fn wake(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    pub async fn wait(&self, before: u64, timeout: Duration, mut shutdown: watch::Receiver<bool>) {
        if *shutdown.borrow() || self.generation() != before {
            return;
        }
        let notified = self.notify.notified();
        if self.generation() != before {
            return;
        }
        tokio::select! {
            _ = notified => {}
            _ = tokio::time::sleep(timeout) => {}
            _ = shutdown.changed() => {}
        }
    }

    pub async fn listen(
        self: Arc<Self>,
        settings: DbSettings,
        mut shutdown: watch::Receiver<bool>,
    ) {
        let mut retry_ms: u64 = 250;
        while !*shutdown.borrow() {
            if let Ok(mut conn) = connect_live(&settings).await
                && conn
                    .client
                    .batch_execute(&format!("LISTEN {}", self.channel))
                    .await
                    .is_ok()
            {
                retry_ms = 250;
                self.wake();
                loop {
                    tokio::select! {
                        _ = shutdown.changed() => break,
                        _ = conn.closed.changed() => break,
                        msg = conn.notifications.recv() => {
                            match msg {
                                Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => self.wake(),
                                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                            }
                        }
                    }
                }
            }
            if *shutdown.borrow() {
                break;
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(retry_ms)) => {}
                _ = shutdown.changed() => break,
            }
            retry_ms = (retry_ms * 2).min(5000);
        }
        self.wake();
    }
}
