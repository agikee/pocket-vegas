use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::Router;
use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode, Uri, header};
use http_body_util::BodyExt;
use pv_core::error::{Problem, Result, ensure};
use pv_db::{map_db_err, transaction};
use serde_json::{Value, json};
use tokio::fs;
use url::form_urlencoded;

use crate::account_actions::account_action;
use crate::admission::{check_invitation, invitation_digest};
use crate::agent_routes::agent_route;
use crate::auth::{account, entry, identify, throttle_pool};
use crate::commands::commands;
use crate::conversations::{check_room_route, conversation_control, has_room_bearer, room_actor};
use crate::decision_changes::decision_changes;
use crate::directory::{agents, pair, renew_pairing};
use crate::email_verification::{email_route, signup_proof};
use crate::events::sse_events;
use crate::google_login::{google_callback, google_entry};
use crate::health::{room_health, signup_health};
use crate::hosted::{HostedResponse, create_hosted_credential, handle_hosted_route};
use crate::onboarding::{check_pilot_body, check_pilot_route, prune_pilot_logins};
use crate::practice::start_practice;
use crate::requests::agent_delivery;
use crate::state::{AppMode, AppState};
use crate::tunnel::parse_tunnel_client_address;

#[derive(Debug, Clone)]
pub enum PeerKind {
    Tcp(String),
    TunnelUnix,
}

const CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
const PERMISSIONS_POLICY: &str = "camera=(), microphone=(), geolocation=(), interest-cohort=()";
const HSTS_VALUE: &str = "max-age=31536000; includeSubDomains";

fn is_cross_origin_resource_path(pathname: &str) -> bool {
    matches!(
        pathname,
        "/og-card.png"
            | "/favicon.svg"
            | "/favicon.ico"
            | "/robots.txt"
            | "/install.sh"
            | "/mcp"
            | "/oauth/register"
            | "/oauth/token"
    ) || pathname.starts_with("/connect/")
        || pathname.starts_with("/.well-known/")
}

pub fn apply_defense_headers(headers: &mut HeaderMap, pathname: &str, origin: &str) {
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static(PERMISSIONS_POLICY),
    );
    if origin.starts_with("https://") {
        headers.insert(
            header::STRICT_TRANSPORT_SECURITY,
            HeaderValue::from_static(HSTS_VALUE),
        );
    }
    if headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().starts_with("text/html"))
    {
        headers.insert(
            header::HeaderName::from_static("cross-origin-opener-policy"),
            HeaderValue::from_static("same-origin"),
        );
    }
    let corp = if is_cross_origin_resource_path(pathname) {
        "cross-origin"
    } else {
        "same-origin"
    };
    headers.insert(
        header::HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static(corp),
    );
}

fn apply_security_headers(headers: &mut HeaderMap) {
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CSP),
    );
}

fn json_response(
    status: u16,
    body: Option<Value>,
    cookies: &[String],
    extra_headers: &[(header::HeaderName, String)],
    retry_after: Option<u64>,
) -> Response<Body> {
    let mut builder = Response::builder().status(status);
    let mut resp = match body {
        Some(v) => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            builder
                .body(Body::from(serde_json::to_vec(&v).unwrap_or_default()))
                .unwrap()
        }
        None => builder.body(Body::empty()).unwrap(),
    };
    apply_security_headers(resp.headers_mut());
    for c in cookies {
        if let Ok(hv) = HeaderValue::from_str(c) {
            resp.headers_mut().append(header::SET_COOKIE, hv);
        }
    }
    for (k, v) in extra_headers {
        if let Ok(hv) = HeaderValue::from_str(v) {
            resp.headers_mut().insert(k.clone(), hv);
        }
    }
    if status == 429 {
        if let Some(secs) = retry_after {
            let secs = secs.max(1);
            if let Ok(hv) = HeaderValue::from_str(&secs.to_string()) {
                resp.headers_mut().insert(header::RETRY_AFTER, hv);
            }
        } else if !resp.headers().contains_key(header::RETRY_AFTER) {
            resp.headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
        }
    }
    resp
}

fn problem_response(err: Problem) -> Response<Body> {
    json_response(
        err.status,
        Some(json!({ "error": err.code })),
        &[],
        &[],
        err.retry_after,
    )
}

fn asset_content_type(ext: &str) -> Option<&'static str> {
    match ext {
        "html" => Some("text/html; charset=utf-8"),
        "js" => Some("text/javascript; charset=utf-8"),
        "css" => Some("text/css; charset=utf-8"),
        "woff2" => Some("font/woff2"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "png" => Some("image/png"),
        _ => None,
    }
}

fn is_valid_asset_name(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
        })
        && !name.contains("..")
}

const CONNECTOR_PLATFORMS: &[&str] = &[
    "darwin-arm64",
    "darwin-x86_64",
    "linux-x86_64",
    "linux-arm64",
];

