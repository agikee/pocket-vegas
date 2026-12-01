use std::collections::BTreeMap;

use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit, Payload},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, SecondsFormat, Utc};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::RngCore;
use scrypt::{Params as ScryptParams, scrypt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use uuid::Uuid;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::error::{Problem, Result, ensure};

type HmacSha256 = Hmac<Sha256>;

/// Fixed 16-byte PKCS#8 DER header for an X25519 private key (RFC 8410):
/// SEQUENCE { INTEGER 0, SEQUENCE { OID 1.3.101.110 }, OCTET STRING (OCTET STRING 32 bytes) }
const X25519_PKCS8_PREFIX: [u8; 16] = [
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20,
];

pub fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(input);
    h.finalize().into()
}

pub fn digest_hex(secret: &str) -> String {
    hex::encode(sha256_bytes(secret.as_bytes()))
}

pub fn sha256_b64url(input: &str) -> String {
    URL_SAFE_NO_PAD.encode(sha256_bytes(input.as_bytes()))
}

pub fn random_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    let out = URL_SAFE_NO_PAD.encode(bytes);
    bytes.zeroize();
    out
}

pub fn constant_time_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

pub fn constant_time_eq_str(a: &str, b: &str) -> bool {
    constant_time_eq_bytes(&sha256_bytes(a.as_bytes()), &sha256_bytes(b.as_bytes()))
}

/// scrypt parameters matching Node's `{ N: 65536, r: 8, p: 1 }`: log_n = 16.
pub fn derive_scrypt_key(password: &str, salt: &[u8]) -> Result<Zeroizing<[u8; 32]>> {
    ensure(
        !password.is_empty() && password.len() <= 512,
        400,
        "invalid_input",
    )?;
    let params = ScryptParams::new(16, 8, 1, 32).map_err(|_| Problem::new(500, "scrypt_params"))?;
    let mut out = Zeroizing::new([0u8; 32]);
    scrypt(password.as_bytes(), salt, &params, &mut *out)
        .map_err(|_| Problem::new(500, "scrypt_failed"))?;
    Ok(out)
}

pub fn encode_password(password: &str) -> Result<String> {
    ensure(password.chars().count() >= 12, 400, "password_too_short")?;
    let mut salt = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut salt);
    let derived = derive_scrypt_key(password, &salt)?;
    Ok(format!(
        "s1:{}:{}",
        hex::encode(salt),
        hex::encode(*derived)
    ))
}

pub fn verify_password(stored_hash: Option<&str>, password: &str) -> Result<()> {
    let fallback = "s1:00000000000000000000000000000000:0000000000000000000000000000000000000000000000000000000000000000";
    let target = stored_hash.unwrap_or(fallback);
    let mut parts = target.split(':');
    let version = parts.next().unwrap_or("");
    let salt_hex = parts.next().unwrap_or("");
    let expected_hex = parts.next().unwrap_or("");
    ensure(
        version == "s1" && parts.next().is_none(),
        401,
        "invalid_credentials",
    )?;
    let salt = hex::decode(salt_hex).map_err(|_| Problem::unauthorized("invalid_credentials"))?;
    let expected =
        hex::decode(expected_hex).map_err(|_| Problem::unauthorized("invalid_credentials"))?;
    let derived = derive_scrypt_key(password, &salt)?;
    let matches = constant_time_eq_bytes(&*derived, &expected) && stored_hash.is_some();
    ensure(matches, 401, "invalid_credentials")
}

pub fn hmac_sha256_b64url(key: &[u8], data: &[u8]) -> Result<String> {
    let mut mac =
        <HmacSha256 as Mac>::new_from_slice(key).map_err(|_| Problem::new(500, "hmac_error"))?;
    mac.update(data);
    let raw: [u8; 32] = mac.finalize().into_bytes().into();
    let result = Zeroizing::new(raw);
    Ok(URL_SAFE_NO_PAD.encode(*result))
}

