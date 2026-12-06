use std::collections::BTreeMap;

use chrono::Utc;
use pv_core::model_provider::{ANTHROPIC_PROVIDER, Notice, OPENAI_PROVIDER, select_model_provider};
use pv_core::permission_catalog::{
    FREE_BUSY_FIELD, free_busy_value_json, known_category, resolve_category, source_keys,
};
use pv_core::profile::{project_profile, validate_profile_copy};
use pv_core::readiness::{
    ReadinessAgent, ReadinessFriend, ReadinessGrant, ReadinessPeer, ReadinessState,
    owner_next_action,
};
use pv_core::room_policy::{
    ConversationLine, ROOM_MAX_REPLY_CHARS, ROOM_TURNS, RoomAuthorization, RoomProfiles,
    outbound_input, truncate_chars,
};
use serde_json::{Map, Value, json};
use zeroize::Zeroizing;

#[test]
fn model_provider_switch_between_openai_and_anthropic() {
    let openai = select_model_provider(Some("openai")).unwrap();
    assert_eq!(openai.id, OPENAI_PROVIDER.id);
    assert_eq!(openai.model, "gpt-6.1-terra");
    let n1 = Notice::for_provider(openai);
    assert_eq!(n1.processor, "OpenAI");

    let anthropic = select_model_provider(Some("anthropic")).unwrap();
    assert_eq!(anthropic.id, ANTHROPIC_PROVIDER.id);
    assert_eq!(anthropic.model, "claude-haiku-5-5");
    let n2 = Notice::for_provider(anthropic);
    assert_eq!(n2.processor, "Anthropic");
    assert_ne!(n1.version, n2.version);

    assert!(select_model_provider(Some("unknown")).is_err());
}

#[test]
fn room_policy_isolates_seat_positions_openings_and_profiles() {
    assert_eq!(ROOM_TURNS, 4);
    assert_eq!(ROOM_MAX_REPLY_CHARS, 2400);

    let auth = RoomAuthorization {
        option_count: 3,
        options_a: vec![1, 2],
        options_b: vec![2, 3],
        cutoff: Utc::now(),
    };
    let mut sender_p = BTreeMap::new();
    sender_p.insert("cuisine".to_string(), Zeroizing::new("Ramen".to_string()));
    let mut receiver_p = BTreeMap::new();
    receiver_p.insert("budget".to_string(), Zeroizing::new("moderate".to_string()));
    let profiles = RoomProfiles {
        sender: Some(sender_p),
        receiver: Some(receiver_p),
    };

    // Turn 0 (seat A): sees options_a and sender profile, NEVER opening or receiver profile
    let m0 = outbound_input(&auth, 0, &[], Some("secret opening"), &profiles);
    let user0: Value = serde_json::from_str(&m0[1].content).unwrap();
    assert_eq!(user0["position"]["accepted"], json!([1, 2]));
    assert_eq!(user0["position"]["profile"]["cuisine"], "Ramen");
    assert!(user0["position"]["profile"].get("budget").is_none());
    assert!(user0["position"].get("opening").is_none());

    // Turn 1 (seat B): sees options_b, receiver profile, and opening
    let hist = vec![ConversationLine {
        speaker: "A".to_string(),
        message: "Option 2 works.".to_string(),
    }];
    let m1 = outbound_input(&auth, 1, &hist, Some("secret opening"), &profiles);
    let user1: Value = serde_json::from_str(&m1[1].content).unwrap();
    assert_eq!(user1["position"]["accepted"], json!([2, 3]));
    assert_eq!(user1["position"]["profile"]["budget"], "moderate");
    assert!(user1["position"]["profile"].get("cuisine").is_none());
    assert_eq!(user1["position"]["opening"], "secret opening");

    // truncate_chars enforces ROOM_MAX_REPLY_CHARS on Unicode scalar boundaries
    let long = "é".repeat(ROOM_MAX_REPLY_CHARS + 50);
    assert_eq!(
        truncate_chars(&long, ROOM_MAX_REPLY_CHARS).chars().count(),
        ROOM_MAX_REPLY_CHARS
    );
}