fn available_connector_platforms(connect_dir: &Path) -> Vec<&'static str> {
    CONNECTOR_PLATFORMS
        .iter()
        .copied()
        .filter(|p| connect_dir.join(format!("pocketvegas-{p}")).is_file())
        .collect()
}

fn is_hashed_asset_name(name: &str) -> bool {
    let parts: Vec<&str> = name.split('.').collect();
    if parts.len() != 3 {
        return false;
    }
    let hash = parts[1];
    let ext = parts[2];
    matches!(ext, "js" | "css")
        && hash.len() == 8
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn connect_attachment_name(name: &str) -> Option<&'static str> {
    match name {
        "pocketvegas"
        | "pocketvegas-darwin-arm64"
        | "pocketvegas-darwin-x86_64"
        | "pocketvegas-linux-x86_64"
        | "pocketvegas-linux-arm64" => Some("pocketvegas"),
        "pocketvegas.mjs" => Some("pocketvegas.mjs"),
        "pocketvegas.mcpb"
        | "pocketvegas-darwin-arm64.mcpb"
        | "pocketvegas-darwin-x86_64.mcpb"
        | "pocketvegas-linux-x86_64.mcpb"
        | "pocketvegas-linux-arm64.mcpb" => Some("pocketvegas.mcpb"),
        _ => None,
    }
}

async fn build_connector_manifest(state: &AppState) -> Value {
    let mut artifacts = serde_json::Map::new();
    for plat in CONNECTOR_PLATFORMS {
        let filename = format!("pocketvegas-{plat}");
        if let Ok(bytes) = fs::read(state.connect_dir.join(&filename)).await {
            let sha = hex::encode(pv_core::crypto::sha256_bytes(&bytes));
            artifacts.insert(
                (*plat).to_string(),
                json!({
                    "url": format!("/connect/{filename}"),
                    "sha256": sha,
                    "size": bytes.len(),
                }),
            );
        }
    }
    if let Ok(bytes) = fs::read(state.connect_dir.join("pocketvegas")).await {
        let sha = hex::encode(pv_core::crypto::sha256_bytes(&bytes));
        artifacts.insert(
            "default".to_string(),
            json!({
                "url": "/connect/pocketvegas",
                "sha256": sha,
                "size": bytes.len(),
            }),
        );
    }
    if let Ok(bytes) = fs::read(state.connect_dir.join("pocketvegas.mcpb")).await {
        let sha = hex::encode(pv_core::crypto::sha256_bytes(&bytes));
        artifacts.insert(
            "mcpb".to_string(),
            json!({
                "url": "/connect/pocketvegas.mcpb",
                "sha256": sha,
                "size": bytes.len(),
            }),
        );
    }
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "origin": state.origin,
        "artifacts": artifacts,
    })
}

fn render_install_script(origin: &str) -> String {
    format!(
        r#"#!/bin/sh
set -eu
ORIGIN="{origin}"
OS=$(uname -s)
ARCH=$(uname -m)
case "$OS:$ARCH" in
  Darwin:arm64|Darwin:aarch64) PLAT="darwin-arm64" ;;
  Darwin:x86_64) PLAT="darwin-x86_64" ;;
  Linux:x86_64|Linux:amd64) PLAT="linux-x86_64" ;;
  Linux:aarch64|Linux:arm64) PLAT="linux-arm64" ;;
  *) echo "Unsupported platform: $OS $ARCH" >&2; exit 1 ;;
esac

TMPDIR=$(mktemp -d "${{TMPDIR:-/tmp}}/pv-install.XXXXXX")
trap 'rm -rf "$TMPDIR"' EXIT
chmod 0700 "$TMPDIR"

MANIFEST="$TMPDIR/manifest.json"
curl -fsSL "$ORIGIN/connect/manifest.json" -o "$MANIFEST"

PARSE=$(python3 - "$MANIFEST" "$PLAT" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))
a = m.get("artifacts", {{}})
entry = a.get(sys.argv[2]) or a.get("default")
if not entry:
    sys.exit("No matching connector binary found in manifest.")
print(entry["url"])
print(entry["sha256"])
PY
)
BIN_URL=$(printf '%s\n' "$PARSE" | sed -n '1p')
EXPECTED_SHA=$(printf '%s\n' "$PARSE" | sed -n '2p')

BIN_TMP="$TMPDIR/pocketvegas"
curl -fsSL "$ORIGIN$BIN_URL" -o "$BIN_TMP"

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA=$(sha256sum "$BIN_TMP" | awk '{{print $1}}')
else
  ACTUAL_SHA=$(shasum -a 256 "$BIN_TMP" | awk '{{print $1}}')
fi
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "Checksum mismatch! Expected $EXPECTED_SHA, got $ACTUAL_SHA" >&2
  exit 1
fi