/// Wire-compatible conversation room bearer derivation (`conversations.js` `derive()`).
pub fn derive_room_bearer(
    proof: &str,
    nonce: &str,
    request_id: Uuid,
    agent_id: Uuid,
    side: &str,
) -> Result<Zeroizing<String>> {
    let key = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(proof)
            .map_err(|_| Problem::invalid_input())?,
    );
    let payload = serde_json::to_string(&(
        "pocketvegas.room.1",
        nonce,
        request_id.to_string(),
        agent_id.to_string(),
        side,
    ))
    .map_err(|_| Problem::new(500, "serialize_error"))?;
    let sig = hmac_sha256_b64url(&key, payload.as_bytes())?;
    Ok(Zeroizing::new(format!("pvr_{sig}")))
}

pub fn decode_b64url_exact(value: &str, min: usize, max: usize) -> Result<Vec<u8>> {
    let max_chars = 4 * max.div_ceil(3);
    ensure(value.len() <= max_chars, 400, "invalid_input")?;
    let data = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| Problem::invalid_input())?;
    ensure(
        data.len() >= min && data.len() <= max && URL_SAFE_NO_PAD.encode(&data) == value,
        400,
        "invalid_input",
    )?;
    Ok(data)
}

#[derive(Debug, Clone, Serialize, Deserialize, Zeroize, ZeroizeOnDrop)]
pub struct MeetingKeyPair {
    #[serde(rename = "privateKey")]
    pub private_key: String,
    #[serde(rename = "publicKey")]
    #[zeroize(skip)]
    pub public_key: String,
}

impl MeetingKeyPair {
    pub fn generate() -> Self {
        let mut raw = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut raw);
        let secret = StaticSecret::from(raw);
        let public = PublicKey::from(&secret);
        let mut pkcs8 = [0u8; 48];
        pkcs8[..16].copy_from_slice(&X25519_PKCS8_PREFIX);
        pkcs8[16..].copy_from_slice(secret.as_bytes());
        let private_key = URL_SAFE_NO_PAD.encode(pkcs8);
        let public_key = URL_SAFE_NO_PAD.encode(public.as_bytes());
        raw.zeroize();
        pkcs8.zeroize();
        Self {
            private_key,
            public_key,
        }
    }
}

fn decode_x25519_private(pkcs8_b64: &str) -> Result<StaticSecret> {
    let der = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(pkcs8_b64)
            .map_err(|_| Problem::bad_request("invalid_key"))?,
    );
    ensure(
        der.len() == 48 && der[..16] == X25519_PKCS8_PREFIX,
        400,
        "invalid_key",
    )?;
    let mut raw = Zeroizing::new([0u8; 32]);
    raw.copy_from_slice(&der[16..]);
    Ok(StaticSecret::from(*raw))
}

fn decode_x25519_public(b64: &str) -> Result<PublicKey> {
    let bytes = decode_b64url_exact(b64, 32, 32)?;
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&bytes);
    Ok(PublicKey::from(arr))
}

fn derive_box_key(
    secret: &StaticSecret,
    peer_b64: &str,
    aad: &[u8],
) -> Result<Zeroizing<[u8; 32]>> {
    let peer = decode_x25519_public(peer_b64)?;
    let shared = secret.diffie_hellman(&peer);
    ensure(shared.was_contributory(), 400, "invalid_key")?;
    let hk = Hkdf::<Sha256>::new(Some(&[]), shared.as_bytes());
    let mut okm = Zeroizing::new([0u8; 32]);
    hk.expand(aad, &mut *okm)
        .map_err(|_| Problem::bad_request("hkdf_failed"))?;
    Ok(okm)
}

