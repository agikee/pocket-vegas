use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Copy)]
pub struct ReleaseTiming {
    pub intake_seconds: f64,
    pub decision_seconds: f64,
    pub release_seconds: f64,
}

impl Default for ReleaseTiming {
    fn default() -> Self {
        Self {
            intake_seconds: 3600.0,
            decision_seconds: 60.0,
            release_seconds: 65.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Receipt {
    pub id: Uuid,
    pub friend: String,
    pub proposal: Uuid,
    pub option: Option<i32>,
    pub outcome: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestSummary {
    pub id: Uuid,
    pub friend: String,
    pub proposal: Uuid,
    pub option_count: i32,
    pub revision: i32,
    pub direction: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgreementRecord {
    pub terms_version: String,
    pub privacy_version: String,
    pub accepted_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsentSummary {
    pub version: String,
    pub allowed: bool,
    pub revision: i32,
    pub effective_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultSharingPolicy {
    pub invite: bool,
    pub fields: Vec<String>,
    pub revision: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicOwner {
    pub id: Uuid,
    pub name: String,
    pub email: String,
    pub share_code: Uuid,
    pub handle: String,
    pub agreement: Option<AgreementRecord>,
    pub handle_claimed: bool,
    pub incoming_agent_id: Option<Uuid>,
    pub consent: ConsentSummary,
    pub defaults: DefaultSharingPolicy,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicAgent {
    pub id: Uuid,
    pub name: String,
    pub scopes: Vec<String>,
    pub access_friend: Option<Uuid>,
    pub access_fields: Vec<String>,
    pub revision: i32,
    pub host: String,
    pub verified_at: Option<DateTime<Utc>>,
    pub isolation_verified: bool,
    pub source_ready: bool,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_url: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AgentRecord {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub name: String,
    pub host: String,
    pub scopes: Vec<String>,
    pub access_friend: Option<Uuid>,
    pub access_fields: Vec<String>,
    pub revision: i32,
    pub token_hash: Option<String>,
    pub linked_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub pairing_until: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub struct RoomContext {
    pub id: Uuid,
    pub kind: String,
    pub side: String,
}

#[derive(Debug, Clone)]
pub struct Actor {
    pub owner: Uuid,
    pub session: Option<String>,
    pub agent: Option<AgentRecord>,
    pub room: Option<RoomContext>,
}

impl Actor {
    pub fn owner_only(&self) -> crate::Result<()> {
        crate::error::ensure(self.agent.is_none(), 403, "owner_required")
    }

    pub fn require_scope(&self, name: &str) -> crate::Result<()> {
        if let Some(a) = &self.agent {
            crate::error::ensure(a.scopes.iter().any(|s| s == name), 403, "scope_required")?;
        }
        Ok(())
    }
}
