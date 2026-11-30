use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64};

use deadpool_postgres::Pool;
use pv_core::model_provider::{ModelProvider, Notice};
use pv_core::types::ReleaseTiming;
use tokio::sync::Semaphore;
use url::Url;

use crate::dots::DotsClientRegistry;
use crate::email_verification::EmailVerificationConfig;
use crate::events::OwnerEventHub;
use crate::google_login::GoogleProvider;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppMode {
    Full,
    Onboarding,
}

impl AppMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Onboarding => "onboarding",
        }
    }
}

pub struct AppState {
    pub pool: Pool,
    pub origin: String,
    pub origin_host: String,
    pub mode: AppMode,
    pub invitation_required: bool,
    pub model_provider: ModelProvider,
    pub notice: Notice,
    pub timing: ReleaseTiming,
    pub dots_plugin_url: Option<String>,
    pub dots_registry: Arc<DotsClientRegistry>,
    pub google: Option<Arc<GoogleProvider>>,
    pub email: Option<Arc<EmailVerificationConfig>>,
    pub operator_token: Option<String>,
    pub hash_semaphore: Arc<Semaphore>,
    pub previous_readiness: AtomicBool,
    pub had_readiness_sample: AtomicBool,
    pub next_login_prune_ms: AtomicU64,
    pub product_root: PathBuf,
    pub connect_dir: PathBuf,
    pub web_dir: PathBuf,
    pub events: OwnerEventHub,
}

impl AppState {
    pub fn validate_origin(origin: &str) -> Result<Url, String> {
        let site = Url::parse(origin).map_err(|_| "invalid_public_origin".to_string())?;
        let computed = site.origin().ascii_serialization();
        let host = site.host_str().unwrap_or("");
        let valid_scheme = site.scheme() == "https"
            || (site.scheme() == "http" && matches!(host, "localhost" | "127.0.0.1" | "[::1]"));
        if computed != origin || !valid_scheme {
            return Err("invalid_public_origin".to_string());
        }
        Ok(site)
    }

    pub fn host_header_for_url(site: &Url) -> String {
        match site.port() {
            Some(p) => format!("{}:{}", site.host_str().unwrap_or(""), p),
            None => site.host_str().unwrap_or("").to_string(),
        }
    }
}
