use serde_json::{Value, json};

pub const MAX_RESOURCE_URI_CHARS: usize = 256;

pub const PRIVACY_CONTRACT_URI: &str = "pocketvegas://privacy/contract";
pub const CONNECTION_STATUS_URI: &str = "pocketvegas://connection/status";
pub const READINESS_PRACTICE_URI: &str = "pocketvegas://readiness/practice";
pub const READINESS_FRIEND_URI: &str = "pocketvegas://readiness/friend";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResourceKind {
    PrivacyContract,
    ConnectionStatus,
    ReadinessPractice,
    ReadinessFriend,
}

impl ResourceKind {
    pub fn uri(self) -> &'static str {
        match self {
            Self::PrivacyContract => PRIVACY_CONTRACT_URI,
            Self::ConnectionStatus => CONNECTION_STATUS_URI,
            Self::ReadinessPractice => READINESS_PRACTICE_URI,
            Self::ReadinessFriend => READINESS_FRIEND_URI,
        }
    }

    pub fn mime_type(self) -> &'static str {
        match self {
            Self::PrivacyContract => "text/markdown",
            Self::ConnectionStatus | Self::ReadinessPractice | Self::ReadinessFriend => {
                "application/json"
            }
        }
    }
}

pub fn privacy_contract_markdown() -> &'static str {
    "# PocketVegas Privacy Contract\n\n\
     - **Local-only private context:** Private questions, option labels, personal records, and calendar contents stay inside the owner's agent and never enter PocketVegas in plaintext.\n\
     - **Minimal wire data:** Only opaque proposal references, numbered choices (1 to 8), directional friend permissions, versioned processing consent, and authorized receipts cross the service.\n\
     - **Kernel-isolated disposable rooms:** Each decision room runs in a bounded sandbox with no network access and no durable dialogue log.\n\
     - **Five-field receipts only:** Only the authorized outcome (`id`, `friend`, `proposal`, `option`, `outcome`) leaves the room after the scheduled release time.\n\
     - **Owner control and revocation:** Permissions are directional per friend, scopes are bounded per agent, and processing consent or agent credentials can be revoked at any time.\n"
}

pub fn list_resources() -> Value {
    json!([
        {
            "uri": PRIVACY_CONTRACT_URI,
            "name": "PocketVegas Privacy Contract",
            "description": "Concise summary of PocketVegas privacy boundaries, isolated rooms, 5-field receipts, and revocable consent.",
            "mimeType": "text/markdown"
        },
        {
            "uri": CONNECTION_STATUS_URI,
            "name": "Connection Status",
            "description": "Live read-only JSON status for this paired PocketVegas agent connection without side effects.",
            "mimeType": "application/json"
        },
        {
            "uri": READINESS_PRACTICE_URI,
            "name": "Practice Decision Readiness",
            "description": "Live read-only next step required to run a fictional practice decision with this connection.",
            "mimeType": "application/json"
        },
        {
            "uri": READINESS_FRIEND_URI,
            "name": "Friend Decision Readiness",
            "description": "Live read-only next step required to coordinate a private decision with a friend using this connection.",
            "mimeType": "application/json"
        }
    ])
}

fn has_control_chars(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20 || b == 0x7f)
}

pub fn parse_resource_uri(params: &Value) -> std::result::Result<ResourceKind, String> {
    let obj = params
        .as_object()
        .ok_or_else(|| "Invalid params: expected object".to_string())?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "uri" | "_meta") {
            return Err(format!("Unknown parameter: {key}"));
        }
    }
    let uri = obj
        .get("uri")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing required parameter: uri".to_string())?;
    if uri.chars().count() > MAX_RESOURCE_URI_CHARS || has_control_chars(uri) {
        return Err(format!(
            "Invalid uri: exceeds {MAX_RESOURCE_URI_CHARS} characters or contains control characters"
        ));
    }
    match uri {
        PRIVACY_CONTRACT_URI => Ok(ResourceKind::PrivacyContract),
        CONNECTION_STATUS_URI => Ok(ResourceKind::ConnectionStatus),
        READINESS_PRACTICE_URI => Ok(ResourceKind::ReadinessPractice),
        READINESS_FRIEND_URI => Ok(ResourceKind::ReadinessFriend),
        other => Err(format!("Unknown resource: {other}")),
    }
}

