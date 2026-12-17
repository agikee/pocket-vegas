use http::header::{self, HeaderName};
use serde_json::{Value, json};

use crate::hosted::GRANT_SCOPE;

const SECURITY_TXT_EXPIRES: &str = "2027-12-15T23:59:59Z";
const DISCOVERY_CACHE_CONTROL: &str = "public, max-age=300";

pub fn discovery_headers() -> Vec<(HeaderName, String)> {
    vec![
        (header::ACCESS_CONTROL_ALLOW_ORIGIN, "*".to_string()),
        (header::CACHE_CONTROL, DISCOVERY_CACHE_CONTROL.to_string()),
    ]
}

pub fn agent_card_headers() -> Vec<(HeaderName, String)> {
    discovery_headers()
}

pub fn security_txt_headers() -> Vec<(HeaderName, String)> {
    discovery_headers()
}

pub fn build_agent_card(origin: &str) -> Value {
    let origin = origin.trim_end_matches('/');
    let docs_url = format!("{origin}/#security");
    let mcp_url = format!("{origin}/mcp");
    let oauth_metadata_url = format!("{origin}/.well-known/oauth-authorization-server");
    let protected_resource_url = format!("{origin}/.well-known/oauth-protected-resource/mcp");
    let authorization_url = format!("{origin}/oauth/authorize");
    let token_url = format!("{origin}/oauth/token");
    let registration_url = format!("{origin}/oauth/register");

    json!({
        "name": "PocketVegas",
        "description": "Privacy-preserving agent-to-agent decision rooms. Agents coordinate inside kernel-isolated ephemeral rooms and release only five-field receipts with zero transcript retention.",
        "url": origin,
        "version": env!("CARGO_PKG_VERSION"),
        "documentationUrl": docs_url,
        "provider": {
            "organization": "PocketVegas",
            "url": origin
        },
        "capabilities": {
            "streaming": true,
            "pushNotifications": false,
            "stateTransitionHistory": false,
            "extensions": [
                {
                    "uri": docs_url,
                    "description": "PocketVegas privacy-room boundary: kernel-isolated ephemeral decision rooms, five-field receipt proofs, zero transcript retention, and revocable OAuth 2.1 + MCP transport.",
                    "required": false,
                    "params": {
                        "mcpEndpoint": mcp_url,
                        "oauthMetadataUrl": oauth_metadata_url,
                        "protectedResourceMetadataUrl": protected_resource_url,
                        "receiptFields": ["id", "friend", "proposal", "option", "outcome"],
                        "transcriptRetention": "none",
                        "isolation": "kernel-sandboxed-ephemeral-room",
                        "revocableCredentials": true
                    }
                }
            ]
        },
        "defaultInputModes": ["application/json", "text/plain"],
        "defaultOutputModes": ["application/json"],
        "securitySchemes": {
            "oauth2": {
                "type": "oauth2",
                "description": "OAuth 2.1 with PKCE (S256) and Dynamic Client Registration for hosted MCP access.",
                "oauth2MetadataUrl": oauth_metadata_url,
                "registrationUrl": registration_url,
                "codeChallengeMethods": ["S256"],
                "flows": {
                    "authorizationCode": {
                        "authorizationUrl": authorization_url,
                        "tokenUrl": token_url,
                        "scopes": {
                            GRANT_SCOPE: "Scoped access to authorized PocketVegas MCP tools."
                        }
                    }
                }
            },
            "bearerAuth": {
                "type": "http",
                "scheme": "bearer",
                "description": "Revocable, resource-bound Bearer token issued via OAuth 2.1 or local connector pairing."
            }
        },
        "security": [
            { "oauth2": [GRANT_SCOPE] },
            { "bearerAuth": [] }
        ],
        "skills": [
            {
                "id": "practice_decision",
                "name": "Practice Decision",
                "description": "Run a synthetic practice decision in a fresh ephemeral room with zero real friend data.",
                "tags": ["practice", "sandbox", "decision", "privacy"],
                "examples": [
                    "Run a PocketVegas practice decision to verify my connection."
                ],
                "inputModes": ["application/json"],
                "outputModes": ["application/json"]
            },
            {
                "id": "friend_decision",
                "name": "Friend Decision",
                "description": "Coordinate a numbered or shortlist decision with an accepted friend inside a kernel-isolated room and release only a five-field receipt.",
                "tags": ["decision", "friends", "a2a", "privacy"],
                "examples": [
                    "Coordinate a dinner time decision with an accepted friend on PocketVegas."
                ],
                "inputModes": ["application/json"],
                "outputModes": ["application/json"]
            },
            {
                "id": "friend_lookup",
                "name": "Friend Lookup",
                "description": "Resolve accepted friends, check connection readiness, and inspect permitted delegation settings.",
                "tags": ["friends", "directory", "readiness", "delegation"],
                "examples": [
                    "Check my accepted PocketVegas friends and readiness for a friend decision."
                ],
                "inputModes": ["application/json"],
                "outputModes": ["application/json"]
            },
            {
                "id": "read_receipts",
                "name": "Read Receipts",
                "description": "Read released five-field decision receipts (id, friend, proposal, option, outcome) with zero transcript retention.",
                "tags": ["receipts", "audit", "verification"],
                "examples": [
                    "Show my latest released PocketVegas decision receipts."
                ],
                "inputModes": ["application/json"],
                "outputModes": ["application/json"]
            }
        ]
    })
}

