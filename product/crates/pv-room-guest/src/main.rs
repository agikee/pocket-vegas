mod sandbox;
mod seat;

use std::io::{self, BufRead, Write};
use std::process;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use pv_core::room_policy::{
    GuestToSupervisor, ROOM_LIFETIME_MS, ROOM_POLICY_VERSION, ROOM_TURNS, SupervisorToGuest,
};
use seat::{NativeSeatRunner, SeatRunner};

fn write_msg(out: &mut impl Write, msg: &GuestToSupervisor) -> io::Result<()> {
    serde_json::to_writer(&mut *out, msg)?;
    out.write_all(b"\n")?;
    out.flush()
}

fn run_selftest() -> i32 {
    if let Err(e) = sandbox::install_pre_thread_hardening() {
        eprintln!("pre-thread sandbox install failed: {e}");
        return 2;
    }
    if let Err(e) = sandbox::install_seccomp_allowlist() {
        eprintln!("seccomp allowlist install failed: {e}");
        return 2;
    }
    for (k, _) in std::env::vars() {
        // On macOS, /usr/bin/sandbox-exec may inject __CF_USER_TEXT_ENCODING even under env_clear().
        if !cfg!(target_os = "macos") || !k.starts_with("__CF_") {
            eprintln!("unexpected env var: {k}");
            return 3;
        }
    }
    if std::net::TcpStream::connect("127.0.0.1:9").is_ok() {
        eprintln!("network connection unexpectedly succeeded");
        return 4;
    }
    #[cfg(target_os = "linux")]
    {
        if std::fs::read_to_string("/etc/hostname").is_ok() {
            eprintln!("filesystem read unexpectedly succeeded under Landlock/seccomp");
            return 5;
        }
    }
    if sandbox::current_rss_bytes() == 0 {
        eprintln!("rss check failed");
        return 6;
    }
    println!("Guest sandbox self-test passed.");
    0
}

fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("--selftest") => process::exit(run_selftest()),
        #[cfg(target_os = "linux")]
        Some("--selftest-seccomp-kill") => {
            if sandbox::install_pre_thread_hardening().is_err()
                || sandbox::install_seccomp_allowlist().is_err()
            {
                process::exit(2);
            }
            let _ = sandbox::probe_disallowed_syscall();
            // Reaching this line means the default-kill seccomp rule did not fire.
            process::exit(99);
        }
        _ => {}
    }

    // 1. Install process-wide hardening (RLIMIT_CORE=0, PT_DENY_ATTACH / PR_SET_DUMPABLE=0,
    //    PR_SET_NO_NEW_PRIVS, Landlock) BEFORE spawning the watchdog thread so the watchdog
    //    inherits every restriction.
    if sandbox::install_pre_thread_hardening().is_err() {
        process::exit(1);
    }

    // 2. Spawn the hard guest lifetime watchdog and wait until its thread initialization is
    //    complete so the strict seccomp allowlist does not need to allow clone/clone3/fork.
    let (ready_tx, ready_rx) = mpsc::sync_channel::<()>(0);
    let (_stop_tx, stop_rx) = mpsc::channel::<()>();
    thread::spawn(move || {
        let _ = ready_tx.send(());
        let _ = stop_rx.recv_timeout(Duration::from_millis(ROOM_LIFETIME_MS));
        process::exit(1);
    });
    if ready_rx.recv().is_err() {
        process::exit(1);
    }

    // 3. Install the strict seccomp-BPF syscall allowlist (default KILL_PROCESS) across ALL
    //    threads via SECCOMP_FILTER_FLAG_TSYNC before reading any room input.
    if sandbox::install_seccomp_allowlist().is_err() {
        process::exit(1);
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    if write_msg(
        &mut out,
        &GuestToSupervisor::Ready {
            policy: ROOM_POLICY_VERSION,
            rss: sandbox::current_rss_bytes(),
        },
    )
    .is_err()
    {
        process::exit(1);
    }

    let mut runner = NativeSeatRunner::default();
    let mut started = false;
    let mut turn: usize = 0;

    for line in stdin.lock().lines() {
        let Ok(raw) = line else {
            break;
        };
        if raw.trim().is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<SupervisorToGuest>(&raw) else {
            process::exit(1);
        };
        match msg {
            SupervisorToGuest::Init { policy, seats } => {
                if policy != ROOM_POLICY_VERSION || started {
                    process::exit(1);
                }
                if runner.init(seats).is_err() {
                    process::exit(1);
                }
                started = true;
                let Ok(index) = runner.next_turn_index(turn) else {
                    process::exit(1);
                };
                if write_msg(
                    &mut out,
                    &GuestToSupervisor::Turn {
                        policy: ROOM_POLICY_VERSION,
                        index,
                        rss: sandbox::current_rss_bytes(),
                    },
                )
                .is_err()
                {
                    process::exit(1);
                }
            }
            SupervisorToGuest::Reply {
                policy,
                index,
                text,
            } => {
                if !started || policy != ROOM_POLICY_VERSION || index != turn {
                    process::exit(1);
                }
                if runner.record_reply(turn, text).is_err() {
                    process::exit(1);
                }
                turn += 1;
                if turn < ROOM_TURNS {
                    let Ok(next_index) = runner.next_turn_index(turn) else {
                        process::exit(1);
                    };
                    if write_msg(
                        &mut out,
                        &GuestToSupervisor::Turn {
                            policy: ROOM_POLICY_VERSION,
                            index: next_index,
                            rss: sandbox::current_rss_bytes(),
                        },
                    )
                    .is_err()
                    {
                        process::exit(1);
                    }
                } else {
                    runner.shutdown();
                    let _ = write_msg(
                        &mut out,
                        &GuestToSupervisor::Finished {
                            policy: ROOM_POLICY_VERSION,
                            rss: sandbox::current_rss_bytes(),
                        },
                    );
                    process::exit(0);
                }
            }
        }
    }
    runner.shutdown();
    process::exit(0);
}