pub fn resource_contents(kind: ResourceKind, text: String) -> Value {
    json!({
        "contents": [
            {
                "uri": kind.uri(),
                "mimeType": kind.mime_type(),
                "text": text
            }
        ]
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{
        CONNECTION_STATUS_URI, MAX_RESOURCE_URI_CHARS, PRIVACY_CONTRACT_URI, READINESS_FRIEND_URI,
        READINESS_PRACTICE_URI, ResourceKind, list_resources, parse_resource_uri,
        privacy_contract_markdown, resource_contents,
    };

    #[test]
    fn resource_catalog_has_four_read_only_zero_em_dash_entries() {
        let list = list_resources();
        let arr = list.as_array().expect("resources array");
        assert_eq!(arr.len(), 4);
        let uris: Vec<&str> = arr.iter().map(|r| r["uri"].as_str().unwrap()).collect();
        assert_eq!(
            uris,
            vec![
                PRIVACY_CONTRACT_URI,
                CONNECTION_STATUS_URI,
                READINESS_PRACTICE_URI,
                READINESS_FRIEND_URI,
            ]
        );
        assert_eq!(arr[0]["mimeType"], "text/markdown");
        for item in &arr[1..] {
            assert_eq!(item["mimeType"], "application/json");
        }
        let serialized = serde_json::to_string(&list).unwrap();
        assert!(!serialized.contains('—'));

        let md = privacy_contract_markdown();
        assert!(md.contains("5-field") || md.contains("Five-field"));
        assert!(md.contains("option labels"));
        assert!(!md.contains('—'));
    }

    #[test]
    fn parse_resource_uri_validates_strictly() {
        assert_eq!(
            parse_resource_uri(&json!({ "uri": PRIVACY_CONTRACT_URI })).unwrap(),
            ResourceKind::PrivacyContract
        );
        assert_eq!(
            parse_resource_uri(&json!({ "uri": CONNECTION_STATUS_URI, "_meta": {} })).unwrap(),
            ResourceKind::ConnectionStatus
        );
        assert_eq!(
            parse_resource_uri(&json!({ "uri": READINESS_PRACTICE_URI })).unwrap(),
            ResourceKind::ReadinessPractice
        );
        assert_eq!(
            parse_resource_uri(&json!({ "uri": READINESS_FRIEND_URI })).unwrap(),
            ResourceKind::ReadinessFriend
        );

        assert_eq!(
            parse_resource_uri(&json!({ "uri": "pocketvegas://unknown" })).unwrap_err(),
            "Unknown resource: pocketvegas://unknown"
        );
        assert!(parse_resource_uri(&json!({})).is_err());
        assert!(parse_resource_uri(&json!({ "uri": "" })).is_err());
        assert!(parse_resource_uri(&json!({ "uri": 123 })).is_err());
        assert!(
            parse_resource_uri(&json!({ "uri": PRIVACY_CONTRACT_URI, "extra": true })).is_err()
        );
        let huge = format!("pocketvegas://{}", "a".repeat(MAX_RESOURCE_URI_CHARS + 1));
        assert!(parse_resource_uri(&json!({ "uri": huge })).is_err());
        assert!(parse_resource_uri(&json!({ "uri": "pocketvegas://privacy/contract\n" })).is_err());

        let wrapped = resource_contents(
            ResourceKind::PrivacyContract,
            privacy_contract_markdown().to_string(),
        );
        assert_eq!(wrapped["contents"][0]["uri"], PRIVACY_CONTRACT_URI);
        assert_eq!(wrapped["contents"][0]["mimeType"], "text/markdown");
    }
}