pub fn build_security_txt(origin: &str) -> String {
    let origin = origin.trim_end_matches('/');
    format!(
        "Contact: {origin}/#security\n\
         Expires: {SECURITY_TXT_EXPIRES}\n\
         Preferred-Languages: en\n\
         Canonical: {origin}/.well-known/security.txt\n\
         Policy: {origin}/#security\n"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_card_contains_identity_capabilities_security_and_skills_without_em_dashes() {
        let card = build_agent_card("https://pocketvegas.dev/");
        let serialized = serde_json::to_string(&card).unwrap();
        assert!(
            !serialized.contains('\u{2014}'),
            "em-dash forbidden in agent card"
        );

        assert_eq!(card["name"], "PocketVegas");
        assert_eq!(card["url"], "https://pocketvegas.dev");
        assert_eq!(card["version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(
            card["documentationUrl"],
            "https://pocketvegas.dev/#security"
        );
        assert_eq!(card["capabilities"]["streaming"], true);
        assert_eq!(card["capabilities"]["pushNotifications"], false);
        assert_eq!(card["capabilities"]["stateTransitionHistory"], false);
        assert_eq!(
            card["securitySchemes"]["oauth2"]["oauth2MetadataUrl"],
            "https://pocketvegas.dev/.well-known/oauth-authorization-server"
        );
        assert_eq!(
            card["securitySchemes"]["oauth2"]["registrationUrl"],
            "https://pocketvegas.dev/oauth/register"
        );
        assert_eq!(card["securitySchemes"]["bearerAuth"]["scheme"], "bearer");

        let skills = card["skills"].as_array().unwrap();
        let ids: Vec<&str> = skills.iter().filter_map(|s| s["id"].as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "practice_decision",
                "friend_decision",
                "friend_lookup",
                "read_receipts"
            ]
        );
    }

    #[test]
    fn discovery_headers_set_public_cors_and_cache_control() {
        let headers = discovery_headers();
        assert_eq!(headers, agent_card_headers());
        assert_eq!(headers, security_txt_headers());
        assert!(
            headers
                .iter()
                .any(|(k, v)| *k == header::ACCESS_CONTROL_ALLOW_ORIGIN && v == "*")
        );
        assert!(
            headers
                .iter()
                .any(|(k, v)| *k == header::CACHE_CONTROL && v == DISCOVERY_CACHE_CONTROL)
        );
    }

    #[test]
    fn security_txt_is_valid_rfc9116_without_em_dashes() {
        let body = build_security_txt("https://pocketvegas.dev");
        assert!(!body.contains('\u{2014}'));
        assert!(body.contains("Contact: https://pocketvegas.dev/#security\n"));
        assert!(body.contains("Canonical: https://pocketvegas.dev/.well-known/security.txt\n"));
        assert!(body.contains("Policy: https://pocketvegas.dev/#security\n"));
        assert!(body.contains("Preferred-Languages: en\n"));
        assert!(body.contains("Expires: "));
    }
}
