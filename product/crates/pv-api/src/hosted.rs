use std::collections::HashMap;
use std::net::IpAddr;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STD;
use chrono::{DateTime, Utc};
use http::HeaderMap;
use pv_core::crypto::{digest_hex, random_token, sha256_b64url, sha256_bytes};
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{current_revision, fields, is_token43, parse_uuid};
use pv_core::types::Actor;
use pv_db::{map_db_err, transaction};
use serde_json::{Value, json};
use tokio_postgres::Client;
use url::Url;

use crate::auth::{agent_record_from_row, throttle_pool};
use crate::dots::{CHATGPT_CALLBACK, CHATGPT_CLIENT};
use crate::hosted_mcp::handle_hosted_mcp;
use crate::state::AppState;

const ACCESS_SECONDS: u64 = 3600;
pub(crate) const GRANT_SCOPE: &str = "pocketvegas";
const AUTHORIZE_INLINE_SCRIPT: &str = "(function(){var i=document.getElementById('pair-input'),b=document.getElementById('toggle-pair'),f=i&&i.form;if(i&&b){b.addEventListener('click',function(){var s=i.type==='password';i.type=s?'text':'password';b.textContent=s?'Hide code':'Show code';b.setAttribute('aria-pressed',String(s));});}if(i&&f){f.addEventListener('submit',function(){i.value=i.value.trim();});}})();";

fn is_allowed_mcp_origin(origin: &str, state_origin: &str) -> bool {
    origin == state_origin
        || matches!(
            origin,
            "https://chatgpt.com" | "https://claude.ai" | "https://console.anthropic.com"
        )
}

struct ResolvedOAuthClient {
    is_dots: bool,
    client_name: Option<String>,
    redirect_uri: Option<String>,
}

fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

fn is_valid_redirect_uri(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > 512 {
        return false;
    }
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    match url.scheme() {
        "https" => {
            if host.eq_ignore_ascii_case("localhost") || host.ends_with(".localhost") {
                return false;
            }
            if let Ok(ip) = host
                .trim_matches(|c| c == '[' || c == ']')
                .parse::<IpAddr>()
            {
                return !ip.is_loopback() && !ip.is_unspecified();
            }
            host.contains('.')
        }
        // RFC 8252 loopback redirect URIs for native desktop/IDE MCP clients
        "http" => {
            host.eq_ignore_ascii_case("localhost")
                || host == "127.0.0.1"
                || host == "[::1]"
                || host == "::1"
        }
        _ => false,
    }
}

fn redirect_csp_target(redirect_uri: &str) -> String {
    if let Ok(u) = Url::parse(redirect_uri) {
        let origin = u.origin().ascii_serialization();
        if origin != "null" {
            return origin;
        }
    }
    CHATGPT_CALLBACK.to_string()
}

pub async fn create_hosted_credential(
    db: &Client,
    actor: &Actor,
    id_str: &str,
    body: &Value,
    origin: &str,
) -> Result<Value> {
    actor.owner_only()?;
    let obj = fields(body, &["revision"], &[])?;
    let aid = parse_uuid(id_str)?;
    let agent = db
        .query_opt(
            "SELECT * FROM pv.agents WHERE id=$1 AND owner_id=$2 AND host IN ('muse','remote-mcp') AND revoked_at IS NULL FOR UPDATE",
            &[&aid, &actor.owner],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::not_found("not_found"))?;
    current_revision(agent.get("revision"), obj.get("revision"))?;
    let linked: Option<DateTime<Utc>> = agent.get("linked_at");
    let pairing_until: Option<DateTime<Utc>> = agent.get("pairing_until");
    ensure(
        linked.is_none() && pairing_until.is_some_and(|t| t > Utc::now()),
        409,
        "renew_pairing",
    )?;
    let host: String = agent.get("host");
    let key = random_token();
    let key_hash = digest_hex(&key);
    let resource = format!("{origin}/mcp");
    db.execute(
        "INSERT INTO pv.hosted_grants(agent,client_id,resource,access_hash,access_until) \
         VALUES($1,$2,$3,$4,clock_timestamp()+interval '90 days') \
         ON CONFLICT(agent) DO UPDATE SET client_id=excluded.client_id,resource=excluded.resource,\
         code_hash=NULL,challenge=NULL,code_until=NULL,\
         access_hash=excluded.access_hash,access_until=excluded.access_until,\
         refresh_hash=NULL,refresh_until=NULL",
        &[&aid, &host, &resource, &key_hash],
    )
    .await
    .map_err(map_db_err)?;
    let new_rev: i32 = db
        .query_one(
            "UPDATE pv.agents SET linked_at=clock_timestamp(),revision=revision+1,\
             pairing_until=NULL,pairing_hash=NULL WHERE id=$1 RETURNING revision",
            &[&aid],
        )
        .await
        .map_err(map_db_err)?
        .get("revision");
    let scopes: Vec<String> = agent.get("scopes");
    if host == "remote-mcp"
        && scopes.iter().any(|s| s == "requests")
        && scopes.iter().any(|s| s == "receipts")
    {
        db.execute(
            "UPDATE pv.owners SET incoming_agent=$2,incoming_rev=incoming_rev+1 \
             WHERE id=$1 AND incoming_agent IS NULL",
            &[&actor.owner, &aid],
        )
        .await
        .map_err(map_db_err)?;
    }
    Ok(json!({
        "token": key,
        "agent": {
            "id": aid,
            "name": agent.get::<_, String>("name"),
            "host": host,
            "revision": new_rev,
            "state": "linked",
            "verifiedAt": Value::Null,
        }
    }))
}