fn encrypt_box<T: Serialize>(value: &T, peer_pub_b64: &str, aad: &[u8]) -> Result<String> {
    let mut eph_raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut eph_raw);
    let eph_secret = StaticSecret::from(eph_raw);
    eph_raw.zeroize();
    let eph_pub = PublicKey::from(&eph_secret);

    let key = derive_box_key(&eph_secret, peer_pub_b64, aad)?;
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let cipher = Aes256Gcm::new_from_slice(&*key).map_err(|_| Problem::new(500, "cipher_init"))?;
    let plaintext =
        Zeroizing::new(serde_json::to_vec(value).map_err(|_| Problem::new(500, "json_encode"))?);
    let ciphertext_and_tag = cipher
        .encrypt(
            Nonce::from_slice(&iv),
            Payload {
                msg: &plaintext,
                aad,
            },
        )
        .map_err(|_| Problem::new(500, "encrypt_failed"))?;
    // Node format: [eph_pub(32) | iv(12) | tag(16) | ciphertext(N)]
    // aes-gcm crate appends tag at the end: [ciphertext(N) | tag(16)]
    let split = ciphertext_and_tag.len() - 16;
    let (body, tag) = ciphertext_and_tag.split_at(split);
    let mut out = Vec::with_capacity(60 + body.len());
    out.extend_from_slice(eph_pub.as_bytes());
    out.extend_from_slice(&iv);
    out.extend_from_slice(tag);
    out.extend_from_slice(body);
    Ok(URL_SAFE_NO_PAD.encode(out))
}