DEST_DIR="${{PV_INSTALL_DIR:-$HOME/.local/bin}}"
mkdir -p "$DEST_DIR"
chmod 0755 "$BIN_TMP"
mv -f "$BIN_TMP" "$DEST_DIR/pocketvegas"
if [ "$OS" = "Darwin" ] && command -v xattr >/dev/null 2>&1; then
  xattr -d com.apple.quarantine "$DEST_DIR/pocketvegas" 2>/dev/null || true
fi

echo "Installed PocketVegas connector to $DEST_DIR/pocketvegas (SHA-256 verified)."
if [ "$#" -gt 0 ]; then
  if [ ! -t 0 ] && [ -r /dev/tty ]; then
    exec "$DEST_DIR/pocketvegas" "$@" </dev/tty
  fi
  exec "$DEST_DIR/pocketvegas" "$@"
fi
case ":$PATH:" in
  *":$DEST_DIR:"*) ;;
  *) echo "Add to PATH if needed: export PATH=\"$DEST_DIR:\$PATH\"" ;;
esac
"#
    )
}

async fn serve_asset(state: &AppState, path: &str, head_only: bool) -> Result<Response<Body>> {
    if path == "/install.sh" {
        let bytes = render_install_script(&state.origin).into_bytes();
        let len = bytes.len();
        let body = if head_only {
            Body::empty()
        } else {
            Body::from(bytes)
        };
        let mut resp = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/x-shellscript; charset=utf-8")
            .header(header::CONTENT_LENGTH, len.to_string())
            .body(body)
            .unwrap();
        apply_security_headers(resp.headers_mut());
        return Ok(resp);
    }

    if path == "/connect/manifest.json" {
        let manifest = build_connector_manifest(state).await;
        let bytes = serde_json::to_vec(&manifest).unwrap_or_default();
        let len = bytes.len();
        let body = if head_only {
            Body::empty()
        } else {
            Body::from(bytes)
        };
        let mut resp = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_LENGTH, len.to_string())
            .body(body)
            .unwrap();
        apply_security_headers(resp.headers_mut());
        return Ok(resp);
    }

    if let Some(name) = path.strip_prefix("/connect/")
        && let Some(download_name) = connect_attachment_name(name)
    {
        let bytes = fs::read(state.connect_dir.join(name))
            .await
            .map_err(|_| Problem::new(503, "connector_build_required"))?;
        let len = bytes.len();
        let body = if head_only {
            Body::empty()
        } else {
            Body::from(bytes)
        };
        let mut resp = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(header::CONTENT_LENGTH, len.to_string())
            .header(
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{download_name}\""),
            )
            .body(body)
            .unwrap();
        apply_security_headers(resp.headers_mut());
        return Ok(resp);
    }

    if path == "/robots.txt" {
        let robots =
            b"User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /oauth/\nDisallow: /mcp\n";
        let body = if head_only {
            Body::empty()
        } else {
            Body::from(robots.as_slice())
        };
        let mut resp = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .header(header::CONTENT_LENGTH, robots.len().to_string())
            .body(body)
            .unwrap();
        apply_security_headers(resp.headers_mut());
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=86400"),
        );
        return Ok(resp);
    }

    let (rel_path, ext, cache_mode) = if path == "/" {
        ("index.html", "html", "none")
    } else if path == "/favicon.svg" || path == "/favicon.ico" {
        ("favicon.svg", "svg", "day")
    } else if path == "/og-card.png" {
        ("og-card.png", "png", "day")
    } else if let Some(name) = path.strip_prefix("/assets/") {
        ensure(is_valid_asset_name(name), 404, "not_found")?;
        let ext = Path::new(name)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("");
        ensure(asset_content_type(ext).is_some(), 404, "not_found")?;
        let mode = if is_hashed_asset_name(name) {
            "immutable"
        } else {
            "none"
        };
        (name, ext, mode)
    } else {
        return Err(Problem::not_found("not_found"));
    };

    let ct = asset_content_type(ext).ok_or_else(|| Problem::not_found("not_found"))?;
    let bytes = if path == "/"
        || path == "/favicon.svg"
        || path == "/favicon.ico"
        || path == "/og-card.png"
    {
        let mut root_candidates = vec![state.web_dir.join(rel_path)];
        if let Some(parent) = state.web_dir.parent() {
            root_candidates.push(parent.join(rel_path));
        }
        root_candidates.push(state.web_dir.join("assets").join(rel_path));
        root_candidates.push(state.product_root.join("public").join(rel_path));
        let mut found = None;
        for cand in root_candidates {
            if let Ok(b) = fs::read(&cand).await {
                found = Some(b);
                break;
            }
        }
        found.ok_or_else(|| Problem::not_found("not_found"))?
    } else {
        let candidates = [
            state.web_dir.join("assets").join(rel_path),
            state.web_dir.join(rel_path),
            state.product_root.join("public/assets").join(rel_path),
        ];
        let mut found = None;
        for cand in candidates {
            if let Ok(b) = fs::read(&cand).await {
                found = Some(b);
                break;
            }
        }
        found.ok_or_else(|| Problem::not_found("not_found"))?
    };

    let len = bytes.len();
    let body = if head_only {
        Body::empty()
    } else {
        Body::from(bytes)
    };
    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, ct)
        .header(header::CONTENT_LENGTH, len.to_string())
        .body(body)
        .unwrap();
    apply_security_headers(resp.headers_mut());
    if cache_mode == "immutable" {
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    } else if cache_mode == "day" {
        resp.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=86400"),
        );
    }
    Ok(resp)
}

