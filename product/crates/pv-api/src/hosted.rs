use std::collections::HashMap;

use chrono::{DateTime, Utc};
use http::{HeaderMap, HeaderValue, StatusCode};
use pv_core::crypto::{digest_hex, random_token, sha256_b64url};
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{current_revision, fields, is_token43, parse_uuid};
use pv_core::types::Actor;
use pv_db::{map_db_err, transaction};
use serde_json::{Value, json};
use tokio_postgres::Client;
use url::Url;

use crate::auth::agent_record_from_row;
use crate::dots::CHATGPT_CALLBACK;
use crate::hosted_mcp::handle_hosted_mcp;
use crate::state::AppState;

const ACCESS_SECONDS: u64 = 3600;
const GRANT_SCOPE: &str = "pocketvegas";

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
            "SELECT * FROM pv.agents WHERE id=$1 AND owner_id=$2 AND host='muse' AND revoked_at IS NULL FOR UPDATE",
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
    let key = random_token();
    let key_hash = digest_hex(&key);
    let resource = format!("{origin}/mcp");
    db.execute(
        "INSERT INTO pv.hosted_grants(agent,client_id,resource,access_hash,access_until) \
         VALUES($1,'muse',$2,$3,clock_timestamp()+interval '90 days')",
        &[&aid, &resource, &key_hash],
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
    Ok(json!({
        "token": key,
        "agent": {
            "id": aid,
            "name": agent.get::<_, String>("name"),
            "host": agent.get::<_, String>("host"),
            "revision": new_rev,
            "state": "linked",
            "verifiedAt": Value::Null,
        }
    }))
}

