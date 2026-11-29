use std::collections::BTreeMap;

use pv_core::crypto::{
    MeetingKeyPair, MeetingSlot, SealedMeetingPayload, SlotBinding, derive_room_bearer, digest_hex,
    encode_password, open_opening, open_profile, open_slot, seal_opening, seal_profile, seal_slot,
    verify_password,
};
use uuid::Uuid;

#[test]
fn golden_scrypt_password_parity_with_node() {
    let encoded = "s1:0123456789abcdef0123456789abcdef:2d24250c8f31b10e95f84dca002d2b0018763cd7a10b8aa846f2465d712148c2";
    verify_password(Some(encoded), "correct-horse-battery-staple").expect("matches Node scrypt");
    assert!(verify_password(Some(encoded), "wrong-password-12345").is_err());
    assert!(verify_password(None, "correct-horse-battery-staple").is_err());

    let fresh = encode_password("another-valid-passphrase").expect("encode");
    verify_password(Some(&fresh), "another-valid-passphrase").expect("roundtrip");
}

#[test]
fn golden_sha256_and_hmac_room_bearer_parity_with_node() {
    let sha = digest_hex("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    assert_eq!(
        sha,
        "0f007385b6f9d4b7eeb2748605afe1a984a0a3bfa3f014d09e2a784ce9e5cd1a"
    );

    let bearer = derive_room_bearer(
        "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI",
        "Q0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0M",
        Uuid::parse_str("11111111-2222-3333-4444-555555555555").unwrap(),
        Uuid::parse_str("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee").unwrap(),
        "sender",
    )
    .expect("derive");
    assert_eq!(
        bearer.as_str(),
        "pvr_Z2bDgIxQUXjm5Fne_SGJSwvMOlcXT2_fvJs5OFOKWXs"
    );
}

#[test]
fn golden_x25519_hkdf_aes_gcm_envelopes_from_node() {
    let private_key = "MC4CAQAwBQYDK2VuBCIEIIilfMZRBVzLx8tcxDxduq3tpeh7OPvUeJoopV6tyDBM";
    let public_key = "70vV4o1m2bJzhGN1SO6lNzH-1i5Je8XZIT7q8HH_EAA";
    let request_id = "11111111-2222-3333-4444-555555555555";
    let binding = SlotBinding {
        proposal: "f31073c1-e23c-4df7-8043-36256483038a".to_string(),
        friend: "8e3a01ed-5d2a-41a9-84aa-d8757f0c04c0".to_string(),
        recipient_agent: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee".to_string(),
    };

    // Decrypt envelopes encrypted by Node's meeting-privacy.js
    let node_slot_box = "X9ATEJtgg2_b5ADYPolbV9KQGAFbT0oQLtoNvVFjtAnJXn16fjFS_PBp3HwHSmyC6axPPxUgQPUS6SzejYcz98cjS_ijh3anbb3pAO1H8q_1pLK4sxL7OzOgCf04dLMDSn8skXqDIqxe-jSSlYzm0pwTc70V";
    let slot = open_slot(node_slot_box, private_key, &binding).expect("open Node slot");
    assert_eq!(
        slot,
        SealedMeetingPayload::Single(MeetingSlot {
            start: "2026-12-01T23:00:00.000Z".to_string(),
            duration_minutes: 30,
        })
    );

    let node_opening_box = "oJfiEtoHkEGujB6I5teMaxU1A5vHLXgQpjKQ22Pxhg3qVpjqNPSU_P5bRNzlK0AzF4ILk773U856EF643d2e1NYZCvGoZEkPNFN5PKUySkojDc0GpIfna6s9KjaKKJkhvA";
    let opening =
        open_opening(node_opening_box, private_key, request_id).expect("open Node opening");
    assert_eq!(opening.as_str(), "I have a hospital appointment then.");

    let node_profile_box = "hBzyyye4yVL0uLgvRcPzVw21CW639xSv-K4PRzLD-AIi6JJNNOfn_Oi9UscJifQHRYyyIRo1m-_gBi-YJcCBjyFsJ6J-tSt9izGJFcabuIIgw5gkNmd1Sa7Qsi6hnzsvt_9VLsGiqTI";
    let profile = open_profile(node_profile_box, private_key, request_id, "sender")
        .expect("open Node profile");
    assert_eq!(profile.get("cuisine").map(|s| s.as_str()), Some("Japanese"));
    assert_eq!(
        profile.get("pv_free_busy").map(|s| s.as_str()),
        Some("free")
    );

    // Encrypt in Rust using Node's public key and decrypt with Node's private key
    let rust_slot = seal_slot(&slot, public_key, &binding).expect("seal slot");
    assert_eq!(open_slot(&rust_slot, private_key, &binding).unwrap(), slot);

    let rust_opening =
        seal_opening("Rust private opening", public_key, request_id).expect("seal opening");
    assert_eq!(
        open_opening(&rust_opening, private_key, request_id)
            .unwrap()
            .as_str(),
        "Rust private opening"
    );

    let mut map = BTreeMap::new();
    map.insert("cuisine".to_string(), "Thai".to_string());
    let rust_profile =
        seal_profile(&map, public_key, request_id, "receiver").expect("seal profile");
    let opened_profile = open_profile(&rust_profile, private_key, request_id, "receiver").unwrap();
    assert_eq!(
        opened_profile.get("cuisine").map(|s| s.as_str()),
        Some("Thai")
    );

    // Fresh Rust keypair roundtrip + wrong AAD fails
    let kp = MeetingKeyPair::generate();
    let sealed = seal_opening("secret", &kp.public_key, request_id).unwrap();
    assert!(open_opening(&sealed, &kp.private_key, "wrong-id").is_err());
}