async fn resolve_oauth_client(
    state: &AppState,
    client_id: &str,
    redirect_uri: Option<&str>,
) -> Result<ResolvedOAuthClient> {
    if client_id == CHATGPT_CLIENT || client_id == "pocketvegas-dots" {
        state.dots_registry.validate(client_id).await?;
        if let Some(uri) = redirect_uri {
            ensure(uri == CHATGPT_CALLBACK, 400, "invalid_request")?;
        }
        return Ok(ResolvedOAuthClient {
            is_dots: true,
            client_name: Some("OpenAI Dots".to_string()),
            redirect_uri: Some(CHATGPT_CALLBACK.to_string()),
        });
    }

    ensure(
        client_id.starts_with("pv_client_") && client_id.len() <= 80,
        400,
        "invalid_client",
    )?;
    let db = state
        .pool
        .get()
        .await
        .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
    let row = db
        .query_opt(
            "SELECT client_name, redirect_uris FROM pv.oauth_clients WHERE client_id=$1",
            &[&client_id],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::bad_request("invalid_client"))?;
    let client_name: String = row.get("client_name");
    let uris: Vec<String> = row.get("redirect_uris");
    let matched_uri = if let Some(uri) = redirect_uri {
        ensure(uris.iter().any(|u| u == uri), 400, "invalid_request")?;
        Some(uri.to_string())
    } else {
        None
    };
    Ok(ResolvedOAuthClient {
        is_dots: false,
        client_name: Some(client_name),
        redirect_uri: matched_uri,
    })
}

fn validate_authorize_params(params: &HashMap<String, String>, origin: &str) -> Result<()> {
    let resource = format!("{origin}/mcp");
    ensure(
        params
            .get("redirect_uri")
            .is_some_and(|u| is_valid_redirect_uri(u))
            && params.get("response_type").map(String::as_str) == Some("code")
            && params.get("code_challenge_method").map(String::as_str) == Some("S256")
            && params
                .get("resource")
                .is_none_or(|r| r == resource.as_str()),
        400,
        "invalid_request",
    )?;
    ensure(
        params.get("scope").is_none_or(|s| s == GRANT_SCOPE),
        400,
        "invalid_scope",
    )?;
    ensure(
        params.get("code_challenge").is_some_and(|c| is_token43(c)),
        400,
        "invalid_challenge",
    )?;
    ensure(
        params
            .get("state")
            .is_some_and(|s| !s.is_empty() && s.len() <= 1024),
        400,
        "invalid_state",
    )?;
    Ok(())
}