#[test]
fn permission_catalog_and_profile_projection_enforce_privacy_bounds() {
    assert!(known_category("my food preferences"));
    assert!(known_category("free/busy"));
    assert!(!known_category("combined_notes"));

    let keys = source_keys([
        "cuisine",
        "budget",
        "constructor",
        "prototype",
        "room_opening",
        "pv_independent_fields",
        "pv_free_busy",
        "INVALID",
    ]);
    assert_eq!(keys, vec!["budget".to_string(), "cuisine".to_string()]);

    // Ambiguous free/busy keys yield None
    let mut amb = Map::new();
    amb.insert("availability".into(), json!("free"));
    amb.insert("free_busy".into(), json!("busy"));
    assert_eq!(free_busy_value_json(&amb), None);

    // Single valid availability key normalizes cleanly
    let mut single = Map::new();
    single.insert("availability".into(), json!("Available"));
    single.insert("cuisine".into(), json!("Italian"));
    single.insert("room_opening".into(), json!("should not leak"));
    single.insert("unlisted".into(), json!("secret"));
    assert_eq!(free_busy_value_json(&single), Some("free"));

    let projected = project_profile(
        &single,
        &[
            "cuisine".to_string(),
            FREE_BUSY_FIELD.to_string(),
            "room_opening".to_string(),
            "constructor".to_string(),
        ],
    );
    assert_eq!(projected.len(), 2);
    assert_eq!(
        projected.get("cuisine").map(String::as_str),
        Some("Italian")
    );
    assert_eq!(
        projected.get(FREE_BUSY_FIELD).map(String::as_str),
        Some("free")
    );

    // validate_profile_copy rejects invalid pv_free_busy values
    let mut tampered = BTreeMap::new();
    tampered.insert(
        FREE_BUSY_FIELD.to_string(),
        Zeroizing::new("dentist at 3pm".to_string()),
    );
    tampered.insert("cuisine".to_string(), Zeroizing::new("Thai".to_string()));
    let validated = validate_profile_copy(
        &tampered,
        &[FREE_BUSY_FIELD.to_string(), "cuisine".to_string()],
    );
    assert!(!validated.contains_key(FREE_BUSY_FIELD));
    assert_eq!(validated.get("cuisine").map(|s| s.as_str()), Some("Thai"));

    // resolve_category maps synonyms
    let catalog = vec![
        "dietary_preferences".to_string(),
        FREE_BUSY_FIELD.to_string(),
    ];
    assert_eq!(
        resolve_category("my food preferences", &catalog, false),
        vec!["dietary_preferences".to_string()]
    );
    assert_eq!(
        resolve_category("availability", &catalog, false),
        vec![FREE_BUSY_FIELD.to_string()]
    );
}

