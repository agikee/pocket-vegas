use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;
use zeroize::Zeroizing;

use crate::error::{ConnError, Result};
use crate::intents::perform;
use crate::private_record::ensure_private_dir;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairedAudience {
    pub origin: String,
    #[serde(rename = "agentId")]
    pub agent_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentCredentialsFile {
    pub origin: String,
    #[serde(rename = "agentId")]
    pub agent_id: String,
    pub token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

#[derive(Clone)]
pub struct ApiClient {
    origin: String,
    token: Option<Arc<Zeroizing<String>>>,
    http: Client,
    paired_audience: Option<PairedAudience>,
}

pub fn validate_origin(origin: &str) -> Result<String> {
    let url = Url::parse(origin)
        .map_err(|_| ConnError::new("Use an HTTPS service or loopback development origin"))?;
    let canonical = url.origin().ascii_serialization();
    if canonical != origin {
        return Err(ConnError::new(
            "Use an HTTPS service or loopback development origin",
        ));
    }
    let scheme = url.scheme();
    let host = url.host_str().unwrap_or("");
    let ok = scheme == "https" || (scheme == "http" && matches!(host, "127.0.0.1" | "localhost"));
    if !ok {
        return Err(ConnError::new(
            "Use an HTTPS service or loopback development origin",
        ));
    }
    Ok(canonical)
}

fn validate_route(path: &str) -> Result<()> {
    if !path.starts_with('/') || path.starts_with("//") || path.contains("..") {
        return Err(ConnError::new("Invalid API route"));
    }
    let ok = path.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(
                b,
                b'/' | b'?' | b'=' | b'_' | b'&' | b':' | b'.' | b'%' | b'+' | b'-'
            )
    });
    if !ok {
        return Err(ConnError::new("Invalid API route"));
    }
    Ok(())
}

impl ApiClient {
    pub fn new(origin: &str, token: Option<String>) -> Result<Self> {
        let canonical = validate_origin(origin)?;
        let http = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(8))
            .build()
            .map_err(|e| ConnError::new(e.to_string()))?;
        Ok(Self {
            origin: canonical,
            token: token.map(|t| Arc::new(Zeroizing::new(t))),
            http,
            paired_audience: None,
        })
    }

    pub fn with_audience(mut self, audience: PairedAudience) -> Self {
        self.paired_audience = Some(audience);
        self
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn paired_audience(&self) -> Option<&PairedAudience> {
        self.paired_audience.as_ref()
    }

    pub async fn call(&self, path: &str, method: &str, body: Option<&Value>) -> Result<Value> {
        validate_route(path)?;
        let url = format!("{}/api/v1{path}", self.origin);
        let req_method = reqwest::Method::from_bytes(method.as_bytes())
            .map_err(|_| ConnError::new("Invalid HTTP method"))?;
        let mut builder = self.http.request(req_method, &url);
        if let Some(tok) = &self.token {
            builder = builder.header("Authorization", format!("Bearer {}", tok.as_str()));
        }
        if let Some(b) = body {
            builder = builder.header("Content-Type", "application/json").json(b);
        }
        let resp = builder
            .send()
            .await
            .map_err(|e| ConnError::new(e.to_string()))?;
        let status = resp.status().as_u16();
        let result: Value = resp
            .json()
            .await
            .map_err(|e| ConnError::new(e.to_string()))?;
        if !(200..300).contains(&status) {
            let msg = result
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("request_failed")
                .to_string();
            return Err(ConnError::with_status(status, msg));
        }
        Ok(result)
    }

    pub async fn get(&self, path: &str) -> Result<Value> {
        self.call(path, "GET", None).await
    }

    pub async fn post(&self, path: &str, body: &Value) -> Result<Value> {
        self.call(path, "POST", Some(body)).await
    }

    pub async fn put(&self, path: &str, body: &Value) -> Result<Value> {
        self.call(path, "PUT", Some(body)).await
    }

    pub async fn delete(&self, path: &str, body: &Value) -> Result<Value> {
        self.call(path, "DELETE", Some(body)).await
    }
}