fn authorization_html(
    params: &HashMap<String, String>,
    status: u16,
    client: &ResolvedOAuthClient,
) -> String {
    let allowed_hidden = [
        "client_id",
        "redirect_uri",
        "response_type",
        "code_challenge_method",
        "resource",
        "code_challenge",
        "state",
        "scope",
    ];
    let mut hidden = String::new();
    for key in allowed_hidden {
        if let Some(v) = params.get(key) {
            hidden.push_str(&format!(
                r#"<input type="hidden" name="{key}" value="{}">"#,
                escape_html(v)
            ));
        }
    }
    let error_block = if status == 200 {
        ""
    } else {
        r#"<p class="error-line" role="alert" id="pair-error">This code could not be used. In your PocketVegas tab, open Agents → Manage → Get a new pairing code. Enter the fresh code here.</p>"#
    };
    let describedby = if status == 200 {
        "pair-help"
    } else {
        "pair-help pair-error"
    };

    let (title, heading, intro, return_line) = if client.is_dots {
        (
            "Connect OpenAI Dots · PocketVegas".to_string(),
            "Connect OpenAI Dots".to_string(),
            "<strong>OpenAI Dots</strong> will be able to use the PocketVegas permissions you selected for this connection.".to_string(),
            "After authorizing, you’ll return to <strong>chatgpt.com</strong> to finish connecting your dot.".to_string(),
        )
    } else {
        let trimmed_name = client
            .client_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| escape_html(&s.chars().take(64).collect::<String>()));
        let (title, heading, intro) = match trimmed_name {
            Some(name) => (
                format!("Connect {name} · PocketVegas"),
                format!("Connect {name}"),
                format!(
                    "<strong>{name}</strong> will be able to use the PocketVegas permissions you selected for this connection."
                ),
            ),
            None => (
                "Connect your AI agent · PocketVegas".to_string(),
                "Connect your AI agent".to_string(),
                "This AI agent will be able to use the PocketVegas permissions you selected for this connection.".to_string(),
            ),
        };
        let redirect_host = client
            .redirect_uri
            .as_deref()
            .and_then(|u| Url::parse(u).ok())
            .and_then(|u| u.host_str().map(str::to_string));
        let return_line = match redirect_host {
            Some(host) => format!(
                "After authorizing, you’ll return to <strong>{}</strong> to finish connecting.",
                escape_html(&host)
            ),
            None => {
                "After authorizing, you’ll return to your AI app to finish connecting.".to_string()
            }
        };
        (title, heading, intro, return_line)
    };

    format!(
        r##"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="#0b1012"><title>{title}</title>
<link rel="stylesheet" href="/assets/overlap.css"></head><body class="host-authorization">
<header class="topbar"><div class="container"><span class="wordmark"><svg class="mark" viewBox="0 0 42 33" aria-hidden="true">
<g transform="rotate(-31 21 17)"><rect x="3" y="7" width="24" height="18" rx="9"/><rect x="15" y="7" width="24" height="18" rx="9"/></g></svg>PocketVegas</span></div></header>
<main><h1>{heading}</h1>
<p class="authorization-intro">{intro}</p>
<form class="paper-panel" method="post" action="/oauth/authorize">{hidden}
{error_block}
<label class="field">One-time pairing code<input id="pair-input" type="password" name="pair" autocomplete="off" autocapitalize="none" spellcheck="false"
  required aria-describedby="{describedby}"></label>
<div class="inline-actions"><button type="button" class="secondary" id="toggle-pair" aria-controls="pair-input" aria-pressed="false">Show code</button></div>
<p class="note" id="pair-help">Paste the one-time pairing code from Agents in your PocketVegas console. Codes expire after ten minutes.</p>
<div class="receipt-proof" role="region" aria-label="Privacy boundary">
<p class="boundary-label can-see"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 5v2"/></svg>A2A privacy boundary</p>
<ul class="boundary-list">
<li>Only the permissions you selected are granted, and you can revoke access anytime from Agents.</li>
<li>Your private questions, calendars, and local files stay on your device.</li>
<li>Room dialogue never leaves the kernel-isolated sandbox; completed decisions return only the five authorized receipt fields.</li>
</ul>
</div>
<button class="primary" type="submit">Authorize this connection</button>
<p class="note">{return_line}</p></form>
<div class="inline-actions"><a class="text-button" href="/#agents" target="_blank" rel="noopener noreferrer">Back to Agents</a><a class="text-button" href="/#security" target="_blank" rel="noopener noreferrer">Security &amp; A2A architecture</a></div></main><script>{AUTHORIZE_INLINE_SCRIPT}</script></body></html>"##
    )
}

