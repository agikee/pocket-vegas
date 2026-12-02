use std::collections::HashMap;
use std::time::{Duration, Instant};

use deadpool_postgres::Pool;
use http::HeaderMap;
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header, jwk::JwkSet};
use pv_core::crypto::{digest_hex, random_token, sha256_b64url};
use pv_core::error::{Problem, Result, ensure};
use pv_core::input::{choice, fields, is_token43, is_valid_email};
use pv_db::{map_db_err, pg_constraint, transaction};
use reqwest::Client;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::RwLock;
use tokio_postgres::Client as PgClient;
use url::Url;
use zeroize::Zeroizing;

use crate::admission::use_invitation;
use crate::auth::{
    check_password_bounded, create_owner, extract_cookie, owner_session, parse_signup_details,
    throttle_pool,
};
use crate::state::AppState;

const CALLBACK_ROUTE: &str = "/api/v1/auth/google/callback";
const FLOW_SECONDS: u64 = 600;

fn flow_cookie_name(origin: &str) -> &'static str {
    if origin.starts_with("https:") {
        "__Host-pv-google"
    } else {
        "pv_google_dev"
    }
}

fn flow_cookie(origin: &str, secret: &str) -> String {
    let max_age = if secret.is_empty() { 0 } else { FLOW_SECONDS };
    let secure = if origin.starts_with("https:") {
        "; Secure"
    } else {
        ""
    };
    format!(
        "{}={}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}{}",
        flow_cookie_name(origin),
        secret,
        max_age,
        secure
    )
}

fn browser_secret(headers: &HeaderMap, origin: &str) -> Option<String> {
    extract_cookie(headers, flow_cookie_name(origin)).filter(|s| is_token43(s))
}

#[derive(Debug, Clone)]
pub struct GoogleIdentity {
    pub subject: String,
    pub email: String,
    pub name: String,
}

#[derive(Debug, Deserialize)]
struct GoogleClaims {
    sub: String,
    nonce: String,
    email: String,
    email_verified: bool,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    azp: Option<String>,
    #[serde(default)]
    aud: Value,
    iat: i64,
    exp: i64,
}

pub struct GoogleProvider {
    pub client_id: String,
    client_secret: Zeroizing<String>,
    token_url: String,
    jwks_url: String,
    client: Client,
    cached_jwks: RwLock<Option<(JwkSet, Instant)>>,
}

impl GoogleProvider {
    pub fn new(
        client_id: Option<&str>,
        client_secret: Option<&str>,
        token_url: Option<String>,
        jwks_url: Option<String>,
    ) -> Option<Self> {
        let cid = client_id?.trim();
        let csec = client_secret?.trim();
        if cid.is_empty() || csec.is_empty() {
            return None;
        }
        let client = Client::builder()
            .timeout(Duration::from_secs(8))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?;
        Some(Self {
            client_id: cid.to_string(),
            client_secret: Zeroizing::new(csec.to_string()),
            token_url: token_url.unwrap_or_else(|| "https://oauth2.googleapis.com/token".into()),
            jwks_url: jwks_url
                .unwrap_or_else(|| "https://www.googleapis.com/oauth2/v3/certs".into()),
            client,
            cached_jwks: RwLock::new(None),
        })
    }