#[derive(Debug, Clone)]
pub struct LinkedAgent {
    pub name: String,
    pub id: String,
}

pub async fn link_device(
    origin: &str,
    code: &str,
    file: &Path,
    expected_agent_id: Option<&str>,
    expected_host: Option<&str>,
) -> Result<LinkedAgent> {
    if let Some(parent) = file.parent() {
        ensure_private_dir(parent)?;
    }
    let mut out = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(file)?;

    let res = async {
        let client = ApiClient::new(origin, None)?;
        let mut payload = serde_json::Map::new();
        payload.insert("code".into(), Value::String(code.to_string()));
        if let Some(aid) = expected_agent_id {
            payload.insert("agentId".into(), Value::String(aid.to_string()));
        }
        if let Some(h) = expected_host {
            payload.insert("host".into(), Value::String(h.to_string()));
        }
        let pair = client.post("/pair", &Value::Object(payload)).await?;
        let agent_id = pair["agent"]["id"]
            .as_str()
            .ok_or_else(|| ConnError::new("Invalid pair response"))?
            .to_string();
        let name = pair["agent"]["name"]
            .as_str()
            .ok_or_else(|| ConnError::new("Invalid pair response"))?
            .to_string();
        let token = pair["token"]
            .as_str()
            .ok_or_else(|| ConnError::new("Invalid pair response"))?
            .to_string();

        let host = pair["agent"]["host"]
            .as_str()
            .or(expected_host)
            .map(str::to_string);
        let record = AgentCredentialsFile {
            origin: origin.to_string(),
            agent_id: agent_id.clone(),
            token,
            host,
        };
        let line = format!("{}\n", serde_json::to_string(&record)?);
        out.write_all(line.as_bytes())?;
        out.sync_all()?;
        Ok(LinkedAgent { name, id: agent_id })
    }
    .await;

    drop(out);
    if res.is_err() {
        let _ = fs::remove_file(file);
    }
    res
}

pub fn read_agent_credentials(file: &Path) -> Result<AgentCredentialsFile> {
    let meta = fs::metadata(file)?;
    if meta.mode() & 0o077 != 0 {
        return Err(ConnError::new(
            "Agent credential file must be private (chmod 600)",
        ));
    }
    let raw = fs::read_to_string(file)?;
    let creds: AgentCredentialsFile = serde_json::from_str(&raw)?;
    Ok(creds)
}

pub fn agent_api(file: &Path) -> Result<ApiClient> {
    let creds = read_agent_credentials(file)?;
    let audience = PairedAudience {
        origin: creds.origin.clone(),
        agent_id: creds.agent_id,
    };
    Ok(ApiClient::new(&creds.origin, Some(creds.token))?.with_audience(audience))
}

pub async fn poll_inbox(api: &ApiClient) -> Result<usize> {
    let jobs_val = api.get("/connector/inbox").await?;
    let jobs = jobs_val
        .as_array()
        .ok_or_else(|| ConnError::new("Invalid inbox response"))?;
    let mut completed = 0usize;
    for job in jobs {
        let Some(job_id) = job.get("id").and_then(Value::as_str) else {
            continue;
        };
        let intent = &job["intent"];
        let mut outcome = "done";
        let mut reference: Option<String> = None;
        match perform(api, intent).await {
            Ok(result) => {
                reference = result
                    .get("request")
                    .and_then(|r| r.get("id"))
                    .and_then(Value::as_str)
                    .or_else(|| {
                        result
                            .get("receipt")
                            .and_then(|r| r.get("id"))
                            .and_then(Value::as_str)
                    })
                    .map(str::to_string);
            }
            Err(err) => match err.status {
                None | Some(429) => continue,
                Some(s) if s >= 500 => continue,
                Some(409) => outcome = "conflict",
                Some(403) => outcome = "denied",
                Some(_) => outcome = "unavailable",
            },
        }
        api.put(
            &format!("/connector/inbox/{job_id}"),
            &json!({ "outcome": outcome, "reference": reference }),
        )
        .await?;
        completed += 1;
    }
    Ok(completed)
}
