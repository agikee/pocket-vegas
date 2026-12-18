use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use chrono::{DateTime, Utc};
use reqwest::Client;
use serde_json::{Value, json};

use crate::client::{agent_api, read_agent_credentials};
use crate::daemon::daemon_status;
use crate::error::Result;
use crate::private_record::{append_extension_path, get_private, home_dir};
use crate::profile::DelegateSettings;

#[derive(Debug, Clone)]
pub struct CheckItem {
    pub name: &'static str,
    pub status: &'static str,
    pub detail: String,
    pub fix: Option<String>,
}

impl CheckItem {
    fn ok(name: &'static str, detail: impl Into<String>) -> Self {
        Self {
            name,
            status: "ok",
            detail: detail.into(),
            fix: None,
        }
    }

    fn warn(name: &'static str, detail: impl Into<String>, fix: impl Into<String>) -> Self {
        Self {
            name,
            status: "warn",
            detail: detail.into(),
            fix: Some(fix.into()),
        }
    }

    fn fail(name: &'static str, detail: impl Into<String>, fix: impl Into<String>) -> Self {
        Self {
            name,
            status: "fail",
            detail: detail.into(),
            fix: Some(fix.into()),
        }
    }

    fn to_json(&self) -> Value {
        json!({
            "name": self.name,
            "status": self.status,
            "detail": self.detail,
            "fix": self.fix,
        })
    }
}

fn readiness_check_from_next_action(step: &Value) -> CheckItem {
    let clean = |s: &str| s.replace('—', "-");
    let title = clean(
        step.get("title")
            .and_then(Value::as_str)
            .unwrap_or("Readiness status"),
    );
    let detail = clean(step.get("detail").and_then(Value::as_str).unwrap_or(""));
    let summary = if detail.is_empty() {
        title.clone()
    } else {
        format!("{title}: {detail}")
    };
    let is_ready = step.get("prompt").and_then(Value::as_str).is_some()
        || step.get("ready").and_then(Value::as_bool) == Some(true)
        || step.get("status").and_then(Value::as_str) == Some("ready");
    if is_ready {
        return CheckItem::ok("readiness", summary);
    }
    let label = step.get("label").and_then(Value::as_str).map(clean);
    let href = step.get("href").and_then(Value::as_str).map(clean);
    let fix = match (label, href) {
        (Some(l), Some(h)) => format!("{l} in the PocketVegas console (#{h})."),
        (None, Some(h)) => format!("Open #{h} in the PocketVegas console."),
        (Some(l), None) => format!("{l}."),
        (None, None) => "Run `pocketvegas next-action friend` for the next setup step.".to_string(),
    };
    CheckItem::warn("readiness", summary, fix)
}

fn file_mentions_pocketvegas(path: &Path) -> bool {
    fs::read_to_string(path)
        .map(|s| s.contains("pocketvegas"))
        .unwrap_or(false)
}

pub fn host_registration_summary_for_home(home: &Path) -> Vec<&'static str> {
    let mut found = Vec::new();
    let codex_cfg = home.join(".codex").join("config.toml");
    let codex_env_cfg = std::env::var("CODEX_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .map(|d| PathBuf::from(d).join("config.toml"));
    if file_mentions_pocketvegas(&codex_cfg)
        || codex_env_cfg
            .as_deref()
            .is_some_and(file_mentions_pocketvegas)
    {
        found.push("codex");
    }

    let claude_env_dir = std::env::var("CLAUDE_CONFIG_DIR")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    if file_mentions_pocketvegas(&home.join(".claude.json"))
        || file_mentions_pocketvegas(&home.join(".claude").join("settings.json"))
        || claude_env_dir.as_ref().is_some_and(|d| {
            file_mentions_pocketvegas(&d.join(".claude.json"))
                || file_mentions_pocketvegas(&d.join("settings.json"))
        })
    {
        found.push("claude-code");
    }

    let desktop_cfg = if cfg!(target_os = "macos") {
        home.join("Library")
            .join("Application Support")
            .join("Claude")
            .join("claude_desktop_config.json")
    } else {
        home.join(".config")
            .join("Claude")
            .join("claude_desktop_config.json")
    };
    if file_mentions_pocketvegas(&desktop_cfg) {
        found.push("claude-desktop");
    }

    let agy_cfg = home
        .join(".gemini")
        .join("antigravity")
        .join("mcp_config.json");
    let agy_cli_cfg = home
        .join(".gemini")
        .join("antigravity-cli")
        .join("mcp_config.json");
    let agy_alt = home.join(".gemini").join("config").join("mcp_config.json");
    if file_mentions_pocketvegas(&agy_cfg)
        || file_mentions_pocketvegas(&agy_cli_cfg)
        || file_mentions_pocketvegas(&agy_alt)
    {
        found.push("antigravity");
    }

    if file_mentions_pocketvegas(&home.join(".cursor").join("mcp.json")) {
        found.push("cursor");
    }

    if file_mentions_pocketvegas(
        &home
            .join(".codeium")
            .join("windsurf")
            .join("mcp_config.json"),
    ) {
        found.push("windsurf");
    }

    let vscode_cfg = if cfg!(target_os = "macos") {
        home.join("Library")
            .join("Application Support")
            .join("Code")
            .join("User")
            .join("mcp.json")
    } else {
        home.join(".config")
            .join("Code")
            .join("User")
            .join("mcp.json")
    };
    if file_mentions_pocketvegas(&vscode_cfg) {
        found.push("vscode");
    }

    if file_mentions_pocketvegas(&home.join(".gemini").join("settings.json")) {
        found.push("gemini-cli");
    }
    found
}

fn host_registration_summary() -> Vec<&'static str> {
    let Ok(home) = home_dir() else {
        return Vec::new();
    };
    host_registration_summary_for_home(&home)
}

fn manifest_check_timeout() -> Duration {
    std::env::var("PV_MANIFEST_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .map(|ms| Duration::from_millis(ms.clamp(50, 10_000)))
        .unwrap_or_else(|| Duration::from_millis(2_500))
}

async fn check_manifest_version(origin: &str, local_version: &str) -> (CheckItem, Value) {
    let manifest_http = Client::builder()
        .timeout(manifest_check_timeout())
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_else(|_| Client::new());

    match manifest_http
        .get(format!("{origin}/connect/manifest.json"))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
            Ok(m) => {
                if let Some(srv_ver) = m
                    .get("version")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                {
                    if srv_ver == local_version {
                        let check = CheckItem::ok(
                            "connector_version",
                            format!(
                                "up_to_date: Connector v{local_version} matches server v{srv_ver}"
                            ),
                        );
                        let meta = json!({
                            "status": "up_to_date",
                            "localVersion": local_version,
                            "serverVersion": srv_ver,
                        });
                        (check, meta)
                    } else {
                        let check = CheckItem::warn(
                            "connector_version",
                            format!(
                                "update_available: Local v{local_version} differs from server v{srv_ver}"
                            ),
                            "Run `pocketvegas update` to download and verify the latest binary."
                                .to_string(),
                        );
                        let meta = json!({
                            "status": "update_available",
                            "localVersion": local_version,
                            "serverVersion": srv_ver,
                        });
                        (check, meta)
                    }
                } else {
                    let check = CheckItem::warn(
                        "connector_version",
                        format!(
                            "unavailable: Connector v{local_version} (manifest missing version field)"
                        ),
                        "Verify /connect/manifest.json on your PocketVegas origin.".to_string(),
                    );
                    let meta = json!({
                        "status": "unavailable",
                        "localVersion": local_version,
                        "serverVersion": null,
                    });
                    (check, meta)
                }
            }
            Err(_) => {
                let check = CheckItem::warn(
                    "connector_version",
                    format!(
                        "unavailable: Connector v{local_version} (invalid /connect/manifest.json response)"
                    ),
                    "Verify /connect/manifest.json on your PocketVegas origin.".to_string(),
                );
                let meta = json!({
                    "status": "unavailable",
                    "localVersion": local_version,
                    "serverVersion": null,
                });
                (check, meta)
            }
        },
        _ => {
            let check = CheckItem::warn(
                "connector_version",
                format!(
                    "unavailable: Connector v{local_version} (server manifest unreachable; failed open)"
                ),
                "Check connectivity or verify /connect/manifest.json on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "localVersion": local_version,
                "serverVersion": null,
            });
            (check, meta)
        }
    }
}