fn validate_authorize_params(params: &HashMap<String, String>, origin: &str) -> Result<()> {
    let resource = format!("{origin}/mcp");
    ensure(
        params.get("redirect_uri").map(String::as_str) == Some(CHATGPT_CALLBACK)
            && params.get("response_type").map(String::as_str) == Some("code")
            && params.get("code_challenge_method").map(String::as_str) == Some("S256")
            && params.get("resource").map(String::as_str) == Some(resource.as_str()),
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

fn authorization_html(params: &HashMap<String, String>, status: u16) -> String {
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
    format!(
        r##"<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="#0b1012"><title>Connect OpenAI Dots · PocketVegas</title>
<link rel="stylesheet" href="/assets/overlap.css"></head><body class="host-authorization">
<header class="topbar"><div class="container"><span class="wordmark"><svg class="mark" viewBox="0 0 42 33" aria-hidden="true">
<g transform="rotate(-31 21 17)"><rect x="3" y="7" width="24" height="18" rx="9"/><rect x="15" y="7" width="24" height="18" rx="9"/></g></svg>PocketVegas</span></div></header>
<main><h1>Connect OpenAI Dots</h1>
<p class="authorization-intro">Your dot will be able to use the PocketVegas permissions you selected for this connection.</p>
<form class="paper-panel" method="post" action="/oauth/authorize">{hidden}
{error_block}
<label class="field">One-time pairing code<input type="password" name="pair" autocomplete="off" autocapitalize="none" spellcheck="false"
  maxlength="43" minlength="43" required aria-describedby="{describedby}"></label>
<p class="note" id="pair-help">Paste the code from the Dots setup screen in your PocketVegas console. Codes expire after ten minutes.</p>
<button class="primary" type="submit">Authorize this connection</button>
<p class="note">You’ll return to ChatGPT to finish connecting your dot.</p></form>
<a class="text-button" href="/#agents">Back to Agents</a></main></body></html>"##
    )
}

fn parse_form_bytes(headers: &HeaderMap, raw: &[u8]) -> Result<HashMap<String, String>> {
    let ct = headers
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .unwrap_or("");
    ensure(
        ct == "application/x-www-form-urlencoded",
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

pub enum HostedResponse {
    NotHandled,
    Json(u16, Option<Value>, Vec<(http::header::HeaderName, String)>),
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
) -> Result<HostedResponse> {
    let resource = format!("{}/mcp", state.origin);
    if path == "/.well-known/oauth-protected-resource/mcp"
        || path == "/.well-known/oauth-protected-resource"
    {
        ensure(method == "GET", 405, "method")?;
        return Ok(HostedResponse::Json(
            200,
            Some(json!({
                "resource": resource,
                "authorization_servers": [state.origin],
                "scopes_supported": [GRANT_SCOPE],
            })),
            vec![],
        ));
    }

    if path == "/.well-known/oauth-authorization-server" {
        ensure(method == "GET", 405, "method")?;
        return Ok(HostedResponse::Json(
            200,
            Some(json!({
                "issuer": state.origin,
                "authorization_endpoint": format!("{}/oauth/authorize", state.origin),
                "token_endpoint": format!("{}/oauth/token", state.origin),
                "response_types_supported": ["code"],
                "grant_types_supported": ["authorization_code", "refresh_token"],
                "code_challenge_methods_supported": ["S256"],
                "token_endpoint_auth_methods_supported": ["none"],
                "authorization_response_iss_parameter_supported": true,
                "client_id_metadata_document_supported": true,
                "scopes_supported": [GRANT_SCOPE],
            })),
            vec![],
        ));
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
        state.dots_registry.validate(client_id).await?;
        let csp = format!(
            "default-src 'none'; style-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' {CHATGPT_CALLBACK}"
        );
        if method == "GET" {
            return Ok(HostedResponse::Html(
                200,
                authorization_html(&params, 200),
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
        let accepts_html = headers
            .get(http::header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|a| a.contains("text/html"));
        let pair = params.get("pair").map(String::as_str).unwrap_or("");
        if !is_token43(pair) {
            if accepts_html {
                return Ok(HostedResponse::Html(
                    400,
                    authorization_html(&params, 400),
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
        let accepted = transaction(&state.pool, async |db| {
            let a = db
                .query_opt(
                    "UPDATE pv.agents SET pairing_hash=NULL,pairing_until=NULL,revision=revision+1 \
                     WHERE host='dots' AND revoked_at IS NULL AND pairing_hash=$1 \
                     AND pairing_until>clock_timestamp() RETURNING id",
                    &[&pair_hash],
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
                 ON CONFLICT(agent) DO UPDATE SET client_id=excluded.client_id,code_hash=excluded.code_hash,\
                 challenge=excluded.challenge,code_until=excluded.code_until",
                &[&aid, &res_owned, &cid_owned, &CHATGPT_CALLBACK, &code_hash, &challenge],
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
                    authorization_html(&params, 401),
                    csp,
                ));
            }
            return Err(Problem::unauthorized("invalid_pairing"));
        }
        let mut target = Url::parse(CHATGPT_CALLBACK).unwrap();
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
            p.get("resource").map(String::as_str) == Some(resource.as_str()),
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
        if !refresh {
            let valid_verifier = (43..=128).contains(&verifier.len())
                && verifier
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'-'));
            ensure(
                p.get("redirect_uri").map(String::as_str) == Some(CHATGPT_CALLBACK)
                    && valid_verifier,
                400,
                "invalid_grant",
            )?;
        }
        state.dots_registry.validate(client_id).await?;

        let access = random_token();
        let next_refresh = random_token();
        let access_hash = digest_hex(&access);
        let refresh_hash = digest_hex(&next_refresh);
        let cred_hash = digest_hex(cred);
        let cid_owned = client_id.to_string();
        let verifier_owned = verifier.to_string();
        let res_owned = resource.clone();

        transaction(&state.pool, async |db| {
            let cond = if refresh {
                "refresh_hash=$1 AND refresh_until>clock_timestamp()"
            } else {
                "code_hash=$1 AND code_until>clock_timestamp()"
            };
            let grant = db
                .query_opt(
                    &format!(
                        "SELECT g.agent, g.challenge FROM pv.hosted_grants g JOIN pv.agents a ON a.id=g.agent \
                         WHERE {cond} AND g.resource=$2 AND g.client_id=$3 AND a.revoked_at IS NULL FOR UPDATE OF a,g"
                    ),
                    &[&cred_hash, &res_owned, &cid_owned],
                )
                .await
                .map_err(map_db_err)?
                .ok_or_else(|| Problem::bad_request("invalid_grant"))?;
            if !refresh {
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
                db.execute(
                    "UPDATE pv.agents SET linked_at=clock_timestamp(),revision=revision+1 WHERE id=$1",
                    &[&aid],
                )
                .await
                .map_err(map_db_err)?;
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

    ensure(method == "POST", 405, "method")?;
    if let Some(org) = headers
        .get(http::header::ORIGIN)
        .and_then(|v| v.to_str().ok())
    {
        ensure(
            org == state.origin || org == "https://chatgpt.com",
            403,
            "origin_required",
        )?;
    }

    let www_auth = format!(
        "Bearer resource_metadata=\"{}/.well-known/oauth-protected-resource/mcp\"",
        state.origin
    );
    let auth_check = {
        let hdrs = headers.clone();
        transaction(&state.pool, async |db| {
            hosted_actor(db, &hdrs, &state.origin).await
        })
        .await
    };
    if let Err(err) = auth_check {
        if err.status == 401 {
            return Ok(HostedResponse::Json(
                401,
                Some(json!({ "error": err.code })),
                vec![(http::header::WWW_AUTHENTICATE, www_auth)],
            ));
        }
        return Err(err);
    }

    let ct = headers
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .unwrap_or("");
    ensure(ct == "application/json", 415, "json_required")?;
    ensure(raw_body.len() <= 16384, 413, "body_too_large")?;
    let body: Value =
        serde_json::from_slice(raw_body).map_err(|_| Problem::bad_request("invalid_json"))?;

    let hdrs = headers.clone();
    let (status, resp_body) = transaction(&state.pool, async |db| {
        let actor = hosted_actor(db, &hdrs, &state.origin).await?;
        Ok(handle_hosted_mcp(db, &actor, &body, state.timing, &state.notice).await)
    })
    .await?;

    let _ = (StatusCode::OK, HeaderValue::from_static("ok"));
    Ok(HostedResponse::Json(status, resp_body, vec![]))
}
