use std::collections::BTreeSet;

use serde_json::{Map, Value};
use uuid::Uuid;

use crate::error::{Problem, Result, ensure};

pub fn expect_object(body: &Value) -> Result<&Map<String, Value>> {
    body.as_object().ok_or_else(Problem::invalid_input)
}

pub fn fields<'a>(
    body: &'a Value,
    required: &[&str],
    optional: &[&str],
) -> Result<&'a Map<String, Value>> {
    let obj = expect_object(body)?;
    for &key in required {
        ensure(obj.contains_key(key), 400, "invalid_input")?;
    }
    for key in obj.keys() {
        let k = key.as_str();
        ensure(
            required.contains(&k) || optional.contains(&k),
            400,
            "invalid_input",
        )?;
    }
    Ok(obj)
}

pub fn string_val(value: Option<&Value>, min: usize, max: usize) -> Result<String> {
    let s = value
        .and_then(Value::as_str)
        .ok_or_else(Problem::invalid_input)?;
    let trimmed = s.trim();
    ensure(
        trimmed.chars().count() >= min && s.chars().count() <= max,
        400,
        "invalid_input",
    )?;
    ensure(
        !s.bytes()
            .any(|b| matches!(b, 0x00..=0x08 | 0x0b | 0x0c | 0x0e..=0x1f)),
        400,
        "invalid_input",
    )?;
    Ok(trimmed.to_string())
}

pub fn uuid_str(value: Option<&Value>) -> Result<Uuid> {
    let s = value
        .and_then(Value::as_str)
        .ok_or_else(Problem::invalid_input)?;
    parse_uuid(s)
}

pub fn parse_uuid(s: &str) -> Result<Uuid> {
    if s.len() != 36 {
        return Err(Problem::invalid_input());
    }
    let bytes = s.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        let valid = match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        };
        if !valid {
            return Err(Problem::invalid_input());
        }
    }
    Uuid::parse_str(s).map_err(|_| Problem::invalid_input())
}

pub fn choice<'a>(value: Option<&'a Value>, allowed: &[&str]) -> Result<&'a str> {
    let s = value
        .and_then(Value::as_str)
        .ok_or_else(Problem::invalid_input)?;
    ensure(allowed.contains(&s), 400, "invalid_input")?;
    Ok(s)
}

pub fn strings_set(value: Option<&Value>, allowed: &[&str]) -> Result<Vec<String>> {
    let arr = value
        .and_then(Value::as_array)
        .ok_or_else(Problem::invalid_input)?;
    ensure(arr.len() <= allowed.len(), 400, "invalid_input")?;
    let mut seen = BTreeSet::new();
    for item in arr {
        let s = item.as_str().ok_or_else(Problem::invalid_input)?;
        ensure(allowed.contains(&s), 400, "invalid_input")?;
        ensure(seen.insert(s.to_string()), 400, "invalid_input")?;
    }
    Ok(seen.into_iter().collect())
}

pub fn bool_val(value: Option<&Value>) -> Result<bool> {
    value
        .and_then(Value::as_bool)
        .ok_or_else(Problem::invalid_input)
}

pub fn i32_positive(value: Option<&Value>) -> Result<i32> {
    let n = value
        .and_then(Value::as_i64)
        .ok_or_else(Problem::invalid_input)?;
    ensure(n > 0 && n <= i32::MAX as i64, 400, "invalid_input")?;
    Ok(n as i32)
}

pub fn i32_range(value: Option<&Value>, min: i32, max: i32) -> Result<i32> {
    let n = value
        .and_then(Value::as_i64)
        .ok_or_else(Problem::invalid_input)?;
    ensure(n >= min as i64 && n <= max as i64, 400, "invalid_input")?;
    Ok(n as i32)
}

pub fn current_revision(revision: i32, supplied: Option<&Value>) -> Result<()> {
    let v = i32_positive(supplied)?;
    ensure(revision == v, 409, "stale_revision")
}

pub fn parse_handle(value: Option<&Value>, claim: bool) -> Result<String> {
    let s = string_val(value, 3, 41)?;
    let raw = s.strip_prefix('@').unwrap_or(&s);
    ensure(is_valid_handle_raw(raw), 400, "invalid_handle")?;
    let canonical = raw.to_ascii_lowercase();
    ensure(
        !claim || !canonical.starts_with("pv_"),
        400,
        "invalid_handle",
    )?;
    Ok(canonical)
}

pub fn is_valid_handle_raw(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if !(3..=40).contains(&bytes.len()) {
        return false;
    }
    bytes[0].is_ascii_alphabetic()
        && bytes[1..]
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || b == b'_')
}