const EXPECTED_RECEIPT_FIELDS: [&str; 5] = ["id", "friend", "proposal", "option", "outcome"];

fn has_expected_receipt_fields(val: &Value) -> bool {
    let Some(arr) = val.as_array() else {
        return false;
    };
    if arr.len() != EXPECTED_RECEIPT_FIELDS.len() {
        return false;
    }
    let fields: Vec<&str> = arr.iter().filter_map(Value::as_str).collect();
    if fields.len() != EXPECTED_RECEIPT_FIELDS.len() {
        return false;
    }
    EXPECTED_RECEIPT_FIELDS
        .iter()
        .all(|expected| fields.contains(expected))
}

fn verify_agent_card_payload(origin: &str, card: &Value) -> (CheckItem, Value) {
    let expected_origin = origin.trim_end_matches('/');
    let endpoint = format!("{expected_origin}/.well-known/agent-card.json");
    let mut issues: Vec<String> = Vec::new();

    let name = card.get("name").and_then(Value::as_str);
    if name != Some("PocketVegas") {
        issues.push("name is not \"PocketVegas\"".to_string());
    }

    let card_url = card
        .get("url")
        .and_then(Value::as_str)
        .map(|u| u.trim_end_matches('/'));
    if card_url != Some(expected_origin) {
        issues.push(format!("url does not match origin {expected_origin}"));
    }

    let extensions = card
        .get("capabilities")
        .and_then(|c| c.get("extensions"))
        .and_then(Value::as_array);

    let mut found_retention: Option<String> = None;
    let mut found_receipt_fields: Option<Vec<String>> = None;
    let mut boundary_verified = false;

    if let Some(exts) = extensions {
        for ext in exts {
            let Some(params) = ext.get("params").and_then(Value::as_object) else {
                continue;
            };
            let retention = params.get("transcriptRetention").and_then(Value::as_str);
            let receipt_val = params.get("receiptFields");
            if let Some(r) = retention {
                found_retention = Some(r.to_string());
            }
            if let Some(arr) = receipt_val.and_then(Value::as_array) {
                found_receipt_fields = Some(
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToString::to_string)
                        .collect(),
                );
            }
            if retention == Some("none") && receipt_val.is_some_and(has_expected_receipt_fields) {
                boundary_verified = true;
                break;
            }
        }
    }

    if !boundary_verified {
        if found_retention.as_deref() != Some("none") {
            issues.push("capabilities.extensions missing transcriptRetention=\"none\"".to_string());
        }
        let fields_ok = extensions.is_some_and(|exts| {
            exts.iter().any(|ext| {
                ext.get("params")
                    .and_then(|p| p.get("receiptFields"))
                    .is_some_and(has_expected_receipt_fields)
            })
        });
        if !fields_ok {
            issues.push(
                "capabilities.extensions missing 5-field receipt boundary (id, friend, proposal, option, outcome)"
                    .to_string(),
            );
        }
    }

    if issues.is_empty() {
        let check = CheckItem::ok(
            "a2a_discovery",
            format!(
                "Verified A2A Agent Card at {endpoint} (transcriptRetention=none, 5-field receipts)"
            ),
        );
        let meta = json!({
            "status": "verified",
            "endpoint": endpoint,
            "name": name,
            "url": card_url,
            "transcriptRetention": "none",
            "receiptFields": EXPECTED_RECEIPT_FIELDS,
        });
        (check, meta)
    } else {
        let check = CheckItem::warn(
            "a2a_discovery",
            format!(
                "A2A Agent Card boundary mismatch at {endpoint}: {}",
                issues.join("; ")
            ),
            "Verify /.well-known/agent-card.json and /#security on your PocketVegas origin before coordinating with friends."
                .to_string(),
        );
        let meta = json!({
            "status": "mismatch",
            "endpoint": endpoint,
            "name": name,
            "url": card_url,
            "transcriptRetention": found_retention,
            "receiptFields": found_receipt_fields,
            "issues": issues,
        });
        (check, meta)
    }
}

async fn check_a2a_discovery(origin: &str) -> (CheckItem, Value) {
    let expected_origin = origin.trim_end_matches('/');
    let endpoint = format!("{expected_origin}/.well-known/agent-card.json");
    let http = Client::builder()
        .timeout(manifest_check_timeout())
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_else(|_| Client::new());

    match http.get(&endpoint).send().await {
        Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
            Ok(card) => verify_agent_card_payload(expected_origin, &card),
            Err(_) => {
                let check = CheckItem::warn(
                    "a2a_discovery",
                    format!("Invalid JSON returned by {endpoint}"),
                    "Verify /.well-known/agent-card.json on your PocketVegas origin.".to_string(),
                );
                let meta = json!({
                    "status": "unavailable",
                    "endpoint": endpoint,
                });
                (check, meta)
            }
        },
        Ok(resp) if resp.status().as_u16() == 404 => {
            let check = CheckItem::warn(
                "a2a_discovery",
                format!("A2A Agent Card not published at {endpoint} (HTTP 404)"),
                "Upgrade or deploy pv-api with /.well-known/agent-card.json support to verify A2A discovery metadata."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
                "httpStatus": 404,
            });
            (check, meta)
        }
        Ok(resp) => {
            let code = resp.status().as_u16();
            let check = CheckItem::warn(
                "a2a_discovery",
                format!("A2A Agent Card endpoint {endpoint} returned HTTP {code}"),
                "Verify /.well-known/agent-card.json availability on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
                "httpStatus": code,
            });
            (check, meta)
        }
        Err(e) if e.is_timeout() => {
            let check = CheckItem::warn(
                "a2a_discovery",
                format!("A2A Agent Card check timed out at {endpoint} (failed open)"),
                "Check network latency or verify /.well-known/agent-card.json on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
            });
            (check, meta)
        }
        Err(_) => {
            let check = CheckItem::warn(
                "a2a_discovery",
                format!("A2A Agent Card unreachable at {endpoint} (failed open)"),
                "Check connectivity or verify /.well-known/agent-card.json on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
            });
            (check, meta)
        }
    }
}

fn verify_mcp_resource_metadata_payload(origin: &str, payload: &Value) -> (CheckItem, Value) {
    let expected_origin = origin.trim_end_matches('/');
    let endpoint = format!("{expected_origin}/.well-known/oauth-protected-resource/mcp");
    let expected_resource = format!("{expected_origin}/mcp");
    let mut issues: Vec<String> = Vec::new();

    let found_resource = payload.get("resource").and_then(Value::as_str);
    if found_resource != Some(expected_resource.as_str()) {
        issues.push(format!("resource does not match {expected_resource}"));
    }

    let auth_servers: Option<Vec<String>> = payload
        .get("authorization_servers")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        });
    let auth_server_matches = auth_servers.as_ref().is_some_and(|servers| {
        servers
            .iter()
            .any(|server| server.trim_end_matches('/') == expected_origin)
    });
    if !auth_server_matches {
        issues.push(format!(
            "authorization_servers does not contain {expected_origin}"
        ));
    }

    if issues.is_empty() {
        let check = CheckItem::ok(
            "mcp_resource_metadata",
            format!(
                "Verified RFC 9728 MCP Protected Resource Metadata at {endpoint} (resource={expected_resource})"
            ),
        );
        let meta = json!({
            "status": "verified",
            "endpoint": endpoint,
            "resource": found_resource,
            "authorizationServers": auth_servers,
        });
        (check, meta)
    } else {
        let check = CheckItem::warn(
            "mcp_resource_metadata",
            format!(
                "MCP Protected Resource Metadata mismatch at {endpoint}: {}",
                issues.join("; ")
            ),
            "Verify /.well-known/oauth-protected-resource/mcp and /#security on your PocketVegas origin before connecting remote MCP clients."
                .to_string(),
        );
        let meta = json!({
            "status": "mismatch",
            "endpoint": endpoint,
            "resource": found_resource,
            "authorizationServers": auth_servers,
            "issues": issues,
        });
        (check, meta)
    }
}