fn content_type_is(headers: &HeaderMap, expected: &str) -> bool {
    headers
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .map(str::trim)
        .is_some_and(|ct| ct.eq_ignore_ascii_case(expected))
}

fn parse_form_bytes(headers: &HeaderMap, raw: &[u8]) -> Result<HashMap<String, String>> {
    ensure(
        content_type_is(headers, "application/x-www-form-urlencoded"),
        415,
        "form_required",
    )?;
    ensure(raw.len() <= 8192, 413, "body_too_large")?;
    Ok(url::form_urlencoded::parse(raw)
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect())
}

async fn hosted_actor(db: &Client, headers: &HeaderMap, origin: &str) -> Result<Actor> {
    let raw = headers
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let tok = raw
        .strip_prefix("Bearer ")
        .filter(|t| is_token43(t))
        .ok_or_else(|| Problem::unauthorized("unauthenticated"))?;
    let hash = digest_hex(tok);
    let resource = format!("{origin}/mcp");
    let row = db
        .query_opt(
            "SELECT a.* FROM pv.agents a JOIN pv.hosted_grants g ON g.agent=a.id \
             WHERE g.access_hash=$1 AND g.resource=$2 AND g.access_until>clock_timestamp() \
             AND a.linked_at IS NOT NULL AND a.revoked_at IS NULL FOR SHARE OF a,g",
            &[&hash, &resource],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::unauthorized("unauthenticated"))?;
    let agent = agent_record_from_row(&row);
    Ok(Actor {
        owner: agent.owner_id,
        session: None,
        agent: Some(agent),
        room: None,
    })
}

async fn handle_oauth_register(
    state: &AppState,
    headers: &HeaderMap,
    raw_body: &[u8],
    remote: &str,
) -> Result<HostedResponse> {
    ensure(
        content_type_is(headers, "application/json"),
        415,
        "json_required",
    )?;
    ensure(raw_body.len() <= 8192, 413, "body_too_large")?;

    let k = format!("oauth-reg:{remote}");
    throttle_pool(&state.pool, &[(&k, 30)]).await?;

    let body: Value = serde_json::from_slice(raw_body)
        .map_err(|_| Problem::bad_request("invalid_client_metadata"))?;
    let obj = body
        .as_object()
        .ok_or_else(|| Problem::bad_request("invalid_client_metadata"))?;

    if let Some(auth_method) = obj.get("token_endpoint_auth_method") {
        ensure(
            auth_method.as_str() == Some("none"),
            400,
            "invalid_client_metadata",
        )?;
    }
    if let Some(grants) = obj.get("grant_types") {
        let arr = grants
            .as_array()
            .ok_or_else(|| Problem::bad_request("invalid_client_metadata"))?;
        ensure(
            !arr.is_empty()
                && arr.iter().all(|v| {
                    matches!(
                        v.as_str(),
                        Some("authorization_code") | Some("refresh_token")
                    )
                }),
            400,
            "invalid_client_metadata",
        )?;
    }
    if let Some(resp_types) = obj.get("response_types") {
        let arr = resp_types
            .as_array()
            .ok_or_else(|| Problem::bad_request("invalid_client_metadata"))?;
        ensure(
            arr.len() == 1 && arr[0].as_str() == Some("code"),
            400,
            "invalid_client_metadata",
        )?;
    }

    let uris_arr = obj
        .get("redirect_uris")
        .and_then(Value::as_array)
        .ok_or_else(|| Problem::bad_request("invalid_redirect_uri"))?;
    ensure(
        (1..=8).contains(&uris_arr.len()),
        400,
        "invalid_redirect_uri",
    )?;
    let mut redirect_uris = Vec::with_capacity(uris_arr.len());
    for item in uris_arr {
        let u = item
            .as_str()
            .filter(|s| is_valid_redirect_uri(s))
            .ok_or_else(|| Problem::bad_request("invalid_redirect_uri"))?;
        if !redirect_uris.iter().any(|existing: &String| existing == u) {
            redirect_uris.push(u.to_string());
        }
    }

    let client_name = match obj.get("client_name") {
        None | Some(Value::Null) => "Remote MCP Agent".to_string(),
        Some(v) => {
            let s = v
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.chars().count() <= 120)
                .ok_or_else(|| Problem::bad_request("invalid_client_metadata"))?;
            s.to_string()
        }
    };

    let client_id = format!("pv_client_{}", random_token());
    let db = state
        .pool
        .get()
        .await
        .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
    db.execute(
        "INSERT INTO pv.oauth_clients(client_id, client_name, redirect_uris) VALUES($1,$2,$3)",
        &[&client_id, &client_name, &redirect_uris],
    )
    .await
    .map_err(map_db_err)?;

    Ok(HostedResponse::Json(
        201,
        Some(json!({
            "client_id": client_id,
            "client_name": client_name,
            "redirect_uris": redirect_uris,
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
            "scope": GRANT_SCOPE,
        })),
        vec![],
    ))
}

