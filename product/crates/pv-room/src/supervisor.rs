use std::collections::BTreeMap;
use std::env;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use pv_core::model_provider::ModelProvider;
use pv_core::room_policy::{
    ConversationLine, GuestToSupervisor, ROOM_LIFETIME_MS, ROOM_MAX_REPLY_CHARS,
    ROOM_MIN_DISPATCH_MS, ROOM_POLICY_VERSION, ROOM_TURNS, RoomAuthorization, SeatInit,
    SupervisorToGuest, outbound_input, truncate_chars,
};
use pv_db::{DbSettings, connect_live, product_root};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::watch;
use uuid::Uuid;

use crate::gateway::ModelGateway;
use crate::intake::{ProfilePolicy, receive_room_inputs};
use crate::practice::PracticeProcessor;

#[derive(Debug, Clone)]
pub struct RoomMetrics {
    pub startup_ms: f64,
    pub rss: u64,
    pub turns: usize,
    pub reason: String,
    pub queue_ms: f64,
    pub elapsed_ms: f64,
}

pub struct RunRoomOptions {
    pub provider: Arc<dyn ModelGateway>,
    pub model_provider: ModelProvider,
    pub practice_only: bool,
    pub guest_bin: Option<PathBuf>,
    pub shutdown: watch::Receiver<bool>,
}

pub fn resolve_guest_bin(explicit: Option<&PathBuf>) -> Result<PathBuf, String> {
    if let Some(p) = explicit {
        return Ok(p.clone());
    }
    if let Ok(p) = env::var("PV_ROOM_GUEST_BIN")
        && !p.is_empty()
    {
        return Ok(PathBuf::from(p));
    }
    if let Ok(exe) = env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let sibling = dir.join("pv-room-guest");
        if sibling.is_file() {
            return Ok(sibling);
        }
        if let Some(parent) = dir.parent() {
            let up = parent.join("pv-room-guest");
            if up.is_file() {
                return Ok(up);
            }
        }
    }
    for candidate in [
        PathBuf::from("/usr/local/bin/pv-room-guest"),
        product_root().join(".local/bin/pv-room-guest"),
        product_root().join("target/release/pv-room-guest"),
        product_root().join("target/debug/pv-room-guest"),
    ] {
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    Err("pv-room-guest binary not found".to_string())
}

pub fn spawn_guest(guest_bin: &PathBuf) -> Result<Child, String> {
    let mut cmd = if cfg!(target_os = "macos") {
        let mut c = Command::new("/usr/bin/sandbox-exec");
        c.args([
            "-p",
            "(version 1)(allow default)(deny network*)(deny file-write*)",
        ])
        .arg(guest_bin);
        c
    } else if cfg!(target_os = "linux") {
        Command::new(guest_bin)
    } else {
        return Err("Unsupported room host".to_string());
    };

    cmd.env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("Failed to spawn pv-room-guest: {e}"))
}

async fn check_authorized(
    db: &tokio_postgres::Client,
    job_id: Uuid,
    claim: Uuid,
    consent_version: &str,
) -> Result<Option<RoomAuthorization>, String> {
    let row = db
        .query_opt(
            "SELECT option_count, options_a, options_b, cutoff \
             FROM pv.room_inputs($1,$2,$3) WHERE pv.profile_current($1)",
            &[&job_id, &claim, &consent_version],
        )
        .await
        .map_err(|e| format!("room_inputs failed: {e}"))?;
    Ok(row.map(|r| RoomAuthorization {
        option_count: r.get("option_count"),
        options_a: r.get("options_a"),
        options_b: r.get("options_b"),
        cutoff: r.get("cutoff"),
    }))
}

async fn send_guest(
    stdin: &mut tokio::process::ChildStdin,
    msg: &SupervisorToGuest,
) -> Result<(), String> {
    let mut line = serde_json::to_vec(msg).map_err(|e| e.to_string())?;
    line.push(b'\n');
    stdin.write_all(&line).await.map_err(|e| e.to_string())?;
    stdin.flush().await.map_err(|e| e.to_string())
}

