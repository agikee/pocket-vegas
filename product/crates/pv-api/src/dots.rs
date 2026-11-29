use std::time::{Duration, Instant};

use pv_core::error::{Problem, Result, ensure};
use reqwest::Client;
use serde_json::Value;
use tokio::sync::Mutex;
use url::Url;

pub const CHATGPT_CLIENT: &str = "https://chatgpt.com/oauth/client.json";
pub const CHATGPT_CALLBACK: &str = "https://chatgpt.com/connector_platform_oauth_redirect";

pub fn shared_plugin_link(value: Option<&str>) -> Result<Option<String>> {
    let Some(v) = value.filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let parsed = Url::parse(v).map_err(|_| Problem::new(500, "invalid_dots_plugin_url"))?;
    ensure(
        parsed.scheme() == "https"
            && parsed.origin().ascii_serialization() == "https://chatgpt.com"
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.path() != "/",
        500,
        "invalid_dots_plugin_url",
    )?;
    Ok(Some(parsed.to_string()))
}

pub struct DotsClientRegistry {
    metadata_url: String,
    client: Client,
    valid_until: Mutex<Option<Instant>>,
}

impl Default for DotsClientRegistry {
    fn default() -> Self {
        Self::new(None)
    }
}

impl DotsClientRegistry {
    pub fn new(metadata_url: Option<String>) -> Self {
        let client = Client::builder()
            .timeout(Duration::from_secs(4))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("reqwest client");
        Self {
            metadata_url: metadata_url.unwrap_or_else(|| CHATGPT_CLIENT.to_string()),
            client,
            valid_until: Mutex::new(None),
        }
    }

    pub async fn validate(&self, client_id: &str) -> Result<()> {
        if client_id == "pocketvegas-dots" {
            return Ok(());
        }
        ensure(client_id == CHATGPT_CLIENT, 400, "invalid_client")?;
        let mut guard = self.valid_until.lock().await;
        if let Some(until) = *guard
            && Instant::now() < until
        {
            return Ok(());
        }
        let resp = self
            .client
            .get(&self.metadata_url)
            .send()
            .await
            .map_err(|_| Problem::new(503, "dots_metadata_unavailable"))?;
        ensure(resp.status().is_success(), 503, "dots_metadata_unavailable")?;
        let cache = resp
            .headers()
            .get(http::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let doc: Value = resp
            .json()
            .await
            .map_err(|_| Problem::new(503, "dots_metadata_unavailable"))?;

        let methods_ok = if let Some(arr) = doc
            .get("token_endpoint_auth_methods_supported")
            .and_then(Value::as_array)
        {
            arr.iter().any(|v| v.as_str() == Some("none"))
        } else {
            doc.get("token_endpoint_auth_method")
                .and_then(Value::as_str)
                == Some("none")
        };
        let redirects_ok = doc
            .get("redirect_uris")
            .and_then(Value::as_array)
            .is_some_and(|a| a.iter().any(|v| v.as_str() == Some(CHATGPT_CALLBACK)));
        let grants_ok = doc
            .get("grant_types")
            .and_then(Value::as_array)
            .is_some_and(|a| a.iter().any(|v| v.as_str() == Some("authorization_code")));
        let responses_ok = doc
            .get("response_types")
            .and_then(Value::as_array)
            .is_some_and(|a| a.iter().any(|v| v.as_str() == Some("code")));

        ensure(
            doc.get("client_id").and_then(Value::as_str) == Some(CHATGPT_CLIENT)
                && redirects_ok
                && methods_ok
                && grants_ok
                && responses_ok,
            400,
            "invalid_client",
        )?;

        if !cache.contains("no-store") && !cache.contains("no-cache") {
            let age = cache
                .split(',')
                .find_map(|part| part.trim().strip_prefix("max-age="))
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0)
                .min(300);
            if age > 0 {
                *guard = Some(Instant::now() + Duration::from_secs(age));
            }
        }
        Ok(())
    }
}
