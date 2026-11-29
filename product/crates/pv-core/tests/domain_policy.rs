use std::collections::BTreeMap;

use chrono::Utc;
use pv_core::model_provider::{ANTHROPIC_PROVIDER, Notice, OPENAI_PROVIDER, select_model_provider};
use pv_core::permission_catalog::{
    FREE_BUSY_FIELD, free_busy_value_json, known_category, resolve_category, source_keys,
};
use pv_core::profile::{project_profile, validate_profile_copy};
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