fn parse_query(uri: &Uri) -> HashMap<String, String> {
    uri.query()
        .map(|q| {
            form_urlencoded::parse(q.as_bytes())
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect()
        })
        .unwrap_or_default()
}

async fn read_body_limited(body: Body, max_bytes: usize) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut stream = body;
    while let Some(frame) = stream.frame().await {
        let frame = frame.map_err(|_| Problem::bad_request("invalid_json"))?;
        if let Ok(data) = frame.into_data() {
            ensure(
                out.len().saturating_add(data.len()) <= max_bytes,
                413,
                "body_too_large",
            )?;
            out.extend_from_slice(&data);
        }
    }
    Ok(out)
}

pub async fn dispatch(state: Arc<AppState>, peer: PeerKind, req: Request<Body>) -> Response<Body> {
    let pathname = req.uri().path().to_string();
    let mut resp = match dispatch_inner(&state, peer, req).await {
        Ok(resp) => resp,
        Err(err) => problem_response(err),
    };
    apply_defense_headers(resp.headers_mut(), &pathname, &state.origin);
    resp
}

async fn dispatch_inner(
    state: &Arc<AppState>,
    peer: PeerKind,
    req: Request<Body>,
) -> Result<Response<Body>> {
    let method = req.method().clone();
    let method_str = method.as_str();
    let uri = req.uri().clone();
    let headers = req.headers().clone();
    let pathname = uri.path().to_string();
    let query = parse_query(&uri);

    let host_hdr = headers.get(header::HOST).and_then(|v| v.to_str().ok());
    ensure(
        host_hdr == Some(state.origin_host.as_str()),
        400,
        "invalid_host",
    )?;

    let remote = match peer {
        PeerKind::Tcp(addr) => addr,
        PeerKind::TunnelUnix => parse_tunnel_client_address(&headers, true)?,
    };

    let scoped = has_room_bearer(&headers);

    if method == Method::GET
        && pathname == "/api/v1/auth/google/callback"
        && !headers.contains_key(header::AUTHORIZATION)
    {
        let (location, cookies) = google_callback(state, &headers, &query).await;
        let mut resp = Response::builder()
            .status(StatusCode::SEE_OTHER)
            .header(header::LOCATION, location)
            .body(Body::empty())
            .unwrap();
        apply_security_headers(resp.headers_mut());
        for c in cookies {
            if let Ok(hv) = HeaderValue::from_str(&c) {
                resp.headers_mut().append(header::SET_COOKIE, hv);
            }
        }
        return Ok(resp);
    }

    if !scoped
        && (pathname.starts_with("/.well-known/")
            || pathname.starts_with("/oauth/")
            || pathname == "/mcp")
    {
        let max_body = if pathname.starts_with("/oauth/") {
            8192
        } else {
            16384
        };
        let raw_body = if matches!(method, Method::GET | Method::HEAD | Method::OPTIONS) {
            vec![]
        } else {
            read_body_limited(req.into_body(), max_body).await?
        };
        match handle_hosted_route(
            state, method_str, &pathname, &query, &headers, &raw_body, &remote,
        )
        .await?
        {
            HostedResponse::NotHandled => return Err(Problem::not_found("not_found")),
            HostedResponse::Json(st, val, extra) => {
                if method == Method::HEAD {
                    let mut builder = Response::builder().status(st);
                    if let Some(v) = val {
                        let bytes = serde_json::to_vec(&v).unwrap_or_default();
                        builder = builder
                            .header(header::CONTENT_TYPE, "application/json")
                            .header(header::CONTENT_LENGTH, bytes.len().to_string());
                    }
                    let mut resp = builder.body(Body::empty()).unwrap();
                    apply_security_headers(resp.headers_mut());
                    for (k, v) in &extra {
                        if let Ok(hv) = HeaderValue::from_str(v) {
                            resp.headers_mut().insert(k.clone(), hv);
                        }
                    }
                    return Ok(resp);
                }
                return Ok(json_response(st, val, &[], &extra, None));
            }
            HostedResponse::PlainText(st, text, extra) => {
                let len = text.len();
                let body = if method == Method::HEAD {
                    Body::empty()
                } else {
                    Body::from(text)
                };
                let mut resp = Response::builder()
                    .status(st)
                    .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
                    .header(header::CONTENT_LENGTH, len.to_string())
                    .body(body)
                    .unwrap();
                apply_security_headers(resp.headers_mut());
                for (k, v) in &extra {
                    if let Ok(hv) = HeaderValue::from_str(v) {
                        resp.headers_mut().insert(k.clone(), hv);
                    }
                }
                return Ok(resp);
            }
            HostedResponse::Html(st, html, csp) => {
                let mut resp = Response::builder()
                    .status(st)
                    .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
                    .header(header::CACHE_CONTROL, "no-store")
                    .header(header::REFERRER_POLICY, "same-origin")
                    .header(header::CONTENT_SECURITY_POLICY, csp)
                    .body(Body::from(html))
                    .unwrap();
                resp.headers_mut().insert(
                    header::X_CONTENT_TYPE_OPTIONS,
                    HeaderValue::from_static("nosniff"),
                );
                return Ok(resp);
            }
            HostedResponse::Redirect(loc) => {
                let mut resp = Response::builder()
                    .status(StatusCode::SEE_OTHER)
                    .header(header::LOCATION, loc)
                    .body(Body::empty())
                    .unwrap();
                apply_security_headers(resp.headers_mut());
                return Ok(resp);
            }
        }
    }

    if !scoped && method == Method::GET && pathname == "/api/v1/events" {
        return sse_events(state, &headers).await;
    }

    if !scoped && matches!(method, Method::GET | Method::HEAD) && !pathname.starts_with("/api/v1/")
    {
        return serve_asset(state, &pathname, method == Method::HEAD).await;
    }

    let path = pathname
        .strip_prefix("/api/v1")
        .filter(|p| p.starts_with('/'))
        .ok_or_else(|| Problem::not_found("not_found"))?;

    let pilot = state.mode == AppMode::Onboarding;
    if pilot {
        check_pilot_route(path, scoped)?;
    }

    if method != Method::GET {
        ensure(
            matches!(method, Method::POST | Method::PUT | Method::DELETE),
            405,
            "method",
        )?;
        let browser_origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
        if browser_origin.is_some()
            || (!headers.contains_key(header::AUTHORIZATION) && path != "/pair")
        {
            ensure(
                browser_origin == Some(state.origin.as_str()),
                403,
                "origin_required",
            )?;
        }
    }

    let mut body = if method == Method::GET {
        Value::Null
    } else {
        let ct = headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(';').next())
            .map(str::trim)
            .unwrap_or("");
        ensure(
            ct.eq_ignore_ascii_case("application/json"),
            415,
            "json_required",
        )?;
        let raw = read_body_limited(req.into_body(), 16384).await?;
        serde_json::from_slice(&raw).map_err(|_| Problem::bad_request("invalid_json"))?
    };

    if pilot {
        check_pilot_body(path, &body)?;
    }

    let mut invite_hash: Option<String> = None;
    if state.invitation_required
        && method == Method::POST
        && (path == "/auth/email/start"
            || path == "/auth/google/signup"
            || (path == "/signup" && state.email.is_none()))
    {
        let code = body
            .as_object()
            .and_then(|m| m.get("inviteCode"))
            .and_then(Value::as_str);
        let ih = invitation_digest(code)?;
        let db = state
            .pool
            .get()
            .await
            .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
        check_invitation(&db, &ih).await?;
        drop(db);
        if let Some(m) = body.as_object_mut() {
            m.remove("inviteCode");
        }
        invite_hash = Some(ih);
    }

    // 1. Conversation-scoped room bearer path
    if scoped {
        let hdrs = headers.clone();
        let path_owned = path.to_string();
        let method_owned = method_str.to_string();
        let body_owned = body.clone();
        let data = transaction(&state.pool, async |db| {
            let who = room_actor(db, &hdrs, method_owned != "GET", &state.notice).await?;
            check_room_route(&who, &method_owned, &path_owned, &body_owned)?;
            agent_route(
                db,
                &who,
                &method_owned,
                &path_owned,
                &body_owned,
                state.timing,
                &state.notice,
            )
            .await
        })
        .await?;
        return Ok(json_response(200, Some(data), &[], &[], None));
    }

    // 2. Operator health endpoints
    if !pilot && path == "/ops/room-health" && method == Method::GET {
        let (st, data) =
            room_health(&state.pool, state.operator_token.as_deref(), &headers).await?;
        return Ok(json_response(st, Some(data), &[], &[], None));
    }
    if path == "/ops/signup-health" && method == Method::GET {
        let (st, data) = signup_health(
            &state.pool,
            state.email.as_deref(),
            state.operator_token.as_deref(),
            &headers,
        )
        .await?;
        return Ok(json_response(st, Some(data), &[], &[], None));
    }

    // 3. Public notice
    if path == "/notice" && method == Method::GET {
        let mut val = serde_json::to_value(&state.notice).map_err(|_| Problem::new(500, "json"))?;
        if let Some(m) = val.as_object_mut() {
            let email_avail = state.email.as_ref().is_some_and(|e| e.mailer.is_some());
            m.insert("accountEmailAvailable".into(), Value::Bool(email_avail));
            if pilot {
                m.insert("mode".into(), Value::from(state.mode.as_str()));
            }
            if state.google.is_some() {
                m.insert("googleLogin".into(), Value::Bool(true));
            }
            if state.invitation_required {
                m.insert("signupInvitation".into(), Value::Bool(true));
            }
            if let Some(ref e) = state.email {
                m.insert(
                    "emailSignup".into(),
                    Value::from(if e.mailer.is_some() {
                        "verify"
                    } else {
                        "unavailable"
                    }),
                );
            }
            let platforms = available_connector_platforms(&state.connect_dir);
            if !platforms.is_empty() {
                m.insert("connectorPlatforms".into(), json!(platforms));
            }
        }
        return Ok(json_response(200, Some(val), &[], &[], None));
    }

    // 4. Account actions (password reset & deletion)
    if matches!(
        path,
        "/auth/password/start"
            | "/auth/password/reset"
            | "/me/deletion/start"
            | "/me/deletion/confirm"
    ) {
        let (st, data, cookies) =
            account_action(state, method_str, path, &headers, &body, &remote).await?;
        return Ok(json_response(st, Some(data), &cookies, &[], None));
    }

    // 5. Email verification routes
    if path.starts_with("/auth/email/") {
        ensure(
            !headers.contains_key(header::AUTHORIZATION),
            403,
            "owner_required",
        )?;
        let (st, data, cookies) = email_route(
            &state.pool,
            state.email.as_deref(),
            method_str,
            path,
            &headers,
            &body,
            &remote,
            invite_hash.as_deref(),
        )
        .await?;
        return Ok(json_response(st, Some(data), &cookies, &[], None));
    }

    // 6. Google OIDC routes
    if path.starts_with("/auth/google/") {
        ensure(
            !headers.contains_key(header::AUTHORIZATION),
            403,
            "owner_required",
        )?;
        let (data, cookies) = google_entry(
            state,
            method_str,
            path,
            &headers,
            &body,
            &remote,
            invite_hash.as_deref(),
        )
        .await?;
        return Ok(json_response(200, Some(data), &cookies, &[], None));
    }

    // 7. Health endpoint
    if path == "/health" && method == Method::GET {
        if pilot {
            return Ok(json_response(
                200,
                Some(json!({ "mode": "onboarding", "ready": true, "check": "http" })),
                &[],
                &[],
                None,
            ));
        }
        let db = state
            .pool
            .get()
            .await
            .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
        let ready: bool = db
            .query_one("SELECT pv.receipts_ready() AS ready", &[])
            .await
            .map_err(map_db_err)?
            .get("ready");
        let had = state.had_readiness_sample.swap(true, Ordering::SeqCst);
        let prev = state.previous_readiness.swap(ready, Ordering::SeqCst);
        if !had || prev != ready {
            if !ready {
                eprintln!(
                    "Receipt processing alert: decision worker heartbeat or due queue outside threshold"
                );
            } else if had && !prev {
                eprintln!("Receipt processing recovered");
            }
        }
        return Ok(json_response(
            if ready { 200 } else { 503 },
            Some(json!({ "ready": ready })),
            &[],
            &[],
            None,
        ));
    }

    // 8. Signup / Login
    if matches!(path, "/signup" | "/login") && method == Method::POST {
        if pilot {
            let now_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            let next = state.next_login_prune_ms.load(Ordering::Relaxed);
            if now_ms >= next
                && state
                    .next_login_prune_ms
                    .compare_exchange(next, u64::MAX, Ordering::SeqCst, Ordering::Relaxed)
                    .is_ok()
            {
                prune_pilot_logins(&state.pool).await;
                state
                    .next_login_prune_ms
                    .store(now_ms + 10_000, Ordering::SeqCst);
            }
        }
        ensure(
            !headers.contains_key(header::AUTHORIZATION),
            403,
            "owner_required",
        )?;
        let proof = if path == "/signup"
            && let Some(ref cfg) = state.email
        {
            let draft_id = body
                .as_object()
                .and_then(|m| m.get("draftId"))
                .and_then(Value::as_str);
            Some(signup_proof(&state.pool, cfg, &headers, draft_id).await?)
        } else {
            None
        };
        let (data, cookies) = entry(
            state,
            path,
            &body,
            &remote,
            proof.as_ref(),
            invite_hash.as_deref(),
        )
        .await?;
        return Ok(json_response(200, Some(data), &cookies, &[], None));
    }

    if pilot
        && path != "/pair"
        && !headers.contains_key(header::AUTHORIZATION)
        && !headers.contains_key(header::COOKIE)
    {
        return Err(Problem::unauthorized("unauthenticated"));
    }

    // 9. Authenticated & pairing transactional routes
    if path == "/pair" && method == Method::POST {
        let pair_key = format!("pair:{remote}");
        throttle_pool(&state.pool, &[(&pair_key, 30)]).await?;
    }
    let hdrs = headers.clone();
    let path_owned = path.to_string();
    let method_owned = method_str.to_string();
    let body_owned = body.clone();
    let logout_revoked = Arc::new(std::sync::Mutex::new(None::<(uuid::Uuid, Option<String>)>));
    let logout_revoked_tx = logout_revoked.clone();
    let (data, cookies) = transaction(&state.pool, async |db| {
        if path_owned == "/pair" && method_owned == "POST" {
            return Ok((pair(db, &body_owned).await?, vec![]));
        }
        let who = identify(db, &hdrs, &state.origin, path_owned == "/logout").await?;

        if path_owned == "/connector/practice" && method_owned == "POST" {
            return Ok((
                start_practice(db, &who, &body_owned, state.timing, &state.notice).await?,
                vec![],
            ));
        }
        if path_owned.starts_with("/connector/conversations/") {
            return Ok((
                conversation_control(
                    db,
                    &who,
                    &method_owned,
                    &path_owned,
                    &body_owned,
                    state.timing,
                    &state.notice,
                    false,
                )
                .await?,
                vec![],
            ));
        }
        if matches!(
            path_owned.as_str(),
            "/me" | "/me/handle" | "/me/incoming-agent" | "/me/defaults" | "/consent" | "/logout"
        ) {
            let res = account(
                db,
                &who,
                &path_owned,
                &method_owned,
                &body_owned,
                &state.origin,
                &state.notice,
            )
            .await?;
            if path_owned == "/logout"
                && method_owned == "POST"
                && let Ok(mut guard) = logout_revoked_tx.lock()
            {
                *guard = Some((who.owner, who.session.clone()));
            }
            return Ok(res);
        }
        if path_owned == "/meetings" || path_owned.starts_with("/meetings/") {
            return Ok((
                agent_route(
                    db,
                    &who,
                    &method_owned,
                    &path_owned,
                    &body_owned,
                    state.timing,
                    &state.notice,
                )
                .await?,
                vec![],
            ));
        }
        if path_owned.starts_with("/connector/deliveries")
            || (path_owned.starts_with("/agents/") && path_owned.ends_with("/last-delivery"))
        {
            return Ok((
                agent_delivery(db, &who, &method_owned, &path_owned, &body_owned).await?,
                vec![],
            ));
        }
        if path_owned.starts_with("/connector/next-action/")
            || matches!(
                path_owned.as_str(),
                "/connector/profile-handoff"
                    | "/connector/isolation"
                    | "/people/lookup"
                    | "/connector/status"
                    | "/connector/status-readonly"
                    | "/connector/delegation"
            )
            || path_owned == "/friends"
            || path_owned.starts_with("/friends/")
            || path_owned.starts_with("/receipts")
            || path_owned.starts_with("/requests")
        {
            return Ok((
                agent_route(
                    db,
                    &who,
                    &method_owned,
                    &path_owned,
                    &body_owned,
                    state.timing,
                    &state.notice,
                )
                .await?,
                vec![],
            ));
        }
        if let Some(rest) = path_owned.strip_prefix("/agents/") {
            if let Some(aid) = rest.strip_suffix("/hosted")
                && !aid.contains('/')
                && method_owned == "POST"
            {
                return Ok((
                    create_hosted_credential(db, &who, aid, &body_owned, &state.origin).await?,
                    vec![],
                ));
            }
            if let Some(aid) = rest.strip_suffix("/pairing")
                && !aid.contains('/')
                && method_owned == "POST"
            {
                return Ok((
                    renew_pairing(db, &who, aid, &body_owned, state.dots_plugin_url.as_deref())
                        .await?,
                    vec![],
                ));
            }
            if !rest.contains('/') {
                return Ok((
                    agents(
                        db,
                        &who,
                        &method_owned,
                        Some(rest),
                        &body_owned,
                        state.dots_plugin_url.as_deref(),
                    )
                    .await?,
                    vec![],
                ));
            }
        }
        if path_owned == "/agents" {
            return Ok((
                agents(
                    db,
                    &who,
                    &method_owned,
                    None,
                    &body_owned,
                    state.dots_plugin_url.as_deref(),
                )
                .await?,
                vec![],
            ));
        }
        if path_owned.starts_with("/commands") || path_owned.starts_with("/connector/inbox") {
            return Ok((
                commands(db, &who, &method_owned, &path_owned, &body_owned).await?,
                vec![],
            ));
        }
        if path_owned == "/decision-changes" && method_owned == "POST" {
            return Ok((
                decision_changes(db, &who, &body_owned, state.timing, &state.notice).await?,
                vec![],
            ));
        }
        Err(Problem::not_found("not_found"))
    })
    .await?;

    if let Ok(mut guard) = logout_revoked.lock()
        && let Some((owner_id, digest)) = guard.take()
    {
        state.events.revoke_session(owner_id, digest);
    }

    Ok(json_response(200, Some(data), &cookies, &[], None))
}