    pub fn authorize_url(&self, origin: &str, secret: &str) -> String {
        let mut url = Url::parse("https://accounts.google.com/o/oauth2/v2/auth").unwrap();
        let state = sha256_b64url(&format!("state:{secret}"));
        let nonce = sha256_b64url(&format!("nonce:{secret}"));
        let verifier = sha256_b64url(&format!("verifier:{secret}"));
        let challenge = sha256_b64url(&verifier);
        url.query_pairs_mut()
            .append_pair("client_id", &self.client_id)
            .append_pair("redirect_uri", &format!("{origin}{CALLBACK_ROUTE}"))
            .append_pair("response_type", "code")
            .append_pair("scope", "openid email profile")
            .append_pair("state", &state)
            .append_pair("nonce", &nonce)
            .append_pair("code_challenge", &challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("prompt", "select_account");
        url.to_string()
    }

    async fn fetch_jwks(&self, force: bool) -> Result<JwkSet> {
        if !force
            && let Some((set, until)) = self.cached_jwks.read().await.as_ref()
            && Instant::now() < *until
        {
            return Ok(set.clone());
        }
        let resp = self
            .client
            .get(&self.jwks_url)
            .send()
            .await
            .map_err(|_| Problem::unauthorized("google_failed"))?;
        ensure(resp.status().is_success(), 401, "google_failed")?;
        let set: JwkSet = resp
            .json()
            .await
            .map_err(|_| Problem::unauthorized("google_failed"))?;
        *self.cached_jwks.write().await =
            Some((set.clone(), Instant::now() + Duration::from_secs(300)));
        Ok(set)
    }

    pub async fn exchange_identity(
        &self,
        origin: &str,
        secret: &str,
        code: &str,
    ) -> Result<GoogleIdentity> {
        let verifier = sha256_b64url(&format!("verifier:{secret}"));
        let redirect_uri = format!("{origin}{CALLBACK_ROUTE}");
        let mut form = HashMap::new();
        form.insert("grant_type", "authorization_code");
        form.insert("client_id", self.client_id.as_str());
        form.insert("client_secret", self.client_secret.as_str());
        form.insert("code", code);
        form.insert("redirect_uri", redirect_uri.as_str());
        form.insert("code_verifier", verifier.as_str());

        let resp = self
            .client
            .post(&self.token_url)
            .form(&form)
            .send()
            .await
            .map_err(|_| Problem::unauthorized("google_failed"))?;
        ensure(resp.status().is_success(), 401, "google_failed")?;
        let body: Value = resp
            .json()
            .await
            .map_err(|_| Problem::unauthorized("google_failed"))?;
        let id_token = body
            .get("id_token")
            .and_then(Value::as_str)
            .ok_or_else(|| Problem::unauthorized("google_failed"))?;

        let header = decode_header(id_token).map_err(|_| Problem::unauthorized("google_failed"))?;
        ensure(header.alg == Algorithm::RS256, 401, "google_failed")?;
        let kid = header.kid.as_deref();

        let mut jwks = self.fetch_jwks(false).await?;
        let jwk = match kid.and_then(|k| jwks.find(k)) {
            Some(j) => j.clone(),
            None => {
                jwks = self.fetch_jwks(true).await?;
                kid.and_then(|k| jwks.find(k))
                    .or_else(|| jwks.keys.first())
                    .cloned()
                    .ok_or_else(|| Problem::unauthorized("google_failed"))?
            }
        };
        let dec_key =
            DecodingKey::from_jwk(&jwk).map_err(|_| Problem::unauthorized("google_failed"))?;

        let mut validation = Validation::new(Algorithm::RS256);
        validation.leeway = 5;
        validation.set_audience(&[self.client_id.as_str()]);
        validation.set_issuer(&["https://accounts.google.com", "accounts.google.com"]);
        validation.set_required_spec_claims(&["exp", "iat", "sub"]);

        let data = decode::<GoogleClaims>(id_token, &dec_key, &validation)
            .map_err(|_| Problem::unauthorized("google_failed"))?;
        let c = data.claims;

        let now = chrono::Utc::now().timestamp();
        ensure(
            c.iat <= now + 5 && now - c.iat <= 605 && c.exp > now - 5,
            401,
            "google_failed",
        )?;
        let expected_nonce = sha256_b64url(&format!("nonce:{secret}"));
        let multi_aud = c.aud.as_array().is_some_and(|a| a.len() > 1);
        ensure(
            c.nonce == expected_nonce
                && c.azp.as_deref().is_none_or(|a| a == self.client_id)
                && (!multi_aud || c.azp.as_deref() == Some(self.client_id.as_str())),
            401,
            "google_failed",
        )?;
        ensure(
            !c.sub.is_empty() && c.sub.len() <= 255 && c.email_verified && is_valid_email(&c.email),
            401,
            "google_failed",
        )?;
        let name = c.name.unwrap_or_default().trim().chars().take(70).collect();
        Ok(GoogleIdentity {
            subject: c.sub,
            email: c.email.to_ascii_lowercase(),
            name,
        })
    }
}

async fn insert_flow(
    db: &PgClient,
    origin: &str,
    entry: &str,
    destination: &str,
    identity: Option<&GoogleIdentity>,
) -> Result<(String, String)> {
    let secret = random_token();
    let hash = digest_hex(&secret);
    let subj = identity.map(|i| i.subject.as_str());
    let email = identity.map(|i| i.email.as_str());
    let name = identity.map(|i| i.name.as_str());
    db.execute(
        "INSERT INTO pv.google_auth_flows(digest,entry,destination,subject,email,display_name) \
         VALUES($1,$2,$3,$4,$5,$6)",
        &[&hash, &entry, &destination, &subj, &email, &name],
    )
    .await
    .map_err(map_db_err)?;
    Ok((secret.clone(), flow_cookie(origin, &secret)))
}

pub async fn google_callback(
    state: &AppState,
    headers: &HeaderMap,
    query: &HashMap<String, String>,
) -> (String, Vec<String>) {
    let secret = browser_secret(headers, &state.origin);
    let Some(provider) = state.google.as_ref() else {
        return ("/#login/google-expired".to_string(), vec![]);
    };
    let Some(secret) = secret else {
        return ("/#login/google-expired".to_string(), vec![]);
    };
    if query.get("state").map(String::as_str)
        != Some(sha256_b64url(&format!("state:{secret}")).as_str())
    {
        return ("/#login/google-expired".to_string(), vec![]);
    }
    let hash = digest_hex(&secret);
    let Ok(pool_db) = state.pool.get().await else {
        return ("/#login/google-failed".to_string(), vec![]);
    };
    let flow = pool_db
        .query_opt(
            "DELETE FROM pv.google_auth_flows WHERE digest=$1 AND subject IS NULL \
             AND expires_at>clock_timestamp() RETURNING entry, destination",
            &[&hash],
        )
        .await
        .ok()
        .flatten();
    drop(pool_db);
    let Some(flow) = flow else {
        return ("/#login/google-expired".to_string(), vec![]);
    };
    let entry: String = flow.get("entry");
    let destination: String = flow.get("destination");
    let clear = flow_cookie(&state.origin, "");

    if query.get("error").map(String::as_str) == Some("access_denied") {
        return (format!("/#{entry}/google-cancelled"), vec![clear]);
    }
    let Some(code) = query
        .get("code")
        .filter(|c| !c.is_empty() && c.len() <= 4096)
    else {
        return (format!("/#{entry}/google-failed"), vec![clear]);
    };

    let identity = match provider
        .exchange_identity(&state.origin, &secret, code)
        .await
    {
        Ok(id) => id,
        Err(_) => return (format!("/#{entry}/google-failed"), vec![clear]),
    };

    let entry_c = entry.clone();
    let dest_c = destination.clone();
    let clear_c = clear.clone();
    let res = transaction(&state.pool, async |db| {
        let owner = db
            .query_opt(
                "SELECT * FROM pv.owners WHERE google_subject=$1",
                &[&identity.subject],
            )
            .await
            .map_err(map_db_err)?;
        if let Some(o) = owner {
            let (_, sess_cookie) = owner_session(db, &o, &state.origin, &state.notice).await?;
            return Ok((format!("/#{dest_c}"), vec![sess_cookie, clear_c]));
        }
        let (_, pending_cookie) =
            insert_flow(db, &state.origin, &entry_c, &dest_c, Some(&identity)).await?;
        Ok(("/#signup/google".to_string(), vec![pending_cookie]))
    })
    .await;

    match res {
        Ok(pair) => pair,
        Err(_) => (format!("/#{entry}/google-failed"), vec![clear]),
    }
}

pub async fn google_entry(
    state: &AppState,
    method: &str,
    path: &str,
    headers: &HeaderMap,
    body: &Value,
    remote: &str,
    invite_hash: Option<&str>,
) -> Result<(Value, Vec<String>)> {
    let provider = state
        .google
        .as_ref()
        .ok_or_else(|| Problem::not_found("google_unavailable"))?;

    if path == "/auth/google/start" && method == "POST" {
        let obj = fields(body, &["entry", "destination"], &[])?;
        let entry_mode = choice(obj.get("entry"), &["login", "signup"])?;
        let dest = choice(
            obj.get("destination"),
            &[
                "desk",
                "agents/link",
                "agents/link/dots",
                "agents/link/remote-mcp",
            ],
        )?;
        let k = format!("google-start:{remote}");
        throttle_pool(&state.pool, &[(&k, 120)]).await?;
        let db = state
            .pool
            .get()
            .await
            .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
        db.execute(
            "DELETE FROM pv.google_auth_flows WHERE digest IN \
             (SELECT digest FROM pv.google_auth_flows WHERE expires_at<=now() ORDER BY expires_at LIMIT 64)",
            &[],
        )
        .await
        .map_err(map_db_err)?;
        let (secret, cookie) = insert_flow(&db, &state.origin, entry_mode, dest, None).await?;
        return Ok((
            json!({ "url": provider.authorize_url(&state.origin, &secret) }),
            vec![cookie],
        ));
    }

    let secret = browser_secret(headers, &state.origin)
        .ok_or_else(|| Problem::new(410, "google_expired"))?;
    let hash = digest_hex(&secret);
    let pool_db = state
        .pool
        .get()
        .await
        .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
    let pending = pool_db
        .query_opt(
            "SELECT subject, email, display_name, destination FROM pv.google_auth_flows \
             WHERE digest=$1 AND subject IS NOT NULL AND expires_at>clock_timestamp()",
            &[&hash],
        )
        .await
        .map_err(map_db_err)?
        .ok_or_else(|| Problem::new(410, "google_expired"))?;
    let p_subject: String = pending.get("subject");
    let p_email: String = pending.get("email");
    let p_name: String = pending.get("display_name");
    let p_dest: String = pending.get("destination");
    let draft_id = sha256_b64url(&format!("draft:{secret}"));

    let existing_owner = pool_db
        .query_opt(
            "SELECT id, password_hash, google_subject FROM pv.owners WHERE email=$1",
            &[&p_email],
        )
        .await
        .map_err(map_db_err)?;
    drop(pool_db);

    if path == "/auth/google/pending" && method == "GET" {
        if let Some(ref o) = existing_owner {
            let gs: Option<String> = o.get("google_subject");
            ensure(
                gs.is_none() || gs.as_deref() == Some(p_subject.as_str()),
                409,
                "google_link_conflict",
            )?;
        }
        return Ok((
            json!({
                "email": p_email,
                "name": p_name,
                "link": existing_owner.is_some(),
                "destination": p_dest,
                "draftId": draft_id,
            }),
            vec![],
        ));
    }

    ensure(
        method == "POST" && matches!(path, "/auth/google/link" | "/auth/google/signup"),
        404,
        "not_found",
    )?;
    ensure(
        body.get("draftId").and_then(Value::as_str) == Some(draft_id.as_str()),
        409,
        "google_account_changed",
    )?;

    let details = if path == "/auth/google/link" {
        let obj = fields(body, &["password", "draftId"], &[])?;
        let ip_k = format!("ip:{remote}");
        let em_k = format!("email:{p_email}");
        throttle_pool(&state.pool, &[(&ip_k, 120), (&em_k, 30)]).await?;
        let stored_hash = existing_owner
            .as_ref()
            .and_then(|r| r.get::<_, Option<String>>("password_hash"));
        let pw = obj
            .get("password")
            .and_then(Value::as_str)
            .ok_or_else(Problem::invalid_input)?
            .to_string();
        check_password_bounded(&state.hash_semaphore, stored_hash, pw).await?;
        None
    } else {
        fields(
            body,
            &[
                "name",
                "handle",
                "termsVersion",
                "privacyVersion",
                "agreementAccepted",
                "consentVersion",
                "consentAllowed",
                "draftId",
            ],
            &[],
        )?;
        Some(parse_signup_details(body, &state.notice)?)
    };

    let existing_id = existing_owner
        .as_ref()
        .map(|r| r.get::<_, uuid::Uuid>("id"));
    let existing_hash = existing_owner
        .as_ref()
        .and_then(|r| r.get::<_, Option<String>>("password_hash"));
    let inv_opt = invite_hash.map(str::to_string);
    let dest_out = p_dest.clone();

    let sess_cookie = transaction(&state.pool, async |db| {
        let consumed = db
            .query_opt(
                "DELETE FROM pv.google_auth_flows WHERE digest=$1 AND subject IS NOT NULL \
                 AND expires_at>clock_timestamp() RETURNING digest",
                &[&hash],
            )
            .await
            .map_err(map_db_err)?;
        ensure(consumed.is_some(), 410, "google_expired")?;

        let account = if let Some(ref det) = details {
            if let Some(ref ih) = inv_opt {
                use_invitation(db, ih, &p_email, true).await?;
            }
            create_owner(
                db,
                det,
                &p_email,
                None,
                Some(&p_subject),
                false,
                &state.notice,
            )
            .await?
        } else {
            let oid = existing_id.ok_or_else(|| Problem::conflict("google_link_conflict"))?;
            let ph = existing_hash.ok_or_else(|| Problem::conflict("google_link_conflict"))?;
            db.query_opt(
                "UPDATE pv.owners SET google_subject=$1 WHERE id=$2 AND password_hash=$3 \
                 AND (google_subject IS NULL OR google_subject=$1) RETURNING *",
                &[&p_subject, &oid, &ph],
            )
            .await
            .map_err(|err| {
                if let Some(("23505", _)) = pg_constraint(&err) {
                    return Problem::conflict("google_link_conflict");
                }
                map_db_err(err)
            })?
            .ok_or_else(|| Problem::conflict("google_link_conflict"))?
        };
        let (_, cookie) = owner_session(db, &account, &state.origin, &state.notice).await?;
        Ok(cookie)
    })
    .await?;

    Ok((
        json!({ "destination": dest_out }),
        vec![sess_cookie, flow_cookie(&state.origin, "")],
    ))
}

pub fn check_google_pool(_pool: &Pool) {}