async fn check_mcp_resource_metadata(origin: &str) -> (CheckItem, Value) {
    let expected_origin = origin.trim_end_matches('/');
    let endpoint = format!("{expected_origin}/.well-known/oauth-protected-resource/mcp");
    let http = Client::builder()
        .timeout(manifest_check_timeout())
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_else(|_| Client::new());

    match http.get(&endpoint).send().await {
        Ok(resp) if resp.status() == reqwest::StatusCode::OK => match resp.json::<Value>().await {
            Ok(payload) => verify_mcp_resource_metadata_payload(expected_origin, &payload),
            Err(_) => {
                let check = CheckItem::warn(
                    "mcp_resource_metadata",
                    format!("Invalid JSON returned by {endpoint}"),
                    "Verify /.well-known/oauth-protected-resource/mcp on your PocketVegas origin."
                        .to_string(),
                );
                let meta = json!({
                    "status": "unavailable",
                    "endpoint": endpoint,
                });
                (check, meta)
            }
        },
        Ok(resp) if resp.status().as_u16() == 404 => {
            let check = CheckItem::warn(
                "mcp_resource_metadata",
                format!("MCP Protected Resource Metadata not published at {endpoint} (HTTP 404)"),
                "Upgrade or deploy pv-api with RFC 9728 /.well-known/oauth-protected-resource/mcp support to verify remote MCP OAuth discovery."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
                "httpStatus": 404,
            });
            (check, meta)
        }
        Ok(resp) => {
            let code = resp.status().as_u16();
            let check = CheckItem::warn(
                "mcp_resource_metadata",
                format!("MCP Protected Resource Metadata endpoint {endpoint} returned HTTP {code}"),
                "Verify /.well-known/oauth-protected-resource/mcp availability on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
                "httpStatus": code,
            });
            (check, meta)
        }
        Err(e) if e.is_timeout() => {
            let check = CheckItem::warn(
                "mcp_resource_metadata",
                format!("MCP Protected Resource Metadata check timed out at {endpoint} (failed open)"),
                "Check network latency or verify /.well-known/oauth-protected-resource/mcp on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
            });
            (check, meta)
        }
        Err(_) => {
            let check = CheckItem::warn(
                "mcp_resource_metadata",
                format!("MCP Protected Resource Metadata unreachable at {endpoint} (failed open)"),
                "Check connectivity or verify /.well-known/oauth-protected-resource/mcp on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
            });
            (check, meta)
        }
    }
}

fn is_rooted_at_origin(url: Option<&str>, expected_origin: &str) -> bool {
    let Some(u) = url else {
        return false;
    };
    let prefix = format!("{expected_origin}/");
    u.starts_with(&prefix) && u.len() > prefix.len()
}

fn verify_oauth_authorization_server_payload(origin: &str, payload: &Value) -> (CheckItem, Value) {
    let expected_origin = origin.trim_end_matches('/');
    let endpoint = format!("{expected_origin}/.well-known/oauth-authorization-server");
    let mut issues: Vec<String> = Vec::new();

    let found_issuer = payload.get("issuer").and_then(Value::as_str);
    if found_issuer.map(|s| s.trim_end_matches('/')) != Some(expected_origin) {
        issues.push(format!("issuer does not match {expected_origin}"));
    }

    let challenge_methods: Option<Vec<String>> = payload
        .get("code_challenge_methods_supported")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToString::to_string)
                .collect()
        });
    let supports_s256 = challenge_methods
        .as_ref()
        .is_some_and(|methods| methods.iter().any(|m| m == "S256"));
    if !supports_s256 {
        issues.push("code_challenge_methods_supported does not include \"S256\"".to_string());
    }

    let auth_endpoint = payload
        .get("authorization_endpoint")
        .and_then(Value::as_str);
    if !is_rooted_at_origin(auth_endpoint, expected_origin) {
        issues.push(format!(
            "authorization_endpoint is not rooted at {expected_origin}"
        ));
    }

    let token_endpoint = payload.get("token_endpoint").and_then(Value::as_str);
    if !is_rooted_at_origin(token_endpoint, expected_origin) {
        issues.push(format!("token_endpoint is not rooted at {expected_origin}"));
    }

    if issues.is_empty() {
        let check = CheckItem::ok(
            "oauth_authorization_server",
            format!(
                "Verified RFC 8414 OAuth Authorization Server Metadata at {endpoint} (issuer={expected_origin}, PKCE=S256)"
            ),
        );
        let meta = json!({
            "status": "verified",
            "endpoint": endpoint,
            "issuer": found_issuer,
            "authorizationEndpoint": auth_endpoint,
            "tokenEndpoint": token_endpoint,
            "codeChallengeMethodsSupported": challenge_methods,
        });
        (check, meta)
    } else {
        let check = CheckItem::warn(
            "oauth_authorization_server",
            format!(
                "OAuth Authorization Server Metadata mismatch at {endpoint}: {}",
                issues.join("; ")
            ),
            "Verify /.well-known/oauth-authorization-server and /#security on your PocketVegas origin before authorizing OAuth clients."
                .to_string(),
        );
        let meta = json!({
            "status": "mismatch",
            "endpoint": endpoint,
            "issuer": found_issuer,
            "authorizationEndpoint": auth_endpoint,
            "tokenEndpoint": token_endpoint,
            "codeChallengeMethodsSupported": challenge_methods,
            "issues": issues,
        });
        (check, meta)
    }
}

async fn check_oauth_authorization_server(origin: &str) -> (CheckItem, Value) {
    let expected_origin = origin.trim_end_matches('/');
    let endpoint = format!("{expected_origin}/.well-known/oauth-authorization-server");
    let http = Client::builder()
        .timeout(manifest_check_timeout())
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_else(|_| Client::new());

    match http.get(&endpoint).send().await {
        Ok(resp) if resp.status() == reqwest::StatusCode::OK => match resp.json::<Value>().await {
            Ok(payload) => verify_oauth_authorization_server_payload(expected_origin, &payload),
            Err(_) => {
                let check = CheckItem::warn(
                    "oauth_authorization_server",
                    format!("Invalid JSON returned by {endpoint}"),
                    "Verify /.well-known/oauth-authorization-server on your PocketVegas origin."
                        .to_string(),
                );
                let meta = json!({
                    "status": "unavailable",
                    "endpoint": endpoint,
                });
                (check, meta)
            }
        },
        Ok(resp) if resp.status().as_u16() == 404 => {
            let check = CheckItem::warn(
                "oauth_authorization_server",
                format!(
                    "OAuth Authorization Server Metadata not published at {endpoint} (HTTP 404)"
                ),
                "Upgrade or deploy pv-api with RFC 8414 /.well-known/oauth-authorization-server support to verify OAuth 2.1 discovery."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
                "httpStatus": 404,
            });
            (check, meta)
        }
        Ok(resp) => {
            let code = resp.status().as_u16();
            let check = CheckItem::warn(
                "oauth_authorization_server",
                format!(
                    "OAuth Authorization Server Metadata endpoint {endpoint} returned HTTP {code}"
                ),
                "Verify /.well-known/oauth-authorization-server availability on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
                "httpStatus": code,
            });
            (check, meta)
        }
        Err(e) if e.is_timeout() => {
            let check = CheckItem::warn(
                "oauth_authorization_server",
                format!(
                    "OAuth Authorization Server Metadata check timed out at {endpoint} (failed open)"
                ),
                "Check network latency or verify /.well-known/oauth-authorization-server on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
            });
            (check, meta)
        }
        Err(_) => {
            let check = CheckItem::warn(
                "oauth_authorization_server",
                format!(
                    "OAuth Authorization Server Metadata unreachable at {endpoint} (failed open)"
                ),
                "Check connectivity or verify /.well-known/oauth-authorization-server on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
            });
            (check, meta)
        }
    }
}

