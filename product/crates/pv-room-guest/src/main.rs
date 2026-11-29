mod sandbox;
mod seat;

use std::io::{self, BufRead, Write};
use std::process;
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
    if let Err(e) = sandbox::install_sandbox() {
        eprintln!("sandbox install failed: {e}");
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
            eprintln!("filesystem read unexpectedly succeeded under Landlock");
            return 5;
        }
    }
    println!("Guest sandbox self-test passed.");
    0
}

fn main() {
    let selftest = std::env::args().nth(1).as_deref() == Some("--selftest");
    if selftest {
        process::exit(run_selftest());
    }

    if sandbox::install_sandbox().is_err() {
        process::exit(1);
    }

    // Hard guest lifetime watchdog independent of supervisor responsiveness.
    thread::spawn(|| {
        thread::sleep(Duration::from_millis(ROOM_LIFETIME_MS));
        process::exit(1);
    });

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