pub fn is_canonical_handle(raw: &str) -> bool {
    is_valid_handle_raw(raw) && !raw.bytes().any(|b| b.is_ascii_uppercase())
}

pub const SUPPORTED_HOSTS: [&str; 12] = [
    "generic",
    "codex",
    "claude-desktop",
    "claude-code",
    "antigravity",
    "cursor",
    "windsurf",
    "vscode",
    "gemini-cli",
    "remote-mcp",
    "dots",
    "muse",
];

pub fn validate_auth_destination(raw: Option<&Value>) -> Result<String> {
    let s = raw
        .and_then(Value::as_str)
        .ok_or_else(Problem::invalid_input)?;
    if s == "desk" || s == "agents/link" {
        return Ok(s.to_string());
    }
    if let Some(slug) = s.strip_prefix("agents/link/") {
        ensure(SUPPORTED_HOSTS.contains(&slug), 400, "invalid_input")?;
        return Ok(s.to_string());
    }
    if let Some(handle) = s.strip_prefix("friends/add/@") {
        ensure(is_canonical_handle(handle), 400, "invalid_input")?;
        return Ok(s.to_string());
    }
    Err(Problem::invalid_input())
}

pub fn is_valid_email(email: &str) -> bool {
    if email.len() < 3 || email.len() > 254 {
        return false;
    }
    let parts: Vec<&str> = email.split('@').collect();
    if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
        return false;
    }
    if email.chars().any(char::is_whitespace) {
        return false;
    }
    let domain = parts[1];
    let dot_parts: Vec<&str> = domain.split('.').collect();
    dot_parts.len() >= 2 && dot_parts.iter().all(|p| !p.is_empty())
}

pub fn is_valid_strict_email(email: &str) -> bool {
    is_valid_email(email)
        && !email
            .bytes()
            .any(|b| matches!(b, b'<' | b'>' | b',' | b';' | b':' | b'"' | b'\\'))
}

pub fn is_token43(s: &str) -> bool {
    s.len() == 43
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_profile_key(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    bytes[0].is_ascii_lowercase()
        && bytes[1..]
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{SUPPORTED_HOSTS, validate_auth_destination};

    #[test]
    fn auth_destination_accepts_desk_agents_link_all_hosts_and_canonical_handles() {
        assert_eq!(
            validate_auth_destination(Some(&json!("desk"))).unwrap(),
            "desk"
        );
        assert_eq!(
            validate_auth_destination(Some(&json!("agents/link"))).unwrap(),
            "agents/link"
        );
        for host in SUPPORTED_HOSTS {
            let dest = format!("agents/link/{host}");
            assert_eq!(validate_auth_destination(Some(&json!(dest))).unwrap(), dest);
        }
        for handle in [
            "abc",
            "alice_42",
            "pv_0123456789abcdef0123456789abcdef",
            "a123456789012345678901234567890123456789",
        ] {
            let dest = format!("friends/add/@{handle}");
            assert_eq!(validate_auth_destination(Some(&json!(dest))).unwrap(), dest);
        }
    }

    #[test]
    fn auth_destination_rejects_invalid_and_unsafe_values() {
        let invalid = [
            json!(""),
            json!(" "),
            json!("desk "),
            json!(" desk"),
            json!("login"),
            json!("signup"),
            json!("agents/link/"),
            json!("agents/link/unknown"),
            json!("agents/link/Cursor"),
            json!("agents/link/cursor?x=1"),
            json!("agents/link/cursor#frag"),
            json!("agents/link/cursor/extra"),
            json!("friends/add/alice"),
            json!("friends/add/@"),
            json!("friends/add/@ab"),
            json!("friends/add/@1abc"),
            json!("friends/add/@_abc"),
            json!("friends/add/@Alice"),
            json!("friends/add/@alice-bob"),
            json!("friends/add/@alice/extra"),
            json!("friends/add/@alice?x=1"),
            json!("friends/add/@a1234567890123456789012345678901234567890"),
            json!("https://evil.example"),
            json!("//evil.example"),
            json!("javascript:alert(1)"),
            json!("../settings"),
            json!("desk\n"),
            json!(null),
            json!(123),
        ];
        for bad in invalid {
            let err = validate_auth_destination(Some(&bad)).unwrap_err();
            assert_eq!(err.status, 400, "expected 400 for {bad}");
            assert_eq!(
                err.code, "invalid_input",
                "expected invalid_input for {bad}"
            );
        }
        let missing = validate_auth_destination(None).unwrap_err();
        assert_eq!(missing.status, 400);
        assert_eq!(missing.code, "invalid_input");
    }
}
