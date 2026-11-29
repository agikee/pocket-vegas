//! Isolated Cloudflare Tunnel Unix socket activation and visitor IP resolution.
//! Only the single `fstat(3)` + `UnixListener::from_raw_fd(3)` check uses `unsafe`.
#![allow(unsafe_code)]

use std::env;
use std::net::IpAddr;
use std::os::fd::FromRawFd;
use std::os::unix::net::UnixListener as StdUnixListener;

use http::HeaderMap;
use pv_core::error::{Problem, Result, ensure};
use tokio::net::UnixListener;

pub fn parse_tunnel_client_address(headers: &HeaderMap, is_unix_peer: bool) -> Result<String> {
    ensure(is_unix_peer, 503, "visitor_address_unavailable")?;
    let raw = headers
        .get("cf-connecting-ip")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.contains('%'))
        .ok_or_else(|| Problem::new(503, "visitor_address_unavailable"))?;
    // Reject multiple CF-Connecting-IP headers
    ensure(
        headers.get_all("cf-connecting-ip").iter().count() == 1,
        503,
        "visitor_address_unavailable",
    )?;
    let ip: IpAddr = raw
        .parse()
        .map_err(|_| Problem::new(503, "visitor_address_unavailable"))?;
    match ip {
        IpAddr::V4(v4) => Ok(v4.to_string()),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                Ok(mapped.to_string())
            } else {
                Ok(v6.to_string())
            }
        }
    }
}

pub fn has_tunnel_socket() -> std::result::Result<bool, String> {
    let pid = env::var("LISTEN_PID").ok().filter(|s| !s.is_empty());
    let fds = env::var("LISTEN_FDS").ok().filter(|s| !s.is_empty());
    let names = env::var("LISTEN_FDNAMES").ok().filter(|s| !s.is_empty());
    if pid.is_none() && fds.is_none() && names.is_none() {
        return Ok(false);
    }
    if pid.as_deref() != Some(&std::process::id().to_string())
        || fds.as_deref() != Some("1")
        || names.as_deref() != Some("pocketvegas-cloudflared")
    {
        return Err(
            "Expected one systemd socket named pocketvegas-cloudflared for this API process"
                .to_string(),
        );
    }
    Ok(true)
}

pub fn inherit_tunnel_listener() -> std::result::Result<UnixListener, String> {
    let mut stat = std::mem::MaybeUninit::<libc::stat>::zeroed();
    if unsafe { libc::fstat(3, stat.as_mut_ptr()) } != 0 {
        return Err("Failed to inspect inherited socket descriptor".to_string());
    }
    let st = unsafe { stat.assume_init() };
    if (st.st_mode & libc::S_IFMT) != libc::S_IFSOCK {
        return Err("The tunnel descriptor must be a Unix socket".to_string());
    }
    let std_listener = unsafe { StdUnixListener::from_raw_fd(3) };
    std_listener
        .set_nonblocking(true)
        .map_err(|e| format!("Failed to set tunnel socket nonblocking: {e}"))?;
    UnixListener::from_std(std_listener)
        .map_err(|e| format!("Failed to adopt Unix socket listener: {e}"))
}