pub enum HostedResponse {
    NotHandled,
    Json(u16, Option<Value>, Vec<(http::header::HeaderName, String)>),
    PlainText(u16, String, Vec<(http::header::HeaderName, String)>),
    Html(u16, String, String),
    Redirect(String),
}

pub async fn handle_hosted_route(
    state: &AppState,
    method: &str,
    path: &str,
    query: &HashMap<String, String>,
    headers: &HeaderMap,
    raw_body: &[u8],
    remote: &str,
) -> Result<HostedResponse> {
    if path == "/.well-known/agent-card.json" || path == "/.well-known/agent.json" {
        ensure(matches!(method, "GET" | "HEAD"), 405, "method")?;
        return Ok(HostedResponse::Json(
            200,
            Some(crate::discovery::build_agent_card(&state.origin)),
            crate::discovery::agent_card_headers(),
        ));
    }

    if path == "/.well-known/security.txt" {
        ensure(matches!(method, "GET" | "HEAD"), 405, "method")?;
        return Ok(HostedResponse::PlainText(
            200,
            crate::discovery::build_security_txt(&state.origin),
            crate::discovery::security_txt_headers(),
        ));
    }

    let resource = format!("{}/mcp", state.origin);
    if path == "/.well-known/oauth-protected-resource/mcp"
        || path == "/.well-known/oauth-protected-resource"
    {
        ensure(matches!(method, "GET" | "HEAD"), 405, "method")?;
        return Ok(HostedResponse::Json(
            200,
            Some(json!({
                "resource": resource,
                "authorization_servers": [state.origin],
                "scopes_supported": [GRANT_SCOPE],
            })),
            crate::discovery::discovery_headers(),
        ));
    }

    if path == "/.well-known/oauth-authorization-server" {
        ensure(matches!(method, "GET" | "HEAD"), 405, "method")?;
        return Ok(HostedResponse::Json(
            200,
            Some(json!({
                "issuer": state.origin,
                "authorization_endpoint": format!("{}/oauth/authorize", state.origin),
                "token_endpoint": format!("{}/oauth/token", state.origin),
                "registration_endpoint": format!("{}/oauth/register", state.origin),
                "response_types_supported": ["code"],
                "grant_types_supported": ["authorization_code", "refresh_token"],
                "code_challenge_methods_supported": ["S256"],
                "token_endpoint_auth_methods_supported": ["none"],
                "authorization_response_iss_parameter_supported": true,
                "client_id_metadata_document_supported": false,
                "scopes_supported": [GRANT_SCOPE],
            })),
            crate::discovery::discovery_headers(),
        ));
    }

    if path == "/oauth/register" {
        ensure(method == "POST", 405, "method")?;
        return handle_oauth_register(state, headers, raw_body, remote).await;
    }

    if path == "/oauth/authorize" {
        ensure(matches!(method, "GET" | "POST"), 405, "method")?;
        let params = if method == "GET" {
            query.clone()
        } else {
            parse_form_bytes(headers, raw_body)?
        };
        validate_authorize_params(&params, &state.origin)?;
        let client_id = params.get("client_id").map(String::as_str).unwrap_or("");
        let redirect_uri = params.get("redirect_uri").map(String::as_str).unwrap_or("");
        let resolved = resolve_oauth_client(state, client_id, Some(redirect_uri)).await?;
        let validated_redirect = resolved
            .redirect_uri
            .as_deref()
            .unwrap_or(CHATGPT_CALLBACK)
            .to_string();
        let form_target = redirect_csp_target(&validated_redirect);
        let script_hash = BASE64_STD.encode(sha256_bytes(AUTHORIZE_INLINE_SCRIPT.as_bytes()));
        let csp = format!(
            "default-src 'none'; script-src 'sha256-{script_hash}'; style-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' {form_target}"
        );
        if method == "GET" {
            return Ok(HostedResponse::Html(
                200,
                authorization_html(&params, 200, &resolved),
                csp,
            ));
        }
        let origin_hdr = headers
            .get(http::header::ORIGIN)
            .and_then(|v| v.to_str().ok());
        let fetch_site = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok());
        let same_origin_ok = origin_hdr == Some(state.origin.as_str())
            || (matches!(origin_hdr, None | Some("null")) && fetch_site == Some("same-origin"));
        ensure(same_origin_ok, 403, "origin_required")?;

        let auth_throttle_key = format!("oauth-auth:{remote}");
        throttle_pool(&state.pool, &[(&auth_throttle_key, 30)]).await?;

        let accepts_html = headers
            .get(http::header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|a| a.contains("text/html"));
        let pair = params.get("pair").map(|s| s.trim()).unwrap_or("");
        if !is_token43(pair) {
            if accepts_html {
                return Ok(HostedResponse::Html(
                    400,
                    authorization_html(&params, 400, &resolved),
                    csp,
                ));
            }
            return Err(Problem::bad_request("invalid_pairing"));
        }

        let code = random_token();
        let code_hash = digest_hex(&code);
        let pair_hash = digest_hex(pair);
        let challenge = params.get("code_challenge").cloned().unwrap_or_default();
        let cid_owned = client_id.to_string();
        let res_owned = resource.clone();
        let redir_owned = validated_redirect.clone();
        let required_host = if resolved.is_dots {
            "dots"
        } else {
            "remote-mcp"
        };
        let accepted = transaction(&state.pool, async |db| {
            let a = db
                .query_opt(
                    "UPDATE pv.agents SET pairing_hash=NULL,pairing_until=NULL,revision=revision+1 \
                     WHERE host=$2 AND revoked_at IS NULL AND pairing_hash=$1 \
                     AND pairing_until>clock_timestamp() RETURNING id",
                    &[&pair_hash, &required_host],
                )
                .await
                .map_err(map_db_err)?;
            let Some(row) = a else {
                return Ok(false);
            };
            let aid: uuid::Uuid = row.get("id");
            db.execute(
                "INSERT INTO pv.hosted_grants(agent,resource,client_id,redirect_uri,code_hash,challenge,code_until) \
                 VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '2 minutes') \
                 ON CONFLICT(agent) DO UPDATE SET client_id=excluded.client_id,redirect_uri=excluded.redirect_uri,\
                 code_hash=excluded.code_hash,challenge=excluded.challenge,code_until=excluded.code_until",
                &[&aid, &res_owned, &cid_owned, &redir_owned, &code_hash, &challenge],
            )
            .await
            .map_err(map_db_err)?;
            Ok(true)
        })
        .await?;

        if !accepted {
            if accepts_html {
                return Ok(HostedResponse::Html(
                    401,
                    authorization_html(&params, 401, &resolved),
                    csp,
                ));
            }
            return Err(Problem::unauthorized("invalid_pairing"));
        }
        let mut target =
            Url::parse(&validated_redirect).map_err(|_| Problem::bad_request("invalid_request"))?;
        target
            .query_pairs_mut()
            .append_pair("code", &code)
            .append_pair(
                "state",
                params.get("state").map(String::as_str).unwrap_or(""),
            )
            .append_pair("iss", &state.origin);
        return Ok(HostedResponse::Redirect(target.to_string()));
    }

    if path == "/oauth/token" {
        ensure(method == "POST", 405, "method")?;
        let p = parse_form_bytes(headers, raw_body)?;
        let tok_throttle_key = format!("oauth-tok:{remote}");
        throttle_pool(&state.pool, &[(&tok_throttle_key, 60)]).await?;
        let client_id = p.get("client_id").map(String::as_str).unwrap_or("");
        ensure(
            !headers.contains_key(http::header::AUTHORIZATION)
                && !p.contains_key("client_secret")
                && !p.contains_key("client_assertion")
                && !p.contains_key("client_assertion_type"),
            400,
            "invalid_client",
        )?;
        ensure(
            p.get("resource").is_none_or(|r| r == resource.as_str()),
            400,
            "invalid_target",
        )?;
        let grant_type = p.get("grant_type").map(String::as_str).unwrap_or("");
        let refresh = grant_type == "refresh_token";
        ensure(
            refresh || grant_type == "authorization_code",
            400,
            "unsupported_grant_type",
        )?;
        let cred = p
            .get(if refresh { "refresh_token" } else { "code" })
            .map(String::as_str)
            .unwrap_or("");
        ensure(is_token43(cred), 400, "invalid_grant")?;
        let verifier = p.get("code_verifier").map(String::as_str).unwrap_or("");
        let req_redirect = p.get("redirect_uri").map(String::as_str);
        if !refresh {
            let valid_verifier = (43..=128).contains(&verifier.len())
                && verifier
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'-'));
            ensure(
                req_redirect.is_some_and(is_valid_redirect_uri) && valid_verifier,
                400,
                "invalid_grant",
            )?;
        }
        resolve_oauth_client(state, client_id, if refresh { None } else { req_redirect }).await?;

        let access = random_token();
        let next_refresh = random_token();
        let access_hash = digest_hex(&access);
        let refresh_hash = digest_hex(&next_refresh);
        let cred_hash = digest_hex(cred);
        let cid_owned = client_id.to_string();
        let verifier_owned = verifier.to_string();
        let res_owned = resource.clone();
        let req_redir_owned = req_redirect.map(str::to_string);

        transaction(&state.pool, async |db| {
            let cond = if refresh {
                "refresh_hash=$1 AND refresh_until>clock_timestamp()"
            } else {
                "code_hash=$1 AND code_until>clock_timestamp()"
            };
            let grant = db
                .query_opt(
                    &format!(
                        "SELECT g.agent, g.challenge, g.redirect_uri FROM pv.hosted_grants g JOIN pv.agents a ON a.id=g.agent \
                         WHERE {cond} AND g.resource=$2 AND g.client_id=$3 AND a.revoked_at IS NULL FOR UPDATE OF a,g"
                    ),
                    &[&cred_hash, &res_owned, &cid_owned],
                )
                .await
                .map_err(map_db_err)?
                .ok_or_else(|| Problem::bad_request("invalid_grant"))?;
            if !refresh {
                let stored_redir: Option<String> = grant.get("redirect_uri");
                ensure(
                    stored_redir.as_deref() == req_redir_owned.as_deref(),
                    400,
                    "invalid_grant",
                )?;
                let challenge: Option<String> = grant.get("challenge");
                let computed = sha256_b64url(&verifier_owned);
                ensure(
                    challenge.as_deref() == Some(computed.as_str()),
                    400,
                    "invalid_grant",
                )?;
            }
            let aid: uuid::Uuid = grant.get("agent");
            db.execute(
                "UPDATE pv.hosted_grants SET code_hash=NULL,challenge=NULL,code_until=NULL,\
                 access_hash=$2,access_until=clock_timestamp()+interval '1 hour',\
                 refresh_hash=$3,refresh_until=clock_timestamp()+interval '30 days' WHERE agent=$1",
                &[&aid, &access_hash, &refresh_hash],
            )
            .await
            .map_err(map_db_err)?;
            if !refresh {
                let linked_row = db
                    .query_one(
                        "UPDATE pv.agents SET linked_at=clock_timestamp(),revision=revision+1 \
                         WHERE id=$1 RETURNING owner_id, host, scopes",
                        &[&aid],
                    )
                    .await
                    .map_err(map_db_err)?;
                let owner_id: uuid::Uuid = linked_row.get("owner_id");
                let host: String = linked_row.get("host");
                let scopes: Vec<String> = linked_row.get("scopes");
                if matches!(host.as_str(), "remote-mcp" | "dots")
                    && scopes.iter().any(|s| s == "requests")
                    && scopes.iter().any(|s| s == "receipts")
                {
                    db.execute(
                        "UPDATE pv.owners SET incoming_agent=$2,incoming_rev=incoming_rev+1 \
                         WHERE id=$1 AND incoming_agent IS NULL",
                        &[&owner_id, &aid],
                    )
                    .await
                    .map_err(map_db_err)?;
                }
            }
            Ok(())
        })
        .await?;

        return Ok(HostedResponse::Json(
            200,
            Some(json!({
                "access_token": access,
                "token_type": "Bearer",
                "expires_in": ACCESS_SECONDS,
                "refresh_token": next_refresh,
                "scope": GRANT_SCOPE,
            })),
            vec![],
        ));
    }

    if path != "/mcp" {
        return Ok(HostedResponse::NotHandled);
    }

    let req_origin = headers
        .get(http::header::ORIGIN)
        .and_then(|v| v.to_str().ok());
    if let Some(org) = req_origin {
        ensure(
            is_allowed_mcp_origin(org, &state.origin),
            403,
            "origin_required",
        )?;
    }

    let mut cors_headers: Vec<(http::header::HeaderName, String)> = Vec::new();
    if let Some(org) = req_origin {
        cors_headers.push((http::header::ACCESS_CONTROL_ALLOW_ORIGIN, org.to_string()));
        cors_headers.push((http::header::VARY, "Origin".to_string()));
    }

    if method == "OPTIONS" {
        cors_headers.push((
            http::header::ACCESS_CONTROL_ALLOW_METHODS,
            "POST, OPTIONS".to_string(),
        ));
        cors_headers.push((
            http::header::ACCESS_CONTROL_ALLOW_HEADERS,
            "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id".to_string(),
        ));
        cors_headers.push((http::header::ACCESS_CONTROL_MAX_AGE, "600".to_string()));
        return Ok(HostedResponse::Json(204, None, cors_headers));
    }

    ensure(method == "POST", 405, "method")?;

    let mcp_throttle_key = format!("mcp:{remote}");
    if let Err(err) = throttle_pool(&state.pool, &[(&mcp_throttle_key, 120)]).await {
        if err.status == 429 {
            let mut resp_hdrs = cors_headers;
            resp_hdrs.push((
                http::header::RETRY_AFTER,
                err.retry_after.unwrap_or(1).max(1).to_string(),
            ));
            return Ok(HostedResponse::Json(
                429,
                Some(json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32000, "message": err.code }
                })),
                resp_hdrs,
            ));
        }
        return Err(err);
    }

    let www_auth = format!(
        "Bearer resource_metadata=\"{}/.well-known/oauth-protected-resource/mcp\"",
        state.origin
    );
    let has_bearer = headers
        .get(http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| raw.strip_prefix("Bearer "))
        .is_some_and(is_token43);
    if !has_bearer {
        let mut hdrs = cors_headers;
        hdrs.push((http::header::WWW_AUTHENTICATE, www_auth));
        return Ok(HostedResponse::Json(
            401,
            Some(json!({ "error": "unauthenticated" })),
            hdrs,
        ));
    }

    let parsed_body: Result<Value> = if !content_type_is(headers, "application/json") {
        Err(Problem::new(415, "json_required"))
    } else if raw_body.len() > 16384 {
        Err(Problem::new(413, "body_too_large"))
    } else {
        serde_json::from_slice(raw_body).map_err(|_| Problem::bad_request("invalid_json"))
    };

    let hdrs = headers.clone();
    let tx_res = transaction(&state.pool, async |db| {
        let actor = hosted_actor(db, &hdrs, &state.origin).await?;
        let body = parsed_body.clone()?;
        Ok(handle_hosted_mcp(db, &actor, &body, state.timing, &state.notice).await)
    })
    .await;

    match tx_res {
        Ok((status, resp_body)) => Ok(HostedResponse::Json(status, resp_body, cors_headers)),
        Err(err) if err.status == 401 => {
            let mut resp_hdrs = cors_headers;
            resp_hdrs.push((http::header::WWW_AUTHENTICATE, www_auth));
            Ok(HostedResponse::Json(
                401,
                Some(json!({ "error": err.code })),
                resp_hdrs,
            ))
        }
        Err(err) if err.status == 400 && err.code == "invalid_json" => Ok(HostedResponse::Json(
            400,
            Some(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32700, "message": "Parse error" }
            })),
            cors_headers,
        )),
        Err(err) if matches!(err.status, 413 | 415) => Ok(HostedResponse::Json(
            err.status,
            Some(json!({ "error": err.code })),
            cors_headers,
        )),
        Err(err) => Err(err),
    }
}
