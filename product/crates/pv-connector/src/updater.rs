use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::time::Duration;

use pv_core::crypto::sha256_bytes;
use reqwest::Client;
use serde_json::{Value, json};

use crate::client::{read_agent_credentials, validate_origin};
use crate::daemon::restart_if_installed;
use crate::error::{ConnError, Result};

pub fn current_platform_slug() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "darwin-arm64",
        ("macos", "x86_64") => "darwin-x86_64",
        ("linux", "x86_64") => "linux-x86_64",
        ("linux", "aarch64") => "linux-arm64",
        _ => "default",
    }
}

pub async fn run_update(
    agent_file: Option<&Path>,
    explicit_origin: Option<&str>,
    target_bin: &Path,
    check_only: bool,
) -> Result<Value> {
    let origin = match explicit_origin {
        Some(o) => validate_origin(o)?,
        None => {
            let af = agent_file
                .ok_or_else(|| ConnError::new("Supply --origin URL or a paired agent.json"))?;
            read_agent_credentials(af)?.origin
        }
    };

    let http = Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| ConnError::new(format!("HTTP client failed: {e}")))?;

    let manifest_resp = http
        .get(format!("{origin}/connect/manifest.json"))
        .send()
        .await
        .map_err(|e| ConnError::new(format!("Failed to fetch connector manifest: {e}")))?;
    if !manifest_resp.status().is_success() {
        return Err(ConnError::with_status(
            manifest_resp.status().as_u16(),
            "Manifest unavailable on server",
        ));
    }
    let manifest: Value = manifest_resp
        .json()
        .await
        .map_err(|_| ConnError::new("Invalid connector manifest JSON"))?;

    let slug = current_platform_slug();
    let artifacts = manifest
        .get("artifacts")
        .and_then(Value::as_object)
        .ok_or_else(|| ConnError::new("Manifest missing artifacts"))?;
    let entry = artifacts
        .get(slug)
        .or_else(|| artifacts.get("default"))
        .ok_or_else(|| ConnError::new(format!("No connector artifact available for {slug}")))?;

    let rel_url = entry
        .get("url")
        .and_then(Value::as_str)
        .filter(|u| u.starts_with("/connect/"))
        .ok_or_else(|| ConnError::new("Invalid artifact URL in manifest"))?;
    let expected_sha = entry
        .get("sha256")
        .and_then(Value::as_str)
        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| ConnError::new("Invalid SHA-256 in manifest"))?;
    let server_version = manifest
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or("unknown");

    let current_sha = fs::read(target_bin)
        .ok()
        .map(|b| hex::encode(sha256_bytes(&b)));
    if current_sha.as_deref() == Some(expected_sha) {
        return Ok(json!({
            "updated": false,
            "upToDate": true,
            "platform": slug,
            "version": server_version,
            "sha256": expected_sha,
            "target": target_bin.to_string_lossy(),
        }));
    }

    if check_only {
        return Ok(json!({
            "updated": false,
            "upToDate": false,
            "platform": slug,
            "version": server_version,
            "currentSha256": current_sha,
            "expectedSha256": expected_sha,
            "target": target_bin.to_string_lossy(),
        }));
    }

    let bin_resp = http
        .get(format!("{origin}{rel_url}"))
        .send()
        .await
        .map_err(|e| ConnError::new(format!("Failed to download connector binary: {e}")))?;
    if !bin_resp.status().is_success() {
        return Err(ConnError::with_status(
            bin_resp.status().as_u16(),
            "Connector binary download failed",
        ));
    }
    let bytes = bin_resp
        .bytes()
        .await
        .map_err(|e| ConnError::new(format!("Failed reading binary stream: {e}")))?;
    if bytes.is_empty() || bytes.len() > 64 * 1024 * 1024 {
        return Err(ConnError::new("Unexpected connector binary size"));
    }

    let actual_sha = hex::encode(sha256_bytes(&bytes));
    if !actual_sha.eq_ignore_ascii_case(expected_sha) {
        return Err(ConnError::new(format!(
            "SHA-256 mismatch: expected {expected_sha}, got {actual_sha}"
        )));
    }

    let parent = target_bin
        .parent()
        .ok_or_else(|| ConnError::new("Invalid target binary path"))?;
    fs::create_dir_all(parent)?;
    let tmp_path = parent.join(format!(".pocketvegas-update-{}.tmp", std::process::id()));
    let write_res = (|| -> Result<()> {
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o700)
            .open(&tmp_path)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
        drop(f);
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o755))?;
        fs::rename(&tmp_path, target_bin)?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    let daemon_restarted = match agent_file {
        Some(af) => restart_if_installed(af, target_bin).unwrap_or(false),
        None => false,
    };

    Ok(json!({
        "updated": true,
        "platform": slug,
        "version": server_version,
        "sha256": actual_sha,
        "target": target_bin.to_string_lossy(),
        "daemonRestarted": daemon_restarted,
    }))
}