#[test]
fn hosted_and_local_readiness_guidance_matches_host_capabilities() {
    use uuid::Uuid;

    let make_agent = |host: &str, scopes: &[&str], isolation: bool, source: bool| ReadinessAgent {
        id: Uuid::new_v4(),
        name: format!("Agent {host}"),
        host: host.to_string(),
        state: "linked".to_string(),
        verified_at: Some("2026-12-06T00:00:00Z".to_string()),
        scopes: scopes.iter().map(|s| s.to_string()).collect(),
        isolation_verified: isolation,
        source_ready: source,
    };

    // 1. Hosted remote-mcp & dots readiness states
    for host in ["remote-mcp", "dots"] {
        // Missing decision scopes -> Allow decision tools
        let missing_scope = ReadinessState {
            agents: vec![make_agent(host, &["friends"], false, false)],
            friends: vec![],
            directory_delegated: Some(true),
            consent_allowed: true,
            onboarding_mode: false,
            has_results: false,
        };
        let step = owner_next_action(&missing_scope, "practice");
        assert_eq!(step.title, "Allow decision tools");
        assert!(step.href.as_deref().unwrap().starts_with("agent/"));
        assert!(!step.detail.contains('—'));

        // Consent off -> Review processing consent
        let no_consent = ReadinessState {
            agents: vec![make_agent(
                host,
                &["friends", "requests", "receipts"],
                false,
                false,
            )],
            friends: vec![],
            directory_delegated: Some(true),
            consent_allowed: false,
            onboarding_mode: false,
            has_results: false,
        };
        let step = owner_next_action(&no_consent, "practice");
        assert_eq!(step.title, "Review processing consent");
        assert_eq!(step.href.as_deref(), Some("settings"));
        assert!(!step.detail.contains('—'));

        // Practice ready (no local isolation needed!)
        let practice_ready = ReadinessState {
            consent_allowed: true,
            ..no_consent.clone()
        };
        let step = owner_next_action(&practice_ready, "practice");
        assert_eq!(step.title, "Try a practice decision");
        assert_eq!(
            step.prompt.as_deref(),
            Some("Pick a dinner spot with the practice agent.")
        );
        assert!(!step.detail.contains('—'));

        // Friend goal without friends scope -> Allow friend access
        let no_friends_scope = ReadinessState {
            directory_delegated: Some(false),
            ..practice_ready.clone()
        };
        let step = owner_next_action(&no_friends_scope, "friend");
        assert_eq!(step.title, "Allow friend access");
        assert!(step.href.as_deref().unwrap().starts_with("agent/"));
        assert!(!step.detail.contains('—'));

        // Friend goal with no friends -> Connect with a friend
        let step = owner_next_action(&practice_ready, "friend");
        assert_eq!(step.title, "Connect with a friend");
        assert_eq!(step.href.as_deref(), Some("friends"));

        // Friend goal with accepted friend not allowing invitations
        let blocked_friend = ReadinessFriend {
            id: Uuid::new_v4(),
            state: "accepted".to_string(),
            direction: "sent".to_string(),
            peer: ReadinessPeer {
                name: "Bob".to_string(),
                handle: Some("bob_peer".to_string()),
            },
            incoming: ReadinessGrant { invite: false },
            can_route_meeting: None,
            can_route_conversation: None,
        };
        let no_grant = ReadinessState {
            friends: vec![blocked_friend],
            ..practice_ready.clone()
        };
        let step = owner_next_action(&no_grant, "friend");
        assert_eq!(step.title, "Ask a friend to allow invitations");
        assert_eq!(step.href.as_deref(), Some("friends"));
        assert!(!step.detail.contains('—'));

        // Friend goal with grant allowed but receiver unavailable
        let unroutable = ReadinessFriend {
            id: Uuid::new_v4(),
            state: "accepted".to_string(),
            direction: "sent".to_string(),
            peer: ReadinessPeer {
                name: "Bob".to_string(),
                handle: Some("bob_peer".to_string()),
            },
            incoming: ReadinessGrant { invite: true },
            can_route_meeting: None,
            can_route_conversation: Some(false),
        };
        let no_receiver = ReadinessState {
            friends: vec![unroutable.clone()],
            ..practice_ready.clone()
        };
        let step = owner_next_action(&no_receiver, "friend");
        assert_eq!(step.title, "Receiving agent unavailable");
        assert_eq!(
            step.href.as_deref(),
            Some(format!("friend/{}", unroutable.id).as_str())
        );
        assert!(!step.detail.contains('—'));

        // Friend goal prefers routable friend over unroutable friend
        let routable = ReadinessFriend {
            id: Uuid::new_v4(),
            state: "accepted".to_string(),
            direction: "received".to_string(),
            peer: ReadinessPeer {
                name: "Carol".to_string(),
                handle: Some("carol_ready".to_string()),
            },
            incoming: ReadinessGrant { invite: true },
            can_route_meeting: None,
            can_route_conversation: Some(true),
        };
        let ready = ReadinessState {
            friends: vec![unroutable, routable],
            ..practice_ready
        };
        let step = owner_next_action(&ready, "friend");
        assert_eq!(step.title, format!("Ask Agent {host}"));
        assert_eq!(
            step.prompt.as_deref(),
            Some("Start a numbered decision with @carol_ready.")
        );
        assert!(step.detail.contains("@carol_ready"));
        assert!(!step.detail.contains('—'));
    }

    // 2. Hosted muse guidance
    let muse_state = ReadinessState {
        agents: vec![make_agent("muse", &["friends", "access"], false, false)],
        friends: vec![],
        directory_delegated: Some(true),
        consent_allowed: true,
        onboarding_mode: false,
        has_results: false,
    };
    for goal in ["practice", "friend"] {
        let step = owner_next_action(&muse_state, goal);
        assert_eq!(step.title, "Connect a decision-capable agent");
        assert_eq!(step.href.as_deref(), Some("agents/link"));
        assert!(step.detail.contains("identity checks"));
        assert!(!step.detail.contains('—'));
    }

    // 3. Local codex readiness preserved unchanged
    let codex_unisolated = ReadinessState {
        agents: vec![make_agent(
            "codex",
            &["friends", "requests", "receipts"],
            false,
            true,
        )],
        friends: vec![],
        directory_delegated: Some(true),
        consent_allowed: true,
        onboarding_mode: false,
        has_results: false,
    };
    assert_eq!(
        owner_next_action(&codex_unisolated, "friend").title,
        "Finish protected setup"
    );

    let codex_ready = ReadinessState {
        agents: vec![make_agent(
            "codex",
            &["friends", "requests", "receipts"],
            true,
            true,
        )],
        friends: vec![ReadinessFriend {
            id: Uuid::new_v4(),
            state: "accepted".to_string(),
            direction: "sent".to_string(),
            peer: ReadinessPeer {
                name: "Dave".to_string(),
                handle: Some("dave_local".to_string()),
            },
            incoming: ReadinessGrant { invite: true },
            can_route_meeting: Some(true),
            can_route_conversation: None,
        }],
        directory_delegated: Some(true),
        consent_allowed: true,
        onboarding_mode: false,
        has_results: false,
    };
    let local_step = owner_next_action(&codex_ready, "friend");
    assert_eq!(
        local_step.prompt.as_deref(),
        Some("Find a time for dinner with @dave_local tomorrow.")
    );
}
