use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HostCapabilities {
    pub hosted: bool,
    pub native_chat: bool,
    pub practice: bool,
    pub private_decisions: bool,
}

pub fn agent_host_capabilities(host: &str) -> HostCapabilities {
    let hosted = matches!(host, "remote-mcp" | "dots" | "muse");
    let native_chat = matches!(host, "codex" | "claude-code");
    let practice = matches!(
        host,
        "codex"
            | "claude-code"
            | "claude-desktop"
            | "antigravity"
            | "cursor"
            | "windsurf"
            | "vscode"
            | "gemini-cli"
            | "generic"
            | "remote-mcp"
            | "dots"
    );
    HostCapabilities {
        hosted,
        native_chat,
        practice,
        private_decisions: !hosted,
    }
}

pub fn supports_agent_action(host: &str, key: &str) -> bool {
    if matches!(host, "remote-mcp" | "dots") {
        return matches!(key, "friends" | "access" | "requests" | "receipts");
    }
    !agent_host_capabilities(host).hosted || matches!(key, "friends" | "access")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessAgent {
    pub id: Uuid,
    pub name: String,
    pub host: String,
    pub state: String,
    pub verified_at: Option<String>,
    pub scopes: Vec<String>,
    pub isolation_verified: bool,
    pub source_ready: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessPeer {
    pub name: String,
    pub handle: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessGrant {
    pub invite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadinessFriend {
    pub id: Uuid,
    pub state: String,
    pub direction: String,
    pub peer: ReadinessPeer,
    pub incoming: ReadinessGrant,
    pub can_route_meeting: Option<bool>,
    #[serde(default)]
    pub can_route_conversation: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct ReadinessState {
    pub agents: Vec<ReadinessAgent>,
    pub friends: Vec<ReadinessFriend>,
    pub directory_delegated: Option<bool>,
    pub consent_allowed: bool,
    pub onboarding_mode: bool,
    pub has_results: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NextAction {
    pub title: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub href: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<Uuid>,
}

fn has_decision_scopes(agent: &ReadinessAgent) -> bool {
    agent.scopes.iter().any(|s| s == "requests") && agent.scopes.iter().any(|s| s == "receipts")
}

fn is_native(agent: &ReadinessAgent) -> bool {
    agent_host_capabilities(&agent.host).native_chat
}

fn is_practice(agent: &ReadinessAgent) -> bool {
    agent_host_capabilities(&agent.host).practice
}

fn is_verified(agent: &ReadinessAgent) -> bool {
    agent.state == "linked" && agent.verified_at.is_some()
}

fn action(
    title: impl Into<String>,
    detail: impl Into<String>,
    label: impl Into<String>,
    href: impl Into<String>,
    agent: Option<&ReadinessAgent>,
) -> NextAction {
    NextAction {
        title: title.into(),
        detail: detail.into(),
        label: Some(label.into()),
        href: Some(href.into()),
        prompt: None,
        agent_id: agent.map(|a| a.id),
    }
}

fn choose_agent<'a>(list: &[&'a ReadinessAgent]) -> Option<&'a ReadinessAgent> {
    list.iter()
        .copied()
        .find(|a| is_native(a) && a.isolation_verified && has_decision_scopes(a))
        .or_else(|| {
            list.iter()
                .copied()
                .find(|a| is_native(a) && has_decision_scopes(a))
        })
        .or_else(|| {
            list.iter()
                .copied()
                .find(|a| is_practice(a) && has_decision_scopes(a))
        })
        .or_else(|| list.iter().copied().find(|a| is_native(a)))
        .or_else(|| list.iter().copied().find(|a| is_practice(a)))
        .or_else(|| list.first().copied())
}

pub fn owner_next_action(state: &ReadinessState, intent: &str) -> NextAction {
    if state.agents.is_empty() {
        return action(
            "Link your agent",
            "Connect the app where you want to ask your first question.",
            "Link an agent",
            "agents/link",
            None,
        );
    }

    let all: Vec<&ReadinessAgent> = state.agents.iter().collect();
    let connected: Vec<&ReadinessAgent> = all.iter().copied().filter(|a| is_verified(a)).collect();
    let connected_native: Vec<&ReadinessAgent> =
        connected.iter().copied().filter(|a| is_native(a)).collect();
    let all_native: Vec<&ReadinessAgent> = all.iter().copied().filter(|a| is_native(a)).collect();

    let agent = choose_agent(&connected_native)
        .or_else(|| choose_agent(&all_native))
        .or_else(|| choose_agent(&connected))
        .or_else(|| choose_agent(&all))
        .expect("agents is non-empty");
    let manage = format!("agent/{}", agent.id);

    if !is_verified(agent) {
        if agent.state == "linked" {
            return action(
                "Check connection",
                format!("Ask {} to check its PocketVegas identity.", agent.name),
                "Check connection",
                manage,
                Some(agent),
            );
        }
        let label = if agent.state == "expired" {
            "Renew pairing code"
        } else {
            "Continue setup"
        };
        return action(
            label,
            format!("Finish pairing {} in its own app.", agent.name),
            label,
            manage,
            Some(agent),
        );
    }

    if state.onboarding_mode {
        if state.friends.iter().any(|f| f.state == "accepted") {
            return action(
                "Manage permissions",
                "Review who may send you private requests.",
                "Manage permissions",
                "friends",
                Some(agent),
            );
        }
        return action(
            "Find a friend",
            "Look up their PocketVegas handle to send a friend request.",
            "Find a friend",
            "friends",
            Some(agent),
        );
    }

    if !is_practice(agent) {
        if agent.host == "muse" {
            return action(
                "Connect a decision-capable agent",
                format!(
                    "{} currently supports identity checks and the friend or permission actions you allow. Practice and friend decisions require a remote MCP agent (remote-mcp or Dots) or a local connector.",
                    agent.name
                ),
                "Link an agent",
                "agents/link",
                Some(agent),
            );
        }
        let available = if agent_host_capabilities(&agent.host).hosted {
            " supports identity and the friend or settings actions you allow."
        } else {
            " needs a dedicated connector for each private decision chat."
        };
        return action(
            "Connect a practice chat",
            format!(
                "{}{} Connect any local MCP agent (Codex, Claude Code, Claude Desktop, Cursor, Windsurf, VS Code, Gemini CLI, Antigravity) or a remote MCP agent to try a practice decision.",
                agent.name, available
            ),
            "Link an agent",
            "agents/link",
            Some(agent),
        );
    }

    if !has_decision_scopes(agent) {
        return action(
            "Allow decision tools",
            format!(
                "Give {} permission to create and answer requests and to read decision receipts.",
                agent.name
            ),
            "Review allowed actions",
            manage,
            Some(agent),
        );
    }

    if !state.consent_allowed {
        return action(
            "Review processing consent",
            "Choose your current processing preference before opening a room.",
            "Review in Settings",
            "settings",
            Some(agent),
        );
    }

    if intent == "friend" || (intent == "auto" && state.has_results) {
        let caps = agent_host_capabilities(&agent.host);
        if !caps.hosted && is_native(agent) && !agent.isolation_verified {
            return action(
                "Finish protected setup",
                format!(
                    "Verify credential isolation on {} before using personal records.",
                    agent.name
                ),
                "Review protected setup",
                manage,
                Some(agent),
            );
        }
        if state
            .friends
            .iter()
            .any(|f| f.state == "pending" && f.direction == "received")
        {
            return action(
                "Review your friend requests",
                "Choose who may send you a private request.",
                "Review invitations",
                "friends",
                Some(agent),
            );
        }
        if state.directory_delegated == Some(false) {
            if caps.hosted {
                return action(
                    "Allow friend access",
                    format!(
                        "Give {} permission to inspect your friends in Agents, or check your friend's invitation permission in Friends.",
                        agent.name
                    ),
                    "Review allowed actions",
                    manage,
                    Some(agent),
                );
            }
            return action(
                "Review friendship in your console",
                "Check the friend’s invitation permission in Friends.",
                "Open Friends",
                "friends",
                Some(agent),
            );
        }
        let allowed = state
            .friends
            .iter()
            .find(|f| {
                f.state == "accepted"
                    && f.incoming.invite
                    && (!caps.hosted || f.can_route_conversation == Some(true))
            })
            .or_else(|| {
                state
                    .friends
                    .iter()
                    .find(|f| f.state == "accepted" && f.incoming.invite)
            });
        let Some(allowed) = allowed else {
            if caps.hosted && state.friends.iter().any(|f| f.state == "accepted") {
                return action(
                    "Ask a friend to allow invitations",
                    "An accepted friend must allow incoming requests from you in Friends before you can start a numbered decision.",
                    "Open Friends",
                    "friends",
                    Some(agent),
                );
            }
            return action(
                "Connect with a friend",
                "Find a friend by handle. They can allow incoming requests when they accept.",
                "Open Friends",
                "friends",
                Some(agent),
            );
        };
        let name = match &allowed.peer.handle {
            Some(h) if !h.is_empty() => format!("@{h}"),
            _ => allowed.peer.name.clone(),
        };
        if caps.hosted {
            if allowed.can_route_conversation == Some(true) {
                return NextAction {
                    title: format!("Ask {}", agent.name),
                    detail: format!(
                        "Ready to start a numbered decision with {name} over HTTPS. Link a local connector anytime for shared shortlists and local calendar meetings."
                    ),
                    label: None,
                    href: None,
                    prompt: Some(format!("Start a numbered decision with {name}.")),
                    agent_id: Some(agent.id),
                };
            }
            if allowed.can_route_conversation == Some(false) {
                return action(
                    "Receiving agent unavailable",
                    format!(
                        "Ask {name} to enable processing consent and connect an active receiving agent (remote MCP or local connector) with decision permissions before starting a numbered decision."
                    ),
                    "Review permissions",
                    format!("friend/{}", allowed.id),
                    Some(agent),
                );
            }
            return action(
                format!("Ask {}", agent.name),
                format!(
                    "Ask {} to start a numbered friend decision with {name} over HTTPS. Link a local connector anytime for shared shortlists and local calendar meetings.",
                    agent.name
                ),
                "Open Friends",
                "friends",
                Some(agent),
            );
        }
        if !agent.source_ready {
            return action(
                "Set up your private source",
                format!(
                    "For scheduling, register your private source on the machine running {}.",
                    agent.name
                ),
                "Review agent setup",
                manage,
                Some(agent),
            );
        }
        if allowed.can_route_meeting == Some(true) {
            return NextAction {
                title: format!("Ask {}", agent.name),
                detail: "Each agent checks availability on its own machine when you ask."
                    .to_string(),
                label: None,
                href: None,
                prompt: Some(format!("Find a time for dinner with {name} tomorrow.")),
                agent_id: Some(agent.id),
            };
        }
        if allowed.can_route_meeting == Some(false) {
            return action(
                "Receiving connection unavailable",
                format!(
                    "Ask {name} to check their receiving agent. Local calendar meetings require a local connector."
                ),
                "Review permissions",
                format!("friend/{}", allowed.id),
                Some(agent),
            );
        }
        return action(
            format!("Coordinate with {}", allowed.peer.name),
            format!(
                "Use {} to check {name}’s receiving connection before proposing a time.",
                agent.name
            ),
            "Review permissions",
            format!("friend/{}", allowed.id),
            Some(agent),
        );
    }

    NextAction {
        title: "Try a practice decision".to_string(),
        detail: format!(
            "Ask {} in its usual chat. A fictional partner uses sample preferences to return a real decision receipt.",
            agent.name
        ),
        label: None,
        href: None,
        prompt: Some("Pick a dinner spot with the practice agent.".to_string()),
        agent_id: Some(agent.id),
    }
}
