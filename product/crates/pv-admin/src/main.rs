use std::env;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::ExitCode;
use std::time::Duration;

fn run_healthcheck(args: &[String]) -> Result<(), String> {
    let addr = args.first().map(String::as_str).unwrap_or("127.0.0.1:4410");
    let host = args.get(1).map(String::as_str).unwrap_or(addr);
    let mut stream =
        TcpStream::connect(addr).map_err(|e| format!("healthcheck connect failed: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let req = format!("GET /api/v1/health HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("healthcheck write failed: {e}"))?;
    let mut buf = [0u8; 64];
    let n = stream
        .read(&mut buf)
        .map_err(|e| format!("healthcheck read failed: {e}"))?;
    let line = String::from_utf8_lossy(&buf[..n]);
    if line.starts_with("HTTP/1.1 200") || line.starts_with("HTTP/1.0 200") {
        Ok(())
    } else {
        Err(format!(
            "unhealthy response: {}",
            line.lines().next().unwrap_or("")
        ))
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("");
    let rest = if args.len() > 1 { &args[1..] } else { &[] };

    let res: Result<Option<String>, String> = match cmd {
        "migrate" => pv_admin::migrate::cli().await.map(|()| None),
        "moderate-owner" => pv_admin::moderate::run_moderate(rest).await.map(Some),
        "signup-invite" => pv_admin::signup_invite::run_signup_invite(rest)
            .await
            .map(|()| None),
        "recover-accounts" => pv_admin::recover::run_recover(rest).await.map(Some),
        "status" => pv_admin::status::run_status(rest).await.map(Some),
        "healthcheck" => run_healthcheck(rest).map(|()| None),
        _ => Err(
            "Usage: pv-admin <migrate|moderate-owner|signup-invite|recover-accounts|status|healthcheck> [args...]"
                .to_string(),
        ),
    };

    match res {
        Ok(Some(msg)) => {
            println!("{msg}");
            ExitCode::SUCCESS
        }
        Ok(None) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("{msg}");
            ExitCode::FAILURE
        }
    }
}
