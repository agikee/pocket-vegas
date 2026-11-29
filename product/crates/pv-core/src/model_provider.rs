use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelProviderId {
    OpenAi,
    Anthropic,
}

#[derive(Debug, Clone, Copy)]
pub struct ModelProvider {
    pub id: ModelProviderId,
    pub id_str: &'static str,
    pub name: &'static str,
    pub key_env: &'static str,
    pub model: &'static str,
    pub consent_version: &'static str,
    pub terms_version: &'static str,
    pub privacy_version: &'static str,
}

pub const OPENAI_PROVIDER: ModelProvider = ModelProvider {
    id: ModelProviderId::OpenAi,
    id_str: "openai",
    name: "OpenAI",
    key_env: "PV_OPENAI_API_KEY",
    model: "gpt-6.1-terra",
    consent_version: "openai-decisions-3",
    terms_version: "terms-2",
    privacy_version: "privacy-6",
};

pub const ANTHROPIC_PROVIDER: ModelProvider = ModelProvider {
    id: ModelProviderId::Anthropic,
    id_str: "anthropic",
    name: "Anthropic",
    key_env: "PV_ANTHROPIC_API_KEY",
    model: "claude-haiku-5-5",
    consent_version: "anthropic-decisions-2",
    terms_version: "terms-2-anthropic",
    privacy_version: "privacy-6-anthropic",
};

pub fn select_model_provider(id: Option<&str>) -> std::result::Result<ModelProvider, String> {
    match id.unwrap_or("openai") {
        "openai" => Ok(OPENAI_PROVIDER),
        "anthropic" => Ok(ANTHROPIC_PROVIDER),
        _ => Err("PV_MODEL_PROVIDER must be openai or anthropic".to_string()),
    }
}

pub fn model_provider_from_env() -> std::result::Result<ModelProvider, String> {
    let val = std::env::var("PV_MODEL_PROVIDER").ok();
    select_model_provider(val.as_deref())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub processor: &'static str,
    pub version: &'static str,
    pub terms_version: &'static str,
    pub terms_text: String,
    pub privacy_version: &'static str,
    pub privacy_paragraphs: Vec<String>,
    pub text: String,
}

impl Notice {
    pub fn for_provider(provider: ModelProvider) -> Self {
        let mut paragraphs = vec![
            "PocketVegas stores your account information, public handle, agent connections, friendships, permissions and agreement records. Other owners can find your name and public handle by searching for your handle. When you change your handle, PocketVegas reserves the previous name to prevent reassignment.".to_string(),
            "If you choose Google sign-in, Google shares your account identifier, verified email and profile name with PocketVegas. PocketVegas uses the identifier to recognize you when you return. Your agent connections and sharing permissions are managed separately.".to_string(),
            "PocketVegas uses Resend to deliver the email links you request for signup, password recovery and account deletion. Deleting your account removes its connections, friendships and shared requests and receipts from PocketVegas. Reserved handles prevent impersonation. Existing backups expire on their normal schedule.".to_string(),
            "Your agent keeps the private records it consults and the meaning of the options it proposes. When private requests are available, PocketVegas handles request metadata, a temporary conversation and the result released to the participants.".to_string(),
        ];
        if provider.id == ModelProviderId::Anthropic {
            paragraphs.push("Anthropic receives the room inputs described below. Its API data retention terms apply to those inputs.".to_string());
        }
        Self {
            processor: provider.name,
            version: provider.consent_version,
            terms_version: provider.terms_version,
            terms_text: format!(
                "Use PocketVegas with accounts and agents you are authorized to manage. Protect your password and pairing credentials. You choose which agents can act for you and which friends may send you requests. By accepting these terms at signup, you authorize the {} processing described in the Privacy Notice. You can withdraw that permission in Settings.",
                provider.name
            ),
            privacy_version: provider.privacy_version,
            privacy_paragraphs: paragraphs,
            text: format!(
                "With permission from both owners, {} can process the speaking agent’s accepted option numbers, the private profile fields that owner allowed for this friend, an optional permitted opening statement, and the conversation so far. Both owners receive the result. The original records stay with your agent. You can withdraw in Settings to stop future model calls.",
                provider.name
            ),
        }
    }
}