pub async fn run_next_room(
    settings: &DbSettings,
    opts: &RunRoomOptions,
) -> Result<Option<RoomMetrics>, String> {
    if *opts.shutdown.borrow() {
        return Ok(None);
    }

    let conn = connect_live(settings).await?;
    let db = &conn.client;

    let claimed = db
        .query_opt(
            "SELECT id, claim, policy, queue_ms, expects_opening, practice FROM pv.claim_room_v3($1)",
            &[&opts.practice_only],
        )
        .await
        .map_err(|e| format!("claim_room_v3 failed: {e}"))?;

    let Some(job) = claimed else {
        return Ok(None);
    };

    let job_id: Uuid = job.get("id");
    let claim: Uuid = job.get("claim");
    let job_policy: i32 = job.get("policy");
    let queue_ms: f64 = job.get("queue_ms");
    let expects_opening: bool = job.get("expects_opening");
    let is_practice: bool = job.get("practice");

    let start = Instant::now();
    let mut startup_ms = 0.0f64;
    let mut rss = 0u64;
    let mut turns = 0usize;

    let (cancel_tx, cancel_rx) = watch::channel(false);
    let mut shutdown_watch = opts.shutdown.clone();
    let mut closed_watch = conn.closed.clone();

    let reason = 'room: {
        if job_policy != ROOM_POLICY_VERSION {
            break 'room "policy".to_string();
        }
        let consent = opts.model_provider.consent_version;
        let auth = match check_authorized(db, job_id, claim, consent).await {
            Ok(Some(a)) => a,
            Ok(None) => break 'room "authority".to_string(),
            Err(_) => break 'room "database_error".to_string(),
        };
        let remaining_ms = (auth.cutoff - Utc::now()).num_milliseconds();
        if remaining_ms <= ROOM_MIN_DISPATCH_MS {
            break 'room "deadline".to_string();
        }

        let room_deadline =
            Instant::now() + Duration::from_millis((remaining_ms as u64).min(ROOM_LIFETIME_MS));

        let practice_proc = is_practice.then(|| Arc::new(PracticeProcessor::new()));
        let processor: Arc<dyn ModelGateway> = match &practice_proc {
            Some(p) => p.clone(),
            None => opts.provider.clone(),
        };

        let policies: Vec<ProfilePolicy> = if is_practice {
            vec![]
        } else {
            match db
                .query(
                    "SELECT side, fields FROM pv.room_profile_fields($1,$2)",
                    &[&job_id, &claim],
                )
                .await
            {
                Ok(rows) => rows
                    .into_iter()
                    .map(|r| ProfilePolicy {
                        side: r.get("side"),
                        fields: r.get("fields"),
                    })
                    .collect(),
                Err(_) => break 'room "database_error".to_string(),
            }
        };

        let (opening, profiles) = if let Some(ref p) = practice_proc {
            (
                Some(zeroize::Zeroizing::new(p.opening.clone())),
                pv_core::room_policy::RoomProfiles::default(),
            )
        } else {
            // Race intake against room deadline, shutdown, and DB disconnect.
            let mut intake_cancel = cancel_rx.clone();
            let cancel_tx_clone = cancel_tx.clone();
            let mut sd = shutdown_watch.clone();
            let mut cl = closed_watch.clone();
            let guard_task = tokio::spawn(async move {
                tokio::select! {
                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(room_deadline)) => {
                        let _ = cancel_tx_clone.send(true);
                    }
                    _ = sd.changed() => { let _ = cancel_tx_clone.send(true); }
                    _ = cl.changed() => { let _ = cancel_tx_clone.send(true); }
                    _ = intake_cancel.changed() => {}
                }
            });
            let res = receive_room_inputs(
                &conn,
                job_id,
                claim,
                expects_opening,
                &policies,
                remaining_ms,
                cancel_rx.clone(),
            )
            .await;
            guard_task.abort();
            match res {
                Ok(pair) => pair,
                Err(_) => break 'room "database_error".to_string(),
            }
        };

        if *shutdown_watch.borrow() {
            break 'room "shutdown".to_string();
        }
        if *closed_watch.borrow() {
            break 'room "database_error".to_string();
        }
        if Instant::now() >= room_deadline {
            break 'room "deadline".to_string();
        }
        match check_authorized(db, job_id, claim, consent).await {
            Ok(Some(_)) => {}
            Ok(None) => break 'room "authority".to_string(),
            Err(_) => break 'room "database_error".to_string(),
        }

        let guest_bin = match resolve_guest_bin(opts.guest_bin.as_ref()) {
            Ok(b) => b,
            Err(_) => break 'room "guest_error".to_string(),
        };
        let launch_start = Instant::now();
        let mut child = match spawn_guest(&guest_bin) {
            Ok(c) => c,
            Err(_) => break 'room "guest_error".to_string(),
        };
        let mut child_stdin = match child.stdin.take() {
            Some(s) => s,
            None => break 'room "guest_error".to_string(),
        };
        let child_stdout = match child.stdout.take() {
            Some(s) => s,
            None => break 'room "guest_error".to_string(),
        };
        let mut lines = BufReader::new(child_stdout).lines();

        let mut ready = false;
        let mut history: Vec<ConversationLine> = Vec::with_capacity(ROOM_TURNS);
        let mut auth_tick = tokio::time::interval(Duration::from_millis(300));
        auth_tick.tick().await;

        let loop_reason = loop {
            if Instant::now() >= room_deadline {
                break "deadline".to_string();
            }
            let next_line = tokio::select! {
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(room_deadline)) => {
                    break "deadline".to_string();
                }
                _ = shutdown_watch.changed() => {
                    break "shutdown".to_string();
                }
                _ = closed_watch.changed() => {
                    break "database_error".to_string();
                }
                _ = auth_tick.tick() => {
                    match check_authorized(db, job_id, claim, consent).await {
                        Ok(Some(_)) => continue,
                        Ok(None) => break "authority".to_string(),
                        Err(_) => break "database_error".to_string(),
                    }
                }
                line = lines.next_line() => line,
            };

            let raw = match next_line {
                Ok(Some(l)) => l,
                Ok(None) => break "guest_exit".to_string(),
                Err(_) => break "guest_error".to_string(),
            };
            let msg: GuestToSupervisor = match serde_json::from_str(&raw) {
                Ok(m) => m,
                Err(_) => break "protocol".to_string(),
            };
            if msg.policy() != ROOM_POLICY_VERSION || msg.rss() == 0 {
                break "protocol".to_string();
            }

            if !ready {
                let GuestToSupervisor::Ready { rss: r, .. } = msg else {
                    break "protocol".to_string();
                };
                ready = true;
                startup_ms = launch_start.elapsed().as_secs_f64() * 1000.0;
                rss = r;

                let to_plain = |m: &Option<BTreeMap<String, zeroize::Zeroizing<String>>>| {
                    m.as_ref().and_then(|map| {
                        if map.is_empty() {
                            None
                        } else {
                            Some(
                                map.iter()
                                    .map(|(k, v)| (k.clone(), v.as_str().to_string()))
                                    .collect::<BTreeMap<String, String>>(),
                            )
                        }
                    })
                };

                let seats = [
                    SeatInit {
                        option_count: auth.option_count,
                        accepted: auth.options_a.clone(),
                        opening: None,
                        profile: to_plain(&profiles.sender),
                    },
                    SeatInit {
                        option_count: auth.option_count,
                        accepted: auth.options_b.clone(),
                        opening: opening.as_ref().map(|s| s.as_str().to_string()),
                        profile: to_plain(&profiles.receiver),
                    },
                ];

                if db.batch_execute("BEGIN").await.is_err() {
                    break "database_error".to_string();
                }
                let ok_auth = check_authorized(db, job_id, claim, consent).await;
                let init_res = match ok_auth {
                    Ok(Some(_)) => send_guest(
                        &mut child_stdin,
                        &SupervisorToGuest::Init {
                            policy: ROOM_POLICY_VERSION,
                            seats,
                        },
                    )
                    .await
                    .map(|()| None),
                    Ok(None) => Ok(Some("authority".to_string())),
                    Err(_) => Err("database_error".to_string()),
                };
                match init_res {
                    Ok(None) => {
                        if db.batch_execute("COMMIT").await.is_err() {
                            break "database_error".to_string();
                        }
                    }
                    Ok(Some(stop_reason)) => {
                        let _ = db.batch_execute("COMMIT").await;
                        break stop_reason;
                    }
                    Err(e) => {
                        let _ = db.batch_execute("ROLLBACK").await;
                        break e;
                    }
                }
                continue;
            }

            if turns == ROOM_TURNS {
                match msg {
                    GuestToSupervisor::Finished { rss: r, .. } => {
                        rss = rss.max(r);
                        break "completed".to_string();
                    }
                    _ => break "protocol".to_string(),
                }
            }

            let GuestToSupervisor::Turn { index, rss: r, .. } = msg else {
                break "protocol".to_string();
            };
            if index != turns {
                break "protocol".to_string();
            }
            rss = rss.max(r);

            // Reserve external turn budget BEFORE any network dispatch.
            if !is_practice && processor.is_external_model() {
                let reserved: bool = match db
                    .query_one(
                        "SELECT pv.reserve_model_turn($1,$2) AS reserved",
                        &[&job_id, &claim],
                    )
                    .await
                {
                    Ok(row) => row.get("reserved"),
                    Err(_) => break "database_error".to_string(),
                };
                if !reserved {
                    break "budget".to_string();
                }
            }

            if db.batch_execute("BEGIN").await.is_err() {
                break "database_error".to_string();
            }
            let seat_auth = match check_authorized(db, job_id, claim, consent).await {
                Ok(Some(a)) => a,
                Ok(None) => {
                    let _ = db.batch_execute("COMMIT").await;
                    break "authority".to_string();
                }
                Err(_) => {
                    let _ = db.batch_execute("ROLLBACK").await;
                    break "database_error".to_string();
                }
            };
            if (seat_auth.cutoff - Utc::now()).num_milliseconds() < ROOM_MIN_DISPATCH_MS {
                let _ = db.batch_execute("COMMIT").await;
                break "deadline".to_string();
            }

            let model_input = outbound_input(
                &seat_auth,
                turns,
                &history,
                opening.as_deref().map(String::as_str),
                &profiles,
            );

            // Dispatch while holding authorization locks; race with room deadline & shutdown.
            let reply = tokio::select! {
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(room_deadline)) => {
                    let _ = db.batch_execute("ROLLBACK").await;
                    break "deadline".to_string();
                }
                _ = shutdown_watch.changed() => {
                    let _ = db.batch_execute("ROLLBACK").await;
                    break "shutdown".to_string();
                }
                res = processor.dispatch(&model_input) => {
                    let _ = db.batch_execute("COMMIT").await;
                    match res {
                        Ok(text) => text,
                        Err(_) => break "provider_error".to_string(),
                    }
                }
            };

            let clipped = truncate_chars(reply.as_str(), ROOM_MAX_REPLY_CHARS);
            let speaker = if turns.is_multiple_of(2) { "A" } else { "B" };
            history.push(ConversationLine {
                speaker: speaker.to_string(),
                message: clipped.clone(),
            });
            let sent = send_guest(
                &mut child_stdin,
                &SupervisorToGuest::Reply {
                    policy: ROOM_POLICY_VERSION,
                    index: turns,
                    text: clipped,
                },
            )
            .await;
            if sent.is_err() {
                break "guest_error".to_string();
            }
            turns += 1;
        };

        let _ = child.kill().await;
        let _ = child.wait().await;
        // `history`, `opening`, and `profiles` drop here and zeroize deterministically.
        loop_reason
    };

    let _ = cancel_tx.send(true);
    if is_practice && reason == "completed" {
        let _ = db
            .execute("SELECT pv.complete_practice($1,$2)", &[&job_id, &claim])
            .await;
    }
    let _ = db
        .execute(
            "SELECT pv.observe_room_finish($1,$2,$3,$4)",
            &[&job_id, &claim, &reason, &is_practice],
        )
        .await;

    Ok(Some(RoomMetrics {
        startup_ms,
        rss,
        turns,
        reason,
        queue_ms,
        elapsed_ms: start.elapsed().as_secs_f64() * 1000.0,
    }))
}