fn decrypt_box<T: for<'de> Deserialize<'de>>(
    envelope: &str,
    private_key_b64: &str,
    aad: &[u8],
    max_len: usize,
) -> Result<T> {
    let raw = URL_SAFE_NO_PAD
        .decode(envelope)
        .map_err(|_| Problem::bad_request("invalid_envelope"))?;
    ensure(
        raw.len() >= 61 && raw.len() <= max_len,
        400,
        "invalid_envelope",
    )?;
    let eph_pub = URL_SAFE_NO_PAD.encode(&raw[0..32]);
    let iv = &raw[32..44];
    let tag = &raw[44..60];
    let body = &raw[60..];

    let secret = decode_x25519_private(private_key_b64)?;
    let key = derive_box_key(&secret, &eph_pub, aad)?;
    let cipher = Aes256Gcm::new_from_slice(&*key).map_err(|_| Problem::new(500, "cipher_init"))?;

    let mut combined = Vec::with_capacity(body.len() + 16);
    combined.extend_from_slice(body);
    combined.extend_from_slice(tag);
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(iv),
                Payload {
                    msg: &combined,
                    aad,
                },
            )
            .map_err(|_| Problem::bad_request("invalid_envelope"))?,
    );
    serde_json::from_slice(&plaintext).map_err(|_| Problem::bad_request("invalid_envelope"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MeetingSlot {
    pub start: String,
    #[serde(rename = "durationMinutes")]
    pub duration_minutes: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SealedMeetingPayload {
    Single(MeetingSlot),
    Multi { slots: Vec<MeetingSlot> },
}

#[derive(Debug, Clone)]
pub struct SlotBinding {
    pub proposal: String,
    pub friend: String,
    pub recipient_agent: String,
}

fn slot_aad(binding: &SlotBinding) -> Vec<u8> {
    serde_json::to_vec(&(
        "pocketvegas.meeting.v1",
        &binding.proposal,
        &binding.friend,
        &binding.recipient_agent,
    ))
    .expect("tuple serialization cannot fail")
}

pub fn is_valid_slot(slot: &MeetingSlot) -> bool {
    if !(1..=1440).contains(&slot.duration_minutes) {
        return false;
    }
    let b = slot.start.as_bytes();
    // Exact format: YYYY-MM-DDTHH:MM:00.000Z (24 chars)
    if b.len() != 24
        || &b[16..] != b":00.000Z"
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
    {
        return false;
    }
    match DateTime::parse_from_rfc3339(&slot.start) {
        Ok(dt) => {
            dt.with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Millis, true)
                == slot.start
        }
        Err(_) => false,
    }
}

pub fn seal_slot(
    payload: &SealedMeetingPayload,
    peer_pub: &str,
    binding: &SlotBinding,
) -> Result<String> {
    encrypt_box(payload, peer_pub, &slot_aad(binding))
}

pub fn open_slot(
    envelope: &str,
    private_key: &str,
    binding: &SlotBinding,
) -> Result<SealedMeetingPayload> {
    let val: serde_json::Value = decrypt_box(envelope, private_key, &slot_aad(binding), 512)?;
    let obj = val
        .as_object()
        .ok_or_else(|| Problem::bad_request("invalid_meeting_proposal"))?;
    if obj.len() == 2 && obj.contains_key("start") && obj.contains_key("durationMinutes") {
        let slot: MeetingSlot = serde_json::from_value(val)
            .map_err(|_| Problem::bad_request("invalid_meeting_proposal"))?;
        ensure(is_valid_slot(&slot), 400, "invalid_meeting_proposal")?;
        return Ok(SealedMeetingPayload::Single(slot));
    }
    if obj.len() == 1 && obj.contains_key("slots") {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Multi {
            slots: Vec<MeetingSlot>,
        }
        let multi: Multi = serde_json::from_value(val)
            .map_err(|_| Problem::bad_request("invalid_meeting_proposal"))?;
        ensure(
            (1..=6).contains(&multi.slots.len()) && multi.slots.iter().all(is_valid_slot),
            400,
            "invalid_meeting_proposal",
        )?;
        let unique: std::collections::HashSet<&str> =
            multi.slots.iter().map(|s| s.start.as_str()).collect();
        ensure(
            unique.len() == multi.slots.len(),
            400,
            "invalid_meeting_proposal",
        )?;
        return Ok(SealedMeetingPayload::Multi { slots: multi.slots });
    }
    Err(Problem::bad_request("invalid_meeting_proposal"))
}

/// Ordered labels intentionally shared by the proposer. The authority revision
/// and the option count are authenticated together with both route identities.
pub struct ShortlistBinding<'a> {
    pub proposal: &'a str,
    pub friend: &'a str,
    pub recipient_agent: &'a str,
    pub route_version: &'a str,
    pub count: usize,
}

impl ShortlistBinding<'_> {
    fn aad(&self) -> Vec<u8> {
        serde_json::to_vec(&(
            "pocketvegas.shortlist.v1",
            self.proposal,
            self.friend,
            self.recipient_agent,
            self.route_version,
            self.count,
        ))
        .expect("tuple serialization cannot fail")
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Shortlist {
    labels: Vec<String>,
    padding: String,
}

const SHORTLIST_BYTES: usize = 1500;

pub fn validate_shortlist(labels: &[String]) -> Result<()> {
    let mut seen = std::collections::HashSet::new();
    ensure(
        (2..=8).contains(&labels.len())
            && labels.iter().all(|s| {
                !s.is_empty()
                    && s.len() <= 80
                    && s == s.trim()
                    && !s.chars().any(char::is_control)
                    && seen.insert(s.to_lowercase())
            }),
        400,
        "invalid_shortlist",
    )
}

pub fn seal_shortlist(
    labels: &[String],
    peer_pub: &str,
    binding: &ShortlistBinding<'_>,
) -> Result<String> {
    validate_shortlist(labels)?;
    ensure(binding.count == labels.len(), 400, "invalid_shortlist")?;
    let mut value = Shortlist {
        labels: labels.to_vec(),
        padding: String::new(),
    };
    let length = serde_json::to_vec(&value)
        .map_err(|_| Problem::new(500, "json"))?
        .len();
    let spare = SHORTLIST_BYTES
        .checked_sub(length)
        .ok_or_else(|| Problem::bad_request("invalid_shortlist"))?;
    value.padding = " ".repeat(spare);
    encrypt_box(&value, peer_pub, &binding.aad())
}

pub fn open_shortlist(
    envelope: &str,
    private_key: &str,
    binding: &ShortlistBinding<'_>,
) -> Result<Vec<String>> {
    let raw_len = SHORTLIST_BYTES + 60;
    ensure(
        envelope.len() == (raw_len * 4).div_ceil(3),
        400,
        "invalid_shortlist",
    )?;
    let value: Shortlist = decrypt_box(envelope, private_key, &binding.aad(), raw_len)?;
    validate_shortlist(&value.labels)?;
    ensure(
        value.labels.len() == binding.count,
        400,
        "invalid_shortlist",
    )?;
    Ok(value.labels)
}

fn opening_aad(request_id: &str) -> Vec<u8> {
    serde_json::to_vec(&("pocketvegas.room-opening.v1", request_id, "receiver"))
        .expect("tuple serialization cannot fail")
}

pub fn seal_opening(text: &str, peer_pub: &str, request_id: &str) -> Result<String> {
    encrypt_box(&text, peer_pub, &opening_aad(request_id))
}

pub fn open_opening(
    envelope: &str,
    private_key: &str,
    request_id: &str,
) -> Result<Zeroizing<String>> {
    let text: String = decrypt_box(envelope, private_key, &opening_aad(request_id), 3200)?;
    let text = Zeroizing::new(text);
    ensure(
        !text.trim().is_empty() && text.len() <= 512,
        400,
        "invalid_room_opening",
    )?;
    Ok(text)
}

fn profile_aad(request_id: &str, side: &str) -> Vec<u8> {
    serde_json::to_vec(&("pv.delegate-profile.v1", request_id, side))
        .expect("tuple serialization cannot fail")
}

pub fn seal_profile(
    profile: &BTreeMap<String, String>,
    peer_pub: &str,
    request_id: &str,
    side: &str,
) -> Result<String> {
    encrypt_box(profile, peer_pub, &profile_aad(request_id, side))
}

pub fn open_profile(
    envelope: &str,
    private_key: &str,
    request_id: &str,
    side: &str,
) -> Result<BTreeMap<String, Zeroizing<String>>> {
    let raw: serde_json::Value =
        decrypt_box(envelope, private_key, &profile_aad(request_id, side), 5200)?;
    let obj = raw
        .as_object()
        .ok_or_else(|| Problem::bad_request("invalid_profile"))?;
    let mut map = BTreeMap::new();
    for (k, v) in obj {
        if let Some(s) = v.as_str() {
            map.insert(k.clone(), Zeroizing::new(s.to_string()));
        }
    }
    Ok(map)
}

#[cfg(test)]
mod shortlist_tests {
    use super::*;

    #[test]
    fn offered_labels_round_trip_only_under_the_original_pinned_route() {
        let keys = MeetingKeyPair::generate();
        let other_keys = MeetingKeyPair::generate();
        let labels = vec!["Thai".to_string(), "寿司".to_string(), "Tacos".to_string()];
        let binding = ShortlistBinding {
            proposal: "proposal-a",
            friend: "friend-a",
            recipient_agent: "agent-b",
            route_version: "pinned-version",
            count: 3,
        };
        let sealed = seal_shortlist(&labels, &keys.public_key, &binding).unwrap();
        assert_eq!(
            open_shortlist(&sealed, &keys.private_key, &binding).unwrap(),
            labels
        );
        assert!(open_shortlist(&sealed, &other_keys.private_key, &binding).is_err());
        for changed in [
            ShortlistBinding {
                proposal: "proposal-b",
                ..binding
            },
            ShortlistBinding {
                friend: "other-friend",
                ..binding
            },
            ShortlistBinding {
                recipient_agent: "another-agent",
                ..binding
            },
            ShortlistBinding {
                route_version: "later-version",
                ..binding
            },
            ShortlistBinding {
                count: 2,
                ..binding
            },
        ] {
            assert!(open_shortlist(&sealed, &keys.private_key, &changed).is_err());
        }
        let maximum: Vec<_> = (0..8).map(|i| format!("{i}{}", "\"".repeat(79))).collect();
        let wide = seal_shortlist(
            &maximum,
            &keys.public_key,
            &ShortlistBinding {
                count: 8,
                ..binding
            },
        )
        .unwrap();
        assert_eq!(sealed.len(), wide.len());
    }

    #[test]
    fn labels_are_bounded_and_unambiguous_before_and_after_sealing() {
        for invalid in [
            vec!["One".into()],
            vec!["SUSHI".into(), "sushi".into()],
            vec!["".into(), "B".into()],
            vec![" leading".into(), "B".into()],
            vec!["a\nb".into(), "B".into()],
            vec!["寿".repeat(27), "B".into()],
            (0..9).map(|n| n.to_string()).collect(),
        ] {
            assert!(validate_shortlist(&invalid).is_err());
        }
    }
}