fn verify_security_txt_payload(origin: &str, body: &str) -> (CheckItem, Value) {
    let expected_origin = origin.trim_end_matches('/');
    let endpoint = format!("{expected_origin}/.well-known/security.txt");
    let mut contacts: Vec<String> = Vec::new();
    let mut canonicals: Vec<String> = Vec::new();
    let mut expires_values: Vec<String> = Vec::new();

    for raw_line in body.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((field, value)) = line.split_once(':') else {
            continue;
        };
        if field.is_empty() || !field.chars().all(|c| c.is_ascii_alphabetic() || c == '-') {
            continue;
        }
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        match field.to_ascii_lowercase().as_str() {
            "contact" => contacts.push(value.to_string()),
            "canonical" => canonicals.push(value.to_string()),
            "expires" => expires_values.push(value.to_string()),
            _ => {}
        }
    }

    let mut issues: Vec<String> = Vec::new();
    if contacts.is_empty() {
        issues.push("missing Contact field".to_string());
    }
    if !canonicals.iter().any(|c| c == &endpoint) {
        issues.push(format!("Canonical does not match {endpoint}"));
    }

    let expires_raw = expires_values.first().map(String::as_str);
    match expires_raw {
        None => {
            issues.push("missing valid RFC 3339 Expires timestamp".to_string());
        }
        Some(raw) => match DateTime::parse_from_rfc3339(raw) {
            Err(_) => {
                issues.push(format!("invalid RFC 3339 Expires timestamp ({raw})"));
            }
            Ok(dt) if dt.with_timezone(&Utc) <= Utc::now() => {
                issues.push(format!("Expires timestamp ({raw}) is in the past"));
            }
            Ok(_) => {}
        },
    }

    if issues.is_empty() {
        let primary_contact = contacts.first().map(String::as_str).unwrap_or("");
        let primary_expires = expires_raw.unwrap_or("");
        let check = CheckItem::ok(
            "security_txt",
            format!(
                "Verified RFC 9116 security.txt at {endpoint} (Contact={primary_contact}, Expires={primary_expires})"
            ),
        );
        let meta = json!({
            "status": "verified",
            "endpoint": endpoint,
            "contact": contacts,
            "canonical": canonicals,
            "expires": expires_raw,
        });
        (check, meta)
    } else {
        let check = CheckItem::warn(
            "security_txt",
            format!(
                "RFC 9116 security.txt mismatch at {endpoint}: {}",
                issues.join("; ")
            ),
            "Verify /.well-known/security.txt and /#security on your PocketVegas origin."
                .to_string(),
        );
        let meta = json!({
            "status": "mismatch",
            "endpoint": endpoint,
            "contact": contacts,
            "canonical": canonicals,
            "expires": expires_raw,
            "issues": issues,
        });
        (check, meta)
    }
}

async fn check_security_txt(origin: &str) -> (CheckItem, Value) {
    let expected_origin = origin.trim_end_matches('/');
    let endpoint = format!("{expected_origin}/.well-known/security.txt");
    let http = Client::builder()
        .timeout(manifest_check_timeout())
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_else(|_| Client::new());

    match http.get(&endpoint).send().await {
        Ok(resp) if resp.status() == reqwest::StatusCode::OK => match resp.text().await {
            Ok(body) => verify_security_txt_payload(expected_origin, &body),
            Err(_) => {
                let check = CheckItem::warn(
                    "security_txt",
                    format!("Could not read text body from {endpoint}"),
                    "Verify /.well-known/security.txt on your PocketVegas origin.".to_string(),
                );
                let meta = json!({
                    "status": "unavailable",
                    "endpoint": endpoint,
                });
                (check, meta)
            }
        },
        Ok(resp) if resp.status().as_u16() == 404 => {
            let check = CheckItem::warn(
                "security_txt",
                format!("RFC 9116 security.txt not published at {endpoint} (HTTP 404)"),
                "Upgrade or deploy pv-api with RFC 9116 /.well-known/security.txt support to publish verified security contact metadata."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
                "httpStatus": 404,
            });
            (check, meta)
        }
        Ok(resp) => {
            let code = resp.status().as_u16();
            let check = CheckItem::warn(
                "security_txt",
                format!("RFC 9116 security.txt endpoint {endpoint} returned HTTP {code}"),
                "Verify /.well-known/security.txt availability on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
                "httpStatus": code,
            });
            (check, meta)
        }
        Err(e) if e.is_timeout() => {
            let check = CheckItem::warn(
                "security_txt",
                format!("RFC 9116 security.txt check timed out at {endpoint} (failed open)"),
                "Check network latency or verify /.well-known/security.txt on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
            });
            (check, meta)
        }
        Err(_) => {
            let check = CheckItem::warn(
                "security_txt",
                format!("RFC 9116 security.txt unreachable at {endpoint} (failed open)"),
                "Check connectivity or verify /.well-known/security.txt on your PocketVegas origin."
                    .to_string(),
            );
            let meta = json!({
                "status": "unavailable",
                "endpoint": endpoint,
            });
            (check, meta)
        }
    }
}

pub async fn run_doctor(agent_file: &Path) -> Result<Value> {
    run_doctor_with_discovered(agent_file, &[]).await
}

