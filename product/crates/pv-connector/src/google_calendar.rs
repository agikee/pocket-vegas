use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use chrono::{DateTime, Utc};
use pv_core::crypto::{MeetingSlot, random_token, sha256_b64url};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use url::Url;

use crate::error::{ConnError, Result};
use crate::private_record::{get_private, save_private};

pub const GOOGLE_FREEBUSY_SCOPE: &str = "https://www.googleapis.com/auth/calendar.freebusy";
pub const GOOGLE_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub const GOOGLE_FREEBUSY_URL: &str = "https://www.googleapis.com/calendar/v3/freeBusy";
const STORE_FILENAME: &str = "google-calendar.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GoogleCalendarConfig {
    pub client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
    pub refresh_token: String,
    #[serde(default = "default_calendar_id")]
    pub calendar_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub access_expires_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub freebusy_url: Option<String>,
}

fn default_calendar_id() -> String {
    "primary".to_string()
}

fn validate_endpoint(raw: &str, default_https: &str) -> Result<String> {
    let url =
        Url::parse(raw).map_err(|_| ConnError::new("Invalid Google Calendar endpoint URL."))?;
    let host = url.host_str().unwrap_or("");
    let ok = url.scheme() == "https"
        || (url.scheme() == "http" && matches!(host, "127.0.0.1" | "localhost" | "[::1]"));
    if !ok {
        return Err(ConnError::new(format!(
            "Endpoint must use HTTPS (default {default_https}) or loopback HTTP."
        )));
    }
    Ok(url.to_string())
}

fn http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| ConnError::new(format!("HTTP client error: {e}")))
}

pub fn save_config(
    meetings_dir: &Path,
    cfg: &GoogleCalendarConfig,
) -> Result<GoogleCalendarConfig> {
    if cfg.client_id.trim().is_empty() || cfg.refresh_token.trim().is_empty() {
        return Err(ConnError::new(
            "Google Calendar client_id and refresh_token are required.",
        ));
    }
    if let Some(ref u) = cfg.token_url {
        validate_endpoint(u, GOOGLE_TOKEN_URL)?;
    }
    if let Some(ref u) = cfg.freebusy_url {
        validate_endpoint(u, GOOGLE_FREEBUSY_URL)?;
    }
    save_private(meetings_dir, STORE_FILENAME, cfg, true)
}

pub fn load_config(meetings_dir: &Path) -> Result<Option<GoogleCalendarConfig>> {
    get_private(&meetings_dir.join(STORE_FILENAME))
}

pub async fn exchange_code(
    token_url: &str,
    client_id: &str,
    client_secret: Option<&str>,
    code: &str,
    redirect_uri: &str,
    code_verifier: &str,
) -> Result<(String, String, i64)> {
    let validated = validate_endpoint(token_url, GOOGLE_TOKEN_URL)?;
    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "authorization_code"),
        ("client_id", client_id),
        ("code", code),
        ("redirect_uri", redirect_uri),
        ("code_verifier", code_verifier),
    ];
    if let Some(secret) = client_secret.filter(|s| !s.trim().is_empty()) {
        form.push(("client_secret", secret));
    }
    let resp = http_client()?
        .post(&validated)
        .form(&form)
        .send()
        .await
        .map_err(|_| ConnError::new("Could not reach Google OAuth token endpoint."))?;
    if !resp.status().is_success() {
        return Err(ConnError::new(format!(
            "Google OAuth token exchange failed (HTTP {}).",
            resp.status().as_u16()
        )));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|_| ConnError::new("Invalid Google OAuth token response."))?;
    let access = body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ConnError::new("Google OAuth response omitted access_token."))?
        .to_string();
    let refresh = body
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ConnError::new(
                "Google OAuth response omitted refresh_token. Retry with consent enabled.",
            )
        })?
        .to_string();
    let expires_in = body
        .get("expires_in")
        .and_then(Value::as_i64)
        .unwrap_or(3600)
        .clamp(60, 86400);
    let expires_at = Utc::now().timestamp() + expires_in;
    Ok((access, refresh, expires_at))
}

async fn refresh_access_token(
    meetings_dir: &Path,
    cfg: &mut GoogleCalendarConfig,
) -> Result<String> {
    let token_url = cfg.token_url.as_deref().unwrap_or(GOOGLE_TOKEN_URL);
    let validated = validate_endpoint(token_url, GOOGLE_TOKEN_URL)?;
    let mut form: Vec<(&str, &str)> = vec![
        ("grant_type", "refresh_token"),
        ("client_id", &cfg.client_id),
        ("refresh_token", &cfg.refresh_token),
    ];
    if let Some(ref secret) = cfg.client_secret
        && !secret.trim().is_empty()
    {
        form.push(("client_secret", secret.as_str()));
    }
    let resp = http_client()?
        .post(&validated)
        .form(&form)
        .send()
        .await
        .map_err(|_| {
            ConnError::new("The owner’s private Google Calendar provider is unavailable.")
        })?;
    if !resp.status().is_success() {
        return Err(ConnError::new(
            "Google Calendar authorization expired. Re-run `pocketvegas init-google-calendar`.",
        ));
    }
    let body: Value = resp
        .json()
        .await
        .map_err(|_| ConnError::new("The private provider returned an invalid result."))?;
    let access = body
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ConnError::new("The private provider returned an invalid result."))?
        .to_string();
    let expires_in = body
        .get("expires_in")
        .and_then(Value::as_i64)
        .unwrap_or(3600)
        .clamp(60, 86400);
    cfg.access_token = Some(access.clone());
    cfg.access_expires_at = Some(Utc::now().timestamp() + expires_in);
    if let Some(new_refresh) = body
        .get("refresh_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        cfg.refresh_token = new_refresh.to_string();
    }
    let _ = save_private(meetings_dir, STORE_FILENAME, cfg, true);
    Ok(access)
}

