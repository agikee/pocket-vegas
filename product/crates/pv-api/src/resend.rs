use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use pv_core::input::is_valid_strict_email;
use reqwest::Client;
use serde_json::{Value, json};
use zeroize::Zeroizing;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MailOutcome {
    Accepted,
    Rejected,
    Uncertain,
}

#[derive(Debug, Clone)]
pub struct MailMessage {
    pub to: String,
    pub subject: String,
    pub text: String,
    pub idempotency_key: String,
}

pub type MailFuture<'a> = Pin<Box<dyn Future<Output = MailOutcome> + Send + 'a>>;

pub trait Mailer: Send + Sync {
    fn send<'a>(&'a self, msg: &'a MailMessage) -> MailFuture<'a>;
}

pub struct ResendMailer {
    api_key: Zeroizing<String>,
    from: String,
    endpoint: String,
    client: Client,
}

impl ResendMailer {
    pub fn new(
        api_key: Option<&str>,
        from: Option<&str>,
        endpoint: Option<String>,
    ) -> Option<Self> {
        let key = api_key?.trim();
        let from_addr = from?.trim();
        if key.is_empty() || !is_valid_strict_email(from_addr) {
            return None;
        }
        let client = Client::builder()
            .timeout(Duration::from_millis(3500))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?;
        Some(Self {
            api_key: Zeroizing::new(key.to_string()),
            from: from_addr.to_string(),
            endpoint: endpoint.unwrap_or_else(|| "https://api.resend.com/emails".to_string()),
            client,
        })
    }
}

impl Mailer for ResendMailer {
    fn send<'a>(&'a self, msg: &'a MailMessage) -> MailFuture<'a> {
        Box::pin(async move {
            let body = json!({
                "from": format!("PocketVegas <{}>", self.from),
                "to": [msg.to],
                "subject": msg.subject,
                "text": msg.text,
            });
            for attempt in 0..2 {
                let res = self
                    .client
                    .post(&self.endpoint)
                    .header("Authorization", format!("Bearer {}", self.api_key.as_str()))
                    .header("Idempotency-Key", &msg.idempotency_key)
                    .json(&body)
                    .send()
                    .await;
                if let Ok(resp) = res {
                    let status = resp.status().as_u16();
                    if resp.status().is_success() {
                        if let Ok(v) = resp.json::<Value>().await
                            && v.get("id").and_then(Value::as_str).is_some()
                        {
                            return MailOutcome::Accepted;
                        }
                    } else if status == 429 || status == 409 {
                        return MailOutcome::Uncertain;
                    } else if (400..500).contains(&status) && status != 408 {
                        return if attempt == 0 {
                            MailOutcome::Rejected
                        } else {
                            MailOutcome::Uncertain
                        };
                    }
                }
            }
            MailOutcome::Uncertain
        })
    }
}
