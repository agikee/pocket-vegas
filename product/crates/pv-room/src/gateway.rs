use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use pv_core::model_provider::{ModelProvider, ModelProviderId};
use pv_core::room_policy::{ModelTurnMessage, ROOM_MAX_REPLY_CHARS, truncate_chars};
use reqwest::Client;
use serde_json::{Value, json};
use zeroize::Zeroizing;

pub type GatewayFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Zeroizing<String>, String>> + Send + 'a>>;

pub trait ModelGateway: Send + Sync {
    fn is_external_model(&self) -> bool;
    fn dispatch<'a>(&'a self, input: &'a [ModelTurnMessage; 2]) -> GatewayFuture<'a>;
}

pub struct HttpModelGateway {
    provider: ModelProvider,
    api_key: Option<Zeroizing<String>>,
    endpoint_override: Option<String>,
    client: Client,
}

impl HttpModelGateway {
    pub fn new(provider: ModelProvider, api_key: Option<String>) -> Result<Self, String> {
        let client = Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {e}"))?;
        Ok(Self {
            provider,
            api_key: api_key
                .map(|k| k.trim().to_string())
                .filter(|k| !k.is_empty())
                .map(Zeroizing::new),
            endpoint_override: None,
            client,
        })
    }

    pub fn with_endpoint(mut self, url: impl Into<String>) -> Self {
        self.endpoint_override = Some(url.into());
        self
    }

    pub fn has_key(&self) -> bool {
        self.api_key.is_some()
    }

    fn endpoint(&self) -> &str {
        if let Some(u) = &self.endpoint_override {
            return u.as_str();
        }
        match self.provider.id {
            ModelProviderId::OpenAi => "https://api.openai.com/v1/responses",
            ModelProviderId::Anthropic => "https://api.anthropic.com/v1/messages",
        }
    }

    fn parse_reply(&self, body: &[u8]) -> Result<Zeroizing<String>, String> {
        let reply: Value =
            serde_json::from_slice(body).map_err(|_| "Provider reply unavailable".to_string())?;
        let texts: Vec<&str> = match self.provider.id {
            ModelProviderId::OpenAi => {
                let output = reply
                    .get("output")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "Provider reply unavailable".to_string())?;
                let mut out = Vec::new();
                for item in output {
                    if item.get("type").and_then(Value::as_str) != Some("message") {
                        continue;
                    }
                    let Some(content) = item.get("content").and_then(Value::as_array) else {
                        continue;
                    };
                    for block in content {
                        if block.get("type").and_then(Value::as_str) == Some("output_text") {
                            let text = block
                                .get("text")
                                .and_then(Value::as_str)
                                .ok_or_else(|| "Provider reply unavailable".to_string())?;
                            out.push(text);
                        }
                    }
                }
                out
            }
            ModelProviderId::Anthropic => {
                if reply.get("type").and_then(Value::as_str) != Some("message")
                    || reply.get("role").and_then(Value::as_str) != Some("assistant")
                    || reply.get("stop_reason").and_then(Value::as_str) != Some("end_turn")
                {
                    return Err("Incomplete provider turn".to_string());
                }
                let content = reply
                    .get("content")
                    .and_then(Value::as_array)
                    .ok_or_else(|| "Provider reply unavailable".to_string())?;
                let mut out = Vec::new();
                for block in content {
                    if block.get("type").and_then(Value::as_str) == Some("text") {
                        let text = block
                            .get("text")
                            .and_then(Value::as_str)
                            .ok_or_else(|| "Provider reply unavailable".to_string())?;
                        out.push(text);
                    }
                }
                out
            }
        };
        if texts.is_empty() {
            return Err("Provider reply unavailable".to_string());
        }
        let joined = texts.join(" ");
        if joined.trim().is_empty() {
            return Err("Provider reply unavailable".to_string());
        }
        Ok(Zeroizing::new(truncate_chars(
            &joined,
            ROOM_MAX_REPLY_CHARS,
        )))
    }
}

impl ModelGateway for HttpModelGateway {
    fn is_external_model(&self) -> bool {
        true
    }

    fn dispatch<'a>(&'a self, input: &'a [ModelTurnMessage; 2]) -> GatewayFuture<'a> {
        Box::pin(async move {
            let key = self
                .api_key
                .as_ref()
                .ok_or_else(|| "Provider credential unavailable".to_string())?;
            let payload = match self.provider.id {
                ModelProviderId::OpenAi => json!({
                    "model": self.provider.model,
                    "reasoning": { "effort": "none" },
                    "store": false,
                    "max_output_tokens": 160,
                    "input": input,
                }),
                ModelProviderId::Anthropic => json!({
                    "model": self.provider.model,
                    "max_tokens": 160,
                    "thinking": { "type": "disabled" },
                    "output_config": { "effort": "low" },
                    "system": input[0].content,
                    "messages": [{ "role": input[1].role, "content": input[1].content }],
                }),
            };

            let mut req = self.client.post(self.endpoint()).json(&payload);
            match self.provider.id {
                ModelProviderId::OpenAi => {
                    req = req.header("Authorization", format!("Bearer {}", key.as_str()));
                }
                ModelProviderId::Anthropic => {
                    req = req
                        .header("x-api-key", key.as_str())
                        .header("anthropic-version", "2023-06-01");
                }
            }

            let mut resp = req
                .send()
                .await
                .map_err(|_| "Provider reply unavailable".to_string())?;
            if resp.status().as_u16() != 200 {
                return Err("Provider reply unavailable".to_string());
            }

            let mut buf = Zeroizing::new(Vec::new());
            while let Some(chunk) = resp
                .chunk()
                .await
                .map_err(|_| "Provider reply unavailable".to_string())?
            {
                if buf.len() + chunk.len() > 128_000 {
                    return Err("Provider response exceeds limit".to_string());
                }
                buf.extend_from_slice(&chunk);
            }
            self.parse_reply(&buf)
        })
    }
}