/// Strictly queries Google Calendar's read-only `/calendar/v3/freeBusy` endpoint.
/// Never requests or stores event titles, descriptions, or attendee lists.
pub async fn check_slot_free(meetings_dir: &Path, slot: &MeetingSlot) -> Result<bool> {
    let mut cfg = load_config(meetings_dir)?.ok_or_else(|| {
        ConnError::new("Google Calendar is not configured. Run `pocketvegas init-google-calendar`.")
    })?;
    let now = Utc::now().timestamp();
    let mut token = match (&cfg.access_token, cfg.access_expires_at) {
        (Some(tok), Some(exp)) if !tok.is_empty() && exp > now + 30 => tok.clone(),
        _ => refresh_access_token(meetings_dir, &mut cfg).await?,
    };

    let endpoint = cfg.freebusy_url.as_deref().unwrap_or(GOOGLE_FREEBUSY_URL);
    let validated = validate_endpoint(endpoint, GOOGLE_FREEBUSY_URL)?;
    let cal_id = if cfg.calendar_id.trim().is_empty() {
        "primary".to_string()
    } else {
        cfg.calendar_id.trim().to_string()
    };
    let slot_start = DateTime::parse_from_rfc3339(&slot.start)
        .map_err(|_| ConnError::new("Invalid slot start time."))?
        .with_timezone(&Utc);
    let slot_end = slot_start + chrono::Duration::minutes(i64::from(slot.duration_minutes));
    let req_body = json!({
        "timeMin": slot_start.to_rfc3339(),
        "timeMax": slot_end.to_rfc3339(),
        "items": [{ "id": cal_id }]
    });

    let client = http_client()?;
    let mut resp = client
        .post(&validated)
        .bearer_auth(&token)
        .json(&req_body)
        .send()
        .await
        .map_err(|_| {
            ConnError::new("The owner’s private Google Calendar provider is unavailable.")
        })?;

    if resp.status().as_u16() == 401 {
        token = refresh_access_token(meetings_dir, &mut cfg).await?;
        resp = client
            .post(&validated)
            .bearer_auth(&token)
            .json(&req_body)
            .send()
            .await
            .map_err(|_| {
                ConnError::new("The owner’s private Google Calendar provider is unavailable.")
            })?;
    }

    if !resp.status().is_success() {
        return Err(ConnError::new(
            "Private availability could not be checked against Google Calendar.",
        ));
    }

    let body: Value = resp
        .json()
        .await
        .map_err(|_| ConnError::new("The private provider returned an invalid result."))?;
    parse_freebusy_response(&body, &cal_id, slot)
}

pub fn parse_freebusy_response(
    body: &Value,
    calendar_id: &str,
    slot: &MeetingSlot,
) -> Result<bool> {
    let slot_start = DateTime::parse_from_rfc3339(&slot.start)
        .map_err(|_| ConnError::new("Invalid slot start time."))?
        .with_timezone(&Utc);
    let slot_end = slot_start + chrono::Duration::minutes(i64::from(slot.duration_minutes));
    let cal = body
        .get("calendars")
        .and_then(|c| c.get(calendar_id))
        .ok_or_else(|| {
            ConnError::new("Google Calendar free/busy response omitted target calendar.")
        })?;
    if cal
        .get("errors")
        .and_then(Value::as_array)
        .is_some_and(|e| !e.is_empty())
    {
        return Err(ConnError::new(
            "Google Calendar reported an error for the configured calendar.",
        ));
    }
    let busy = cal
        .get("busy")
        .and_then(Value::as_array)
        .ok_or_else(|| ConnError::new("Google Calendar free/busy response omitted busy list."))?;
    for interval in busy {
        let Some(b_start_raw) = interval.get("start").and_then(Value::as_str) else {
            continue;
        };
        let Some(b_end_raw) = interval.get("end").and_then(Value::as_str) else {
            continue;
        };
        let Ok(b_start) = DateTime::parse_from_rfc3339(b_start_raw) else {
            continue;
        };
        let Ok(b_end) = DateTime::parse_from_rfc3339(b_end_raw) else {
            continue;
        };
        if b_start.with_timezone(&Utc) < slot_end && b_end.with_timezone(&Utc) > slot_start {
            return Ok(false);
        }
    }
    Ok(true)
}