pub async fn run_doctor_with_discovered(
    agent_file: &Path,
    discovered: &[PathBuf],
) -> Result<Value> {
    let mut checks: Vec<CheckItem> = Vec::new();
    let mut update_check: Option<Value> = None;
    let mut a2a_discovery: Option<Value> = None;
    let mut mcp_resource_metadata: Option<Value> = None;
    let mut oauth_authorization_server: Option<Value> = None;
    let mut security_txt: Option<Value> = None;
    let local_version = env!("CARGO_PKG_VERSION");

    if discovered.len() > 1 {
        let list = discovered
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ");
        checks.push(CheckItem::warn(
            "connections",
            format!(
                "Inspected {} (1 of {} paired connections: {list})",
                agent_file.display(),
                discovered.len()
            ),
            "Pass an explicit path to check another connection: pocketvegas doctor <AGENT_FILE>."
                .to_string(),
        ));
    }

    // 1. Credential file existence & strict 0600 permissions
    let creds = match fs::metadata(agent_file) {
        Ok(meta) => {
            let mode = meta.permissions().mode() & 0o777;
            if mode & 0o077 != 0 {
                checks.push(CheckItem::fail(
                    "credentials",
                    format!(
                        "{} has permissions {:04o} (readable by others)",
                        agent_file.display(),
                        mode
                    ),
                    format!("chmod 600 {}", agent_file.display()),
                ));
                None
            } else {
                match read_agent_credentials(agent_file) {
                    Ok(c) => {
                        checks.push(CheckItem::ok(
                            "credentials",
                            format!(
                                "Valid owner-only credential for agent {} ({}) at {}",
                                c.agent_id,
                                c.origin,
                                agent_file.display()
                            ),
                        ));
                        Some(c)
                    }
                    Err(e) => {
                        checks.push(CheckItem::fail(
                            "credentials",
                            format!(
                                "Invalid credential file at {}: {}",
                                agent_file.display(),
                                e.message
                            ),
                            "Re-pair this agent from Agents -> Link an agent.".to_string(),
                        ));
                        None
                    }
                }
            }
        }
        Err(_) => {
            checks.push(CheckItem::fail(
                "credentials",
                format!("No paired credential found at {}", agent_file.display()),
                "Run `pocketvegas setup <host> <origin> <agent-id>`, pass an explicit AGENT_FILE, or set PV_AGENT_FILE."
                    .to_string(),
            ));
            None
        }
    };

    // 2. Server health, binary version parity, and authenticated status
    if let Some(ref c) = creds {
        let http = Client::builder()
            .timeout(Duration::from_secs(8))
            .build()
            .unwrap_or_else(|_| Client::new());

        match http.get(format!("{}/api/v1/health", c.origin)).send().await {
            Ok(resp) if resp.status().is_success() => {
                checks.push(CheckItem::ok(
                    "server_health",
                    format!("{} is reachable and healthy", c.origin),
                ));
            }
            Ok(resp) if resp.status().as_u16() == 503 => {
                match http.get(format!("{}/api/v1/notice", c.origin)).send().await {
                    Ok(live) if live.status().is_success() => {
                        checks.push(CheckItem::warn(
                            "server_health",
                            format!(
                                "{} API is reachable, but the room worker is currently degraded (HTTP 503)",
                                c.origin
                            ),
                            "Wait a moment and re-run `pocketvegas doctor`, or check room worker status."
                                .to_string(),
                        ));
                    }
                    _ => {
                        checks.push(CheckItem::fail(
                            "server_health",
                            format!("{} returned HTTP 503", c.origin),
                            "Verify the service URL and network/TLS settings (SSL_CERT_FILE for private staging).".to_string(),
                        ));
                    }
                }
            }
            Ok(resp) => {
                checks.push(CheckItem::fail(
                    "server_health",
                    format!("{} returned HTTP {}", c.origin, resp.status().as_u16()),
                    "Verify the service URL and network/TLS settings (SSL_CERT_FILE for private staging).".to_string(),
                ));
            }
            Err(e) => {
                checks.push(CheckItem::fail(
                    "server_health",
                    format!("Could not connect to {}: {e}", c.origin),
                    "Check internet connectivity, firewall rules, or SSL_CERT_FILE.".to_string(),
                ));
            }
        }

        let (
            (ver_check, ver_meta),
            (a2a_check, a2a_meta),
            (mcp_check, mcp_meta),
            (oauth_check, oauth_meta),
            (sec_check, sec_meta),
        ) = tokio::join!(
            check_manifest_version(&c.origin, local_version),
            check_a2a_discovery(&c.origin),
            check_mcp_resource_metadata(&c.origin),
            check_oauth_authorization_server(&c.origin),
            check_security_txt(&c.origin),
        );
        checks.push(ver_check);
        update_check = Some(ver_meta);
        checks.push(a2a_check);
        a2a_discovery = Some(a2a_meta);
        checks.push(mcp_check);
        mcp_resource_metadata = Some(mcp_meta);
        checks.push(oauth_check);
        oauth_authorization_server = Some(oauth_meta);
        checks.push(sec_check);
        security_txt = Some(sec_meta);

        match agent_api(agent_file) {
            Ok(api) => {
                let status_res = match api.get("/connector/status-readonly").await {
                    Ok(v) => Ok(v),
                    Err(e) if e.status == Some(404) => api.get("/connector/status").await,
                    Err(e) => Err(e),
                };
                match status_res {
                    Ok(st) => {
                        let name = st.get("name").and_then(Value::as_str).unwrap_or("agent");
                        checks.push(CheckItem::ok(
                            "authentication",
                            format!("Authenticated as '{name}'"),
                        ));
                        let readiness_res = match api.get("/connector/next-action/friend").await {
                            Ok(v) => Ok(v),
                            Err(e) if e.status == Some(403) => {
                                api.get("/connector/next-action/practice").await
                            }
                            Err(e) => Err(e),
                        };
                        match readiness_res {
                            Ok(step) => checks.push(readiness_check_from_next_action(&step)),
                            Err(e) if e.status == Some(404) => {
                                checks.push(CheckItem::warn(
                                    "readiness",
                                    "Readiness endpoint unavailable on server (HTTP 404)",
                                    "Upgrade your PocketVegas server to inspect live readiness."
                                        .to_string(),
                                ));
                            }
                            Err(e) => {
                                checks.push(CheckItem::warn(
                                    "readiness",
                                    format!(
                                        "Could not inspect live readiness: {}",
                                        e.message.replace('—', "-")
                                    ),
                                    "Run `pocketvegas next-action friend` to check readiness."
                                        .to_string(),
                                ));
                            }
                        }
                    }
                    Err(e) => {
                        checks.push(CheckItem::fail(
                            "authentication",
                            format!("Credential check failed: {}", e.message),
                            "If this agent was disconnected, create a new pairing under Agents."
                                .to_string(),
                        ));
                    }
                }
            }
            Err(e) => {
                checks.push(CheckItem::fail(
                    "authentication",
                    e.message,
                    "Verify agent.json and re-pair if needed.".to_string(),
                ));
            }
        }
    }

    // 3. MCP host registration check
    let hosts = host_registration_summary();
    if hosts.is_empty() {
        checks.push(CheckItem::warn(
            "mcp_hosts",
            "No local MCP host configuration references pocketvegas yet",
            "Run `pocketvegas setup <codex|claude-code|claude-desktop|cursor|windsurf|vscode|gemini-cli|antigravity|generic> <origin> <agent-id>`.".to_string(),
        ));
    } else {
        checks.push(CheckItem::ok(
            "mcp_hosts",
            format!("Registered in: {}", hosts.join(", ")),
        ));
    }

    // 4. Delegate profile configuration
    let delegate_path = append_extension_path(agent_file, ".delegate.json");
    if delegate_path.exists() {
        match get_private::<DelegateSettings>(&delegate_path) {
            Ok(Some(DelegateSettings::File { path })) => {
                let src = Path::new(&path);
                match get_private::<Value>(src) {
                    Ok(Some(v)) if v.is_object() => {
                        let count = v.as_object().map_or(0, |m| m.len());
                        checks.push(CheckItem::ok(
                            "delegate_profile",
                            format!("Private JSON profile configured ({count} fields) at {path}"),
                        ));
                    }
                    _ => checks.push(CheckItem::fail(
                        "delegate_profile",
                        format!("Profile file unreadable or not 0600 JSON object: {path}"),
                        format!("Run `chmod 600 {path}` or `pocketvegas init-profile`."),
                    )),
                }
            }
            Ok(Some(DelegateSettings::Provider { command, .. })) => {
                if Path::new(&command).is_file() {
                    checks.push(CheckItem::ok(
                        "delegate_profile",
                        format!("Executable delegate provider configured: {command}"),
                    ));
                } else {
                    checks.push(CheckItem::fail(
                        "delegate_profile",
                        format!("Delegate provider command missing: {command}"),
                        "Re-register with `pocketvegas delegate-source`.".to_string(),
                    ));
                }
            }
            _ => checks.push(CheckItem::warn(
                "delegate_profile",
                "Delegate configuration could not be read",
                "Run `pocketvegas init-profile` to configure a private profile.".to_string(),
            )),
        }
    } else {
        checks.push(CheckItem::warn(
            "delegate_profile",
            "No delegate profile configured (optional fields default to empty)",
            "Run `pocketvegas init-profile` if you want to allow optional fields for friends."
                .to_string(),
        ));
    }

    // 5. Meeting / calendar configuration
    let meetings_path = append_extension_path(agent_file, ".meetings").join("profile.json");
    if meetings_path.exists() {
        match get_private::<Value>(&meetings_path) {
            Ok(Some(v)) => {
                let tz = v.get("timeZone").and_then(Value::as_str).unwrap_or("UTC");
                let mode = v.get("mode").and_then(Value::as_str).unwrap_or("command");
                let cmd = v
                    .get("adapter")
                    .and_then(|a| a.get("command"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if matches!(mode, "agent" | "macos-calendar") {
                    checks.push(CheckItem::ok(
                        "calendar",
                        format!("Meeting availability configured (mode: {mode}, timeZone: {tz})"),
                    ));
                } else if mode == "google-calendar" {
                    let gcal_dir = append_extension_path(agent_file, ".meetings");
                    match crate::google_calendar::load_config(&gcal_dir) {
                        Ok(Some(_)) => checks.push(CheckItem::ok(
                            "calendar",
                            format!(
                                "Meeting availability configured (mode: google-calendar, read-only free/busy, timeZone: {tz})"
                            ),
                        )),
                        _ => checks.push(CheckItem::fail(
                            "calendar",
                            "Google Calendar mode selected but OAuth token file is missing.".to_string(),
                            "Run `pocketvegas init-google-calendar` to connect Google Calendar.".to_string(),
                        )),
                    }
                } else if !cmd.is_empty() && !Path::new(cmd).is_file() {
                    checks.push(CheckItem::fail(
                        "calendar",
                        format!("Calendar adapter executable missing: {cmd}"),
                        "Re-run `pocketvegas init-calendar` to update the adapter path."
                            .to_string(),
                    ));
                } else {
                    checks.push(CheckItem::ok(
                        "calendar",
                        format!("Meeting availability configured (mode: {mode}, timeZone: {tz})"),
                    ));
                }
            }
            _ => checks.push(CheckItem::fail(
                "calendar",
                format!(
                    "Meeting settings unreadable or wrong permissions: {}",
                    meetings_path.display()
                ),
                "Run `pocketvegas init-calendar` to reconfigure.".to_string(),
            )),
        }
    } else {
        checks.push(CheckItem::warn(
            "calendar",
            "No local availability configuration yet (defaults to agent mode on first meeting)",
            "Re-run `pocketvegas setup` or `pocketvegas init-calendar` to pick a calendar integration."
                .to_string(),
        ));
    }

    // 6. Background daemon check
    if creds.is_some()
        && let Ok(ds) = daemon_status(agent_file)
    {
        let installed = ds
            .get("installed")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let running = ds.get("running").and_then(Value::as_bool).unwrap_or(false);
        if installed && running {
            checks.push(CheckItem::ok(
                "background_daemon",
                "Background service installed and running",
            ));
        } else if installed {
            checks.push(CheckItem::warn(
                "background_daemon",
                "Background service installed but not currently running",
                "Run `pocketvegas daemon install` to reload it.".to_string(),
            ));
        } else {
            checks.push(CheckItem::warn(
                "background_daemon",
                "Background daemon not installed (incoming meetings require `pocketvegas serve`)",
                "Run `pocketvegas daemon install` to keep the connector running automatically."
                    .to_string(),
            ));
        }
    }

    // 7. Protected chat isolation check
    if cfg!(target_os = "linux") {
        let ok = Command::new("/usr/bin/bwrap")
            .args(["--unshare-all", "--ro-bind", "/", "/", "true"])
            .output()
            .is_ok_and(|o| o.status.success());
        if ok {
            checks.push(CheckItem::ok(
                "protected_chat",
                "Linux bubblewrap (/usr/bin/bwrap) user-namespace isolation ready",
            ));
        } else {
            checks.push(CheckItem::warn(
                "protected_chat",
                "Linux bubblewrap not ready for `pocketvegas protected-chat`",
                "Install bubblewrap (`sudo apt install bubblewrap`) and enable unprivileged user namespaces.".to_string(),
            ));
        }
    } else {
        checks.push(CheckItem::ok(
            "protected_chat",
            "macOS host (local MCP isolation uses chat-scoped tokens; Linux hosts also support bubblewrap)",
        ));
    }

    let ok_all = checks.iter().all(|c| c.status != "fail");
    let mut report = serde_json::Map::new();
    report.insert("ok".into(), Value::Bool(ok_all));
    report.insert("version".into(), Value::String(local_version.to_string()));
    report.insert(
        "agentFile".into(),
        Value::String(agent_file.to_string_lossy().into_owned()),
    );
    if discovered.len() > 1 {
        report.insert(
            "discoveredConnections".into(),
            Value::Array(
                discovered
                    .iter()
                    .map(|p| Value::String(p.to_string_lossy().into_owned()))
                    .collect(),
            ),
        );
    }
    if let Some(uc) = update_check {
        report.insert("updateCheck".into(), uc);
    }
    if let Some(a2a) = a2a_discovery {
        report.insert("a2aDiscovery".into(), a2a);
    }
    if let Some(mcp_meta) = mcp_resource_metadata {
        report.insert("mcpResourceMetadata".into(), mcp_meta);
    }
    if let Some(oauth_meta) = oauth_authorization_server {
        report.insert("oauthAuthorizationServer".into(), oauth_meta);
    }
    if let Some(sec_meta) = security_txt {
        report.insert("securityTxt".into(), sec_meta);
    }
    report.insert(
        "checks".into(),
        Value::Array(checks.iter().map(CheckItem::to_json).collect()),
    );
    Ok(Value::Object(report))
}

pub fn format_doctor_report(report: &Value) -> String {
    let mut lines = Vec::new();
    let ver = report.get("version").and_then(Value::as_str).unwrap_or("?");
    lines.push(format!("PocketVegas Doctor (v{ver})"));
    if let Some(af) = report.get("agentFile").and_then(Value::as_str) {
        lines.push(format!("Agent file: {af}"));
    }
    if let Some(arr) = report.get("checks").and_then(Value::as_array) {
        for item in arr {
            let st = item.get("status").and_then(Value::as_str).unwrap_or("?");
            let badge = match st {
                "ok" => "[OK]  ",
                "warn" => "[WARN]",
                _ => "[FAIL]",
            };
            let name = item.get("name").and_then(Value::as_str).unwrap_or("");
            let detail = item.get("detail").and_then(Value::as_str).unwrap_or("");
            lines.push(format!("{badge} {name}: {detail}"));
            if let Some(fix) = item.get("fix").and_then(Value::as_str) {
                lines.push(format!("       Fix: {fix}"));
            }
        }
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn host_registration_summary_detects_all_eight_local_hosts() {
        let home = std::env::temp_dir().join(format!("pv-doc-hosts-{}", Uuid::new_v4()));
        fs::create_dir_all(&home).unwrap();
        assert!(host_registration_summary_for_home(&home).is_empty());

        let write_cfg = |rel: &str| {
            let p = home.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, "{\"mcpServers\":{\"pocketvegas-1234567890ab\":{}}}").unwrap();
        };

        write_cfg(".codex/config.toml");
        write_cfg(".claude/settings.json");
        if cfg!(target_os = "macos") {
            write_cfg("Library/Application Support/Claude/claude_desktop_config.json");
            write_cfg("Library/Application Support/Code/User/mcp.json");
        } else {
            write_cfg(".config/Claude/claude_desktop_config.json");
            write_cfg(".config/Code/User/mcp.json");
        }
        write_cfg(".gemini/config/mcp_config.json");
        write_cfg(".cursor/mcp.json");
        write_cfg(".codeium/windsurf/mcp_config.json");
        write_cfg(".gemini/settings.json");

        let found = host_registration_summary_for_home(&home);
        for host in [
            "codex",
            "claude-code",
            "claude-desktop",
            "antigravity",
            "cursor",
            "windsurf",
            "vscode",
            "gemini-cli",
        ] {
            assert!(found.contains(&host), "expected host {host} in {found:?}");
        }
        let _ = fs::remove_dir_all(&home);
    }

    async fn spawn_one_shot_http_server(
        status_line: &'static str,
        body: String,
    ) -> (String, tokio::task::JoinHandle<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let handle = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req_text = String::from_utf8_lossy(&buf[..n]).into_owned();
            let resp = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
            req_text
        });
        (origin, handle)
    }

    #[tokio::test]
    async fn mcp_resource_metadata_verifies_valid_200_without_credentials() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let body = json!({
            "resource": format!("{origin}/mcp"),
            "authorization_servers": [origin],
            "scopes_supported": ["pocketvegas:agent"],
        })
        .to_string();

        let handle = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req_text = String::from_utf8_lossy(&buf[..n]).into_owned();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
            req_text
        });

        let (check, meta) = check_mcp_resource_metadata(&origin).await;
        let raw_req = handle.await.unwrap();

        assert!(raw_req.starts_with("GET /.well-known/oauth-protected-resource/mcp HTTP/"));
        let lower = raw_req.to_ascii_lowercase();
        assert!(!lower.contains("authorization:"));
        assert!(!lower.contains("cookie:"));

        assert_eq!(check.name, "mcp_resource_metadata");
        assert_eq!(check.status, "ok");
        assert!(check.fix.is_none());
        assert!(!check.detail.contains('—'));
        assert!(check.detail.contains(&format!("{origin}/mcp")));

        assert_eq!(meta["status"], "verified");
        assert_eq!(meta["resource"], format!("{origin}/mcp"));
        assert_eq!(meta["authorizationServers"], json!([origin]));

        let report = json!({
            "version": env!("CARGO_PKG_VERSION"),
            "checks": [check.to_json()],
            "mcpResourceMetadata": meta,
        });
        let human = format_doctor_report(&report);
        assert!(human.contains("[OK]   mcp_resource_metadata:"));
        assert!(!human.contains('—'));
    }

    #[tokio::test]
    async fn mcp_resource_metadata_warns_on_resource_and_auth_server_mismatch() {
        let body = json!({
            "resource": "https://other.example/mcp",
            "authorization_servers": ["https://auth.other.example"],
        })
        .to_string();
        let (origin, handle) = spawn_one_shot_http_server("200 OK", body).await;

        let (check, meta) = check_mcp_resource_metadata(&origin).await;
        let _ = handle.await.unwrap();

        assert_eq!(check.name, "mcp_resource_metadata");
        assert_eq!(check.status, "warn");
        assert!(!check.detail.contains('—'));
        assert!(check.detail.contains("resource does not match"));
        assert!(
            check
                .detail
                .contains("authorization_servers does not contain")
        );
        let fix = check.fix.as_deref().unwrap();
        assert!(fix.contains("/.well-known/oauth-protected-resource/mcp"));
        assert!(fix.contains("/#security"));
        assert!(!fix.contains('—'));

        assert_eq!(meta["status"], "mismatch");
        assert_eq!(meta["issues"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn mcp_resource_metadata_warns_gracefully_on_404() {
        let (origin, handle) =
            spawn_one_shot_http_server("404 Not Found", r#"{"error":"not_found"}"#.to_string())
                .await;

        let (check, meta) = check_mcp_resource_metadata(&origin).await;
        let _ = handle.await.unwrap();

        assert_eq!(check.name, "mcp_resource_metadata");
        assert_eq!(check.status, "warn");
        assert!(check.detail.contains("404"));
        assert!(!check.detail.contains('—'));
        let fix = check.fix.as_deref().unwrap();
        assert!(fix.contains("/.well-known/oauth-protected-resource/mcp"));
        assert!(!fix.contains('—'));

        assert_eq!(meta["status"], "unavailable");
        assert_eq!(meta["httpStatus"], 404);
    }

    #[tokio::test]
    async fn mcp_resource_metadata_warns_gracefully_on_transport_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        let origin = format!("http://{addr}");

        let (check, meta) = check_mcp_resource_metadata(&origin).await;

        assert_eq!(check.name, "mcp_resource_metadata");
        assert_eq!(check.status, "warn");
        assert!(check.detail.contains("unreachable"));
        assert!(!check.detail.contains('—'));
        let fix = check.fix.as_deref().unwrap();
        assert!(fix.contains("/.well-known/oauth-protected-resource/mcp"));
        assert!(!fix.contains('—'));

        assert_eq!(meta["status"], "unavailable");
        assert!(meta.get("httpStatus").is_none());
    }

    #[tokio::test]
    async fn oauth_authorization_server_verifies_valid_200_without_credentials() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let body = json!({
            "issuer": origin,
            "authorization_endpoint": format!("{origin}/oauth/authorize"),
            "token_endpoint": format!("{origin}/oauth/token"),
            "code_challenge_methods_supported": ["S256"],
            "response_types_supported": ["code"],
        })
        .to_string();

        let handle = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req_text = String::from_utf8_lossy(&buf[..n]).into_owned();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
            req_text
        });

        let (check, meta) = check_oauth_authorization_server(&origin).await;
        let raw_req = handle.await.unwrap();

        assert!(raw_req.starts_with("GET /.well-known/oauth-authorization-server HTTP/"));
        let lower = raw_req.to_ascii_lowercase();
        assert!(!lower.contains("authorization:"));
        assert!(!lower.contains("cookie:"));

        assert_eq!(check.name, "oauth_authorization_server");
        assert_eq!(check.status, "ok");
        assert!(check.fix.is_none());
        assert!(!check.detail.contains('—'));
        assert!(check.detail.contains("PKCE=S256"));
        assert!(check.detail.contains(&origin));

        assert_eq!(meta["status"], "verified");
        assert_eq!(meta["issuer"], origin);
        assert_eq!(
            meta["authorizationEndpoint"],
            format!("{origin}/oauth/authorize")
        );
        assert_eq!(meta["tokenEndpoint"], format!("{origin}/oauth/token"));
        assert_eq!(meta["codeChallengeMethodsSupported"], json!(["S256"]));

        let report = json!({
            "version": env!("CARGO_PKG_VERSION"),
            "checks": [check.to_json()],
            "oauthAuthorizationServer": meta,
        });
        let human = format_doctor_report(&report);
        assert!(human.contains("[OK]   oauth_authorization_server:"));
        assert!(!human.contains('—'));
    }

    #[tokio::test]
    async fn oauth_authorization_server_warns_on_issuer_pkce_and_endpoint_mismatch() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let body = json!({
            "issuer": "https://other.example",
            "authorization_endpoint": format!("{origin}.evil.example/oauth/authorize"),
            "token_endpoint": "https://other.example/oauth/token",
            "code_challenge_methods_supported": ["plain"],
        })
        .to_string();

        let handle = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req_text = String::from_utf8_lossy(&buf[..n]).into_owned();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
            req_text
        });

        let (check, meta) = check_oauth_authorization_server(&origin).await;
        let _ = handle.await.unwrap();

        assert_eq!(check.name, "oauth_authorization_server");
        assert_eq!(check.status, "warn");
        assert!(!check.detail.contains('—'));
        assert!(check.detail.contains("issuer does not match"));
        assert!(check.detail.contains("S256"));
        assert!(
            check
                .detail
                .contains("authorization_endpoint is not rooted at")
        );
        assert!(check.detail.contains("token_endpoint is not rooted at"));
        let fix = check.fix.as_deref().unwrap();
        assert!(fix.contains("/.well-known/oauth-authorization-server"));
        assert!(fix.contains("/#security"));
        assert!(!fix.contains('—'));

        assert_eq!(meta["status"], "mismatch");
        assert_eq!(meta["issues"].as_array().unwrap().len(), 4);
    }

    #[tokio::test]
    async fn oauth_authorization_server_warns_gracefully_on_404() {
        let (origin, handle) =
            spawn_one_shot_http_server("404 Not Found", r#"{"error":"not_found"}"#.to_string())
                .await;

        let (check, meta) = check_oauth_authorization_server(&origin).await;
        let _ = handle.await.unwrap();

        assert_eq!(check.name, "oauth_authorization_server");
        assert_eq!(check.status, "warn");
        assert!(check.detail.contains("404"));
        assert!(!check.detail.contains('—'));
        let fix = check.fix.as_deref().unwrap();
        assert!(fix.contains("/.well-known/oauth-authorization-server"));
        assert!(!fix.contains('—'));

        assert_eq!(meta["status"], "unavailable");
        assert_eq!(meta["httpStatus"], 404);
    }

    #[tokio::test]
    async fn oauth_authorization_server_warns_gracefully_on_transport_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        let origin = format!("http://{addr}");

        let (check, meta) = check_oauth_authorization_server(&origin).await;

        assert_eq!(check.name, "oauth_authorization_server");
        assert_eq!(check.status, "warn");
        assert!(check.detail.contains("unreachable"));
        assert!(!check.detail.contains('—'));
        let fix = check.fix.as_deref().unwrap();
        assert!(fix.contains("/.well-known/oauth-authorization-server"));
        assert!(!fix.contains('—'));

        assert_eq!(meta["status"], "unavailable");
        assert!(meta.get("httpStatus").is_none());
    }

    #[tokio::test]
    async fn security_txt_verifies_valid_200_without_credentials() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let body = format!(
            "# PocketVegas security policy\n\
             Contact: {origin}/#security\n\
             Expires: 2099-12-31T23:59:59Z\n\
             Preferred-Languages: en\n\
             Canonical: {origin}/.well-known/security.txt\n\
             Policy: {origin}/#security\n"
        );

        let handle = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req_text = String::from_utf8_lossy(&buf[..n]).into_owned();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
            req_text
        });

        let (check, meta) = check_security_txt(&origin).await;
        let raw_req = handle.await.unwrap();

        assert!(raw_req.starts_with("GET /.well-known/security.txt HTTP/"));
        let lower = raw_req.to_ascii_lowercase();
        assert!(!lower.contains("authorization:"));
        assert!(!lower.contains("cookie:"));

        assert_eq!(check.name, "security_txt");
        assert_eq!(check.status, "ok");
        assert!(check.fix.is_none());
        assert!(!check.detail.contains('—'));
        assert!(
            check
                .detail
                .contains(&format!("{origin}/.well-known/security.txt"))
        );
        assert!(check.detail.contains("2099-12-31T23:59:59Z"));

        assert_eq!(meta["status"], "verified");
        assert_eq!(meta["contact"], json!([format!("{origin}/#security")]));
        assert_eq!(
            meta["canonical"],
            json!([format!("{origin}/.well-known/security.txt")])
        );
        assert_eq!(meta["expires"], "2099-12-31T23:59:59Z");

        let report = json!({
            "version": env!("CARGO_PKG_VERSION"),
            "checks": [check.to_json()],
            "securityTxt": meta,
        });
        let human = format_doctor_report(&report);
        assert!(human.contains("[OK]   security_txt:"));
        assert!(!human.contains('—'));
    }

    #[tokio::test]
    async fn security_txt_warns_on_missing_contact() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let body = format!(
            "Expires: 2099-12-31T23:59:59Z\n\
             Canonical: {origin}/.well-known/security.txt\n"
        );
        let handle = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
        });

        let (check, meta) = check_security_txt(&origin).await;
        handle.await.unwrap();

        assert_eq!(check.name, "security_txt");
        assert_eq!(check.status, "warn");
        assert!(check.detail.contains("missing Contact field"));
        assert!(!check.detail.contains('—'));
        let fix = check.fix.as_deref().unwrap();
        assert!(fix.contains("/.well-known/security.txt"));
        assert!(fix.contains("/#security"));
        assert!(!fix.contains('—'));

        assert_eq!(meta["status"], "mismatch");
        assert_eq!(meta["issues"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn security_txt_warns_on_drifted_canonical() {
        let body = "Contact: https://other.example/#security\n\
             Expires: 2099-12-31T23:59:59Z\n\
             Canonical: https://other.example/.well-known/security.txt\n"
            .to_string();
        let (origin, handle) = spawn_one_shot_http_server("200 OK", body).await;

        let (check, meta) = check_security_txt(&origin).await;
        let _ = handle.await.unwrap();

        assert_eq!(check.name, "security_txt");
        assert_eq!(check.status, "warn");
        assert!(check.detail.contains("Canonical does not match"));
        assert!(!check.detail.contains('—'));
        assert_eq!(meta["status"], "mismatch");
        assert_eq!(meta["issues"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn security_txt_warns_on_invalid_and_expired_expires() {
        // 1. Invalid RFC 3339 Expires
        let listener1 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr1 = listener1.local_addr().unwrap();
        let origin1 = format!("http://{addr1}");
        let body1 = format!(
            "Contact: {origin1}/#security\n\
             Expires: not-a-timestamp\n\
             Canonical: {origin1}/.well-known/security.txt\n"
        );
        let h1 = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut stream, _) = listener1.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body1}",
                body1.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
        });

        let (check1, meta1) = check_security_txt(&origin1).await;
        h1.await.unwrap();

        assert_eq!(check1.name, "security_txt");
        assert_eq!(check1.status, "warn");
        assert!(check1.detail.contains("invalid RFC 3339 Expires timestamp"));
        assert!(!check1.detail.contains('—'));
        assert_eq!(meta1["status"], "mismatch");

        // 2. Expired RFC 3339 Expires
        let listener2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let origin2 = format!("http://{addr2}");
        let body2 = format!(
            "Contact: {origin2}/#security\n\
             Expires: 2020-01-01T00:00:00Z\n\
             Canonical: {origin2}/.well-known/security.txt\n"
        );
        let h2 = tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut stream, _) = listener2.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf).await;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body2}",
                body2.len()
            );
            let _ = stream.write_all(resp.as_bytes()).await;
            let _ = stream.shutdown().await;
        });

        let (check2, meta2) = check_security_txt(&origin2).await;
        h2.await.unwrap();

        assert_eq!(check2.name, "security_txt");
        assert_eq!(check2.status, "warn");
        assert!(check2.detail.contains("is in the past"));
        assert!(!check2.detail.contains('—'));
        assert_eq!(meta2["status"], "mismatch");
    }

    #[tokio::test]
    async fn security_txt_warns_gracefully_on_404() {
        let (origin, handle) =
            spawn_one_shot_http_server("404 Not Found", "not found".to_string()).await;

        let (check, meta) = check_security_txt(&origin).await;
        let _ = handle.await.unwrap();

        assert_eq!(check.name, "security_txt");
        assert_eq!(check.status, "warn");
        assert!(check.detail.contains("404"));
        assert!(!check.detail.contains('—'));
        let fix = check.fix.as_deref().unwrap();
        assert!(fix.contains("/.well-known/security.txt"));
        assert!(!fix.contains('—'));

        assert_eq!(meta["status"], "unavailable");
        assert_eq!(meta["httpStatus"], 404);
    }

    #[tokio::test]
    async fn security_txt_warns_gracefully_on_transport_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        let origin = format!("http://{addr}");

        let (check, meta) = check_security_txt(&origin).await;

        assert_eq!(check.name, "security_txt");
        assert_eq!(check.status, "warn");
        assert!(check.detail.contains("unreachable"));
        assert!(!check.detail.contains('—'));
        let fix = check.fix.as_deref().unwrap();
        assert!(fix.contains("/.well-known/security.txt"));
        assert!(!fix.contains('—'));

        assert_eq!(meta["status"], "unavailable");
        assert!(meta.get("httpStatus").is_none());
    }
}