pub fn router_tcp(state: Arc<AppState>) -> Router {
    Router::new()
        .fallback(
            |State(st): State<Arc<AppState>>,
             ConnectInfo(addr): ConnectInfo<std::net::SocketAddr>,
             req: Request<Body>| async move {
                let pathname = req.uri().path().to_string();
                let origin = st.origin.clone();
                tokio::time::timeout(
                    Duration::from_secs(20),
                    dispatch(st, PeerKind::Tcp(addr.ip().to_string()), req),
                )
                .await
                .unwrap_or_else(|_| {
                    let mut resp = problem_response(Problem::new(503, "temporarily_unavailable"));
                    apply_defense_headers(resp.headers_mut(), &pathname, &origin);
                    resp
                })
            },
        )
        .with_state(state)
}

pub fn router_tunnel(state: Arc<AppState>) -> Router {
    Router::new()
        .fallback(
            |State(st): State<Arc<AppState>>, req: Request<Body>| async move {
                let pathname = req.uri().path().to_string();
                let origin = st.origin.clone();
                tokio::time::timeout(
                    Duration::from_secs(20),
                    dispatch(st, PeerKind::TunnelUnix, req),
                )
                .await
                .unwrap_or_else(|_| {
                    let mut resp = problem_response(Problem::new(503, "temporarily_unavailable"));
                    apply_defense_headers(resp.headers_mut(), &pathname, &origin);
                    resp
                })
            },
        )
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defense_headers_apply_hsts_only_on_https_and_split_corp_by_route() {
        // HTML response on HTTPS -> HSTS, COOP same-origin, CORP same-origin, preserves Referrer-Policy
        let mut html_https = HeaderMap::new();
        html_https.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        html_https.insert(
            header::REFERRER_POLICY,
            HeaderValue::from_static("same-origin"),
        );
        apply_defense_headers(
            &mut html_https,
            "/oauth/authorize",
            "https://pocketvegas.dev",
        );
        assert_eq!(html_https.get(header::X_FRAME_OPTIONS).unwrap(), "DENY");
        assert_eq!(
            html_https.get("permissions-policy").unwrap(),
            PERMISSIONS_POLICY
        );
        assert_eq!(
            html_https.get(header::STRICT_TRANSPORT_SECURITY).unwrap(),
            HSTS_VALUE
        );
        assert_eq!(
            html_https.get("cross-origin-opener-policy").unwrap(),
            "same-origin"
        );
        assert_eq!(
            html_https.get("cross-origin-resource-policy").unwrap(),
            "same-origin"
        );
        assert_eq!(
            html_https.get(header::REFERRER_POLICY).unwrap(),
            "same-origin"
        );

        // JSON API response on HTTP -> no HSTS, no COOP, CORP same-origin
        let mut api_http = HeaderMap::new();
        api_http.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        apply_defense_headers(&mut api_http, "/api/v1/health", "http://127.0.0.1:4410");
        assert_eq!(api_http.get(header::X_FRAME_OPTIONS).unwrap(), "DENY");
        assert!(api_http.get(header::STRICT_TRANSPORT_SECURITY).is_none());
        assert!(api_http.get("cross-origin-opener-policy").is_none());
        assert_eq!(
            api_http.get("cross-origin-resource-policy").unwrap(),
            "same-origin"
        );

        // Cross-origin shareable/OAuth/MCP endpoints -> CORP cross-origin
        for path in [
            "/og-card.png",
            "/favicon.svg",
            "/favicon.ico",
            "/robots.txt",
            "/install.sh",
            "/connect/manifest.json",
            "/connect/pocketvegas",
            "/mcp",
            "/.well-known/agent-card.json",
            "/.well-known/agent.json",
            "/.well-known/security.txt",
            "/.well-known/oauth-authorization-server",
            "/.well-known/oauth-protected-resource/mcp",
            "/.well-known/oauth-protected-resource",
            "/oauth/register",
            "/oauth/token",
        ] {
            let mut h = HeaderMap::new();
            apply_defense_headers(&mut h, path, "https://pocketvegas.dev");
            assert_eq!(
                h.get("cross-origin-resource-policy").unwrap(),
                "cross-origin",
                "expected cross-origin CORP for {path}"
            );
            assert_eq!(
                h.get(header::STRICT_TRANSPORT_SECURITY).unwrap(),
                HSTS_VALUE
            );
        }
    }
}