pub fn build_authorize_url(
    auth_base: &str,
    client_id: &str,
    redirect_uri: &str,
    state: &str,
    code_challenge: &str,
) -> Result<String> {
    let mut url = Url::parse(auth_base)
        .map_err(|_| ConnError::new("Invalid Google OAuth authorization URL."))?;
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", GOOGLE_FREEBUSY_SCOPE)
        .append_pair("access_type", "offline")
        .append_pair("prompt", "consent")
        .append_pair("state", state)
        .append_pair("code_challenge", code_challenge)
        .append_pair("code_challenge_method", "S256");
    Ok(url.to_string())
}

/// Runs an RFC 8252 loopback OAuth 2.0 + PKCE S256 flow locally on 127.0.0.1.
pub async fn run_loopback_oauth(
    client_id: &str,
    client_secret: Option<&str>,
    calendar_id: &str,
    auth_url_override: Option<&str>,
    token_url_override: Option<&str>,
    freebusy_url_override: Option<&str>,
    open_browser: bool,
) -> Result<GoogleCalendarConfig> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| ConnError::new(format!("Failed to bind local OAuth callback: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| ConnError::new(format!("Local OAuth address error: {e}")))?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}/callback");
    let state = random_token();
    let verifier = format!("{}{}", random_token(), random_token());
    let challenge = sha256_b64url(&verifier);
    let auth_url = build_authorize_url(
        auth_url_override.unwrap_or(GOOGLE_AUTH_URL),
        client_id,
        &redirect_uri,
        &state,
        &challenge,
    )?;

    println!("\nOpen this URL to grant PocketVegas read-only free/busy access to Google Calendar:");
    println!("  {auth_url}\n");
    println!("Waiting on {redirect_uri} (timeout 3 minutes)...");

    if open_browser {
        #[cfg(target_os = "macos")]
        let _ = std::process::Command::new("open").arg(&auth_url).spawn();
        #[cfg(target_os = "linux")]
        let _ = std::process::Command::new("xdg-open")
            .arg(&auth_url)
            .spawn();
    }

    let (mut stream, _) = tokio::time::timeout(Duration::from_secs(180), listener.accept())
        .await
        .map_err(|_| ConnError::new("Timed out waiting for Google Calendar OAuth callback."))?
        .map_err(|e| ConnError::new(format!("OAuth callback accept error: {e}")))?;

    let mut buf = [0u8; 8192];
    let n = stream
        .read(&mut buf)
        .await
        .map_err(|e| ConnError::new(format!("OAuth callback read error: {e}")))?;
    let req_line = String::from_utf8_lossy(&buf[..n])
        .lines()
        .next()
        .unwrap_or("")
        .to_string();
    let path_and_q = req_line.split_whitespace().nth(1).unwrap_or("/");
    let parsed = Url::parse(&format!("http://127.0.0.1:{port}{path_and_q}"))
        .map_err(|_| ConnError::new("Invalid OAuth callback request."))?;
    let params: HashMap<String, String> = parsed.query_pairs().into_owned().collect();

    let (html_status, html_body, result) = if params.get("state").map(String::as_str)
        != Some(&state)
    {
        (
            "400 Bad Request",
            "<h1>Authorization failed</h1><p>State mismatch. Return to your terminal and retry.</p>",
            Err(ConnError::new("Google OAuth state mismatch.")),
        )
    } else if let Some(err) = params.get("error") {
        (
            "400 Bad Request",
            "<h1>Authorization cancelled</h1><p>No calendar access was saved. You may close this tab.</p>",
            Err(ConnError::new(format!("Google OAuth denied: {err}"))),
        )
    } else if let Some(code) = params.get("code").filter(|c| !c.is_empty()) {
        (
            "200 OK",
            "<h1>Google Calendar connected</h1><p>Read-only free/busy access saved locally. You may close this tab and return to your terminal.</p>",
            Ok(code.clone()),
        )
    } else {
        (
            "400 Bad Request",
            "<h1>Missing code</h1><p>Return to your terminal and retry.</p>",
            Err(ConnError::new(
                "Google OAuth callback omitted authorization code.",
            )),
        )
    };

    let resp = format!(
        "HTTP/1.1 {html_status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html_body}",
        html_body.len()
    );
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.shutdown().await;

    let code = result?;
    let token_ep = token_url_override.unwrap_or(GOOGLE_TOKEN_URL);
    let (access, refresh, expires_at) = exchange_code(
        token_ep,
        client_id,
        client_secret,
        &code,
        &redirect_uri,
        &verifier,
    )
    .await?;

    Ok(GoogleCalendarConfig {
        client_id: client_id.to_string(),
        client_secret: client_secret
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        refresh_token: refresh,
        calendar_id: if calendar_id.trim().is_empty() {
            "primary".to_string()
        } else {
            calendar_id.trim().to_string()
        },
        access_token: Some(access),
        access_expires_at: Some(expires_at),
        token_url: token_url_override.map(str::to_string),
        freebusy_url: freebusy_url_override.map(str::to_string),
    })
}
