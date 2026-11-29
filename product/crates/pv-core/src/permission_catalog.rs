use std::collections::{BTreeMap, BTreeSet};

use crate::input::is_profile_key;

pub const FREE_BUSY_FIELD: &str = "pv_free_busy";
pub const BUSY_KEYS: [&str; 3] = ["free_busy", "availability", "availability_status"];

const CATEGORIES: [&[&str]; 5] = [
    &[
        "food preferences",
        "dietary preferences",
        "food preference",
        "dietary preference",
        "dining preferences",
    ],
    &[
        "cuisine",
        "favorite cuisine",
        "favourite cuisine",
        "cuisine preferences",
    ],
    &["budget", "spending budget"],
    &[
        "appointment details",
        "appointment titles",
        "event titles",
        "event details",
    ],
    &[
        "availability",
        "free busy",
        "free or busy",
        "free/busy",
        "availability status",
    ],
];

pub fn allowed_source_key(k: &str) -> bool {
    is_profile_key(k)
        && !matches!(
            k,
            "constructor"
                | "prototype"
                | "room_opening"
                | "pv_independent_fields"
                | FREE_BUSY_FIELD
        )
}

pub fn normalize_phrase(s: &str) -> String {
    let lower = s.to_ascii_lowercase();
    let trimmed = lower.trim();
    let without_my = trimmed
        .strip_prefix("my ")
        .or_else(|| {
            if trimmed.starts_with("my") && trimmed.chars().nth(2).is_some_and(char::is_whitespace)
            {
                Some(trimmed[2..].trim_start())
            } else {
                None
            }
        })
        .unwrap_or(trimmed);
    let replaced: String = without_my
        .chars()
        .map(|c| if c == '_' || c == '-' { ' ' } else { c })
        .collect();
    replaced.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn names_for(phrase: &str) -> Vec<String> {
    let text = normalize_phrase(phrase);
    for group in CATEGORIES {
        if group.contains(&text.as_str()) {
            return group.iter().map(|s| (*s).to_string()).collect();
        }
    }
    vec![text]
}

pub fn known_category(phrase: &str) -> bool {
    let text = normalize_phrase(phrase);
    CATEGORIES
        .iter()
        .any(|group| group.contains(&text.as_str()))
}

pub fn field_label(key: &str) -> String {
    if key == FREE_BUSY_FIELD {
        "free/busy availability".to_string()
    } else {
        key.replace('_', " ")
    }
}

pub fn source_keys<I, S>(keys: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let set: BTreeSet<String> = keys
        .into_iter()
        .map(|k| k.as_ref().to_string())
        .filter(|k| allowed_source_key(k))
        .collect();
    set.into_iter().collect()
}

pub fn requested_source_keys(fields: &[String]) -> Vec<String> {
    let mut out = BTreeSet::new();
    for key in fields {
        if key == FREE_BUSY_FIELD {
            for bk in BUSY_KEYS {
                out.insert(bk.to_string());
            }
        } else if key != "room_opening" {
            out.insert(key.clone());
        }
    }
    out.into_iter().collect()
}

pub fn free_busy_value<V: AsRef<str>>(source: &BTreeMap<String, V>) -> Option<&'static str> {
    let present: Vec<&str> = BUSY_KEYS
        .iter()
        .copied()
        .filter(|k| source.contains_key(*k))
        .collect();
    if present.len() != 1 {
        return None;
    }
    let val = source.get(present[0])?.as_ref().trim().to_ascii_lowercase();
    match val.as_str() {
        "free" | "available" => Some("free"),
        "busy" | "unavailable" => Some("busy"),
        _ => None,
    }
}

pub fn free_busy_value_json(
    source: &serde_json::Map<String, serde_json::Value>,
) -> Option<&'static str> {
    let present: Vec<&str> = BUSY_KEYS
        .iter()
        .copied()
        .filter(|k| source.contains_key(*k))
        .collect();
    if present.len() != 1 {
        return None;
    }
    let val = source
        .get(present[0])?
        .as_str()?
        .trim()
        .to_ascii_lowercase();
    match val.as_str() {
        "free" | "available" => Some("free"),
        "busy" | "unavailable" => Some("busy"),
        _ => None,
    }
}

pub fn resolve_category(phrase: &str, keys: &[String], remove: bool) -> Vec<String> {
    let terms = names_for(phrase);
    if terms.iter().any(|t| t == "free busy") {
        if remove {
            return keys
                .iter()
                .filter(|k| k.as_str() == FREE_BUSY_FIELD || BUSY_KEYS.contains(&k.as_str()))
                .cloned()
                .collect();
        }
        return if keys.iter().any(|k| k == FREE_BUSY_FIELD) {
            vec![FREE_BUSY_FIELD.to_string()]
        } else {
            vec![]
        };
    }
    keys.iter()
        .filter(|key| terms.contains(&normalize_phrase(key)))
        .cloned()
        .collect()
}
