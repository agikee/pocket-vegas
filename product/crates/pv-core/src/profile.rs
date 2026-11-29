use std::collections::BTreeMap;

use serde_json::{Map, Value};
use zeroize::Zeroizing;

use crate::input::is_profile_key;
use crate::permission_catalog::{FREE_BUSY_FIELD, free_busy_value_json};

pub fn project_profile(
    source: &Map<String, Value>,
    allowed: &[String],
) -> BTreeMap<String, String> {
    let mut profile = BTreeMap::new();
    for key in allowed {
        if !is_profile_key(key)
            || matches!(key.as_str(), "room_opening" | "constructor" | "prototype")
            || (key != FREE_BUSY_FIELD && !source.contains_key(key))
        {
            continue;
        }
        let val = if key == FREE_BUSY_FIELD {
            free_busy_value_json(source).map(str::to_string)
        } else {
            source.get(key).and_then(Value::as_str).map(str::to_string)
        };
        if let Some(v) = val
            && !v.trim().is_empty()
            && v.len() <= 512
        {
            profile.insert(key.clone(), v);
            let encoded_len = serde_json::to_vec(&profile)
                .map(|b| b.len())
                .unwrap_or(usize::MAX);
            if encoded_len > 4096 {
                profile.remove(key);
            }
        }
    }
    profile
}

pub fn validate_profile_copy(
    copy: &BTreeMap<String, Zeroizing<String>>,
    allowed: &[String],
) -> BTreeMap<String, Zeroizing<String>> {
    let mut profile: BTreeMap<String, Zeroizing<String>> = BTreeMap::new();
    for key in allowed {
        if !is_profile_key(key)
            || matches!(key.as_str(), "room_opening" | "constructor" | "prototype")
            || (key != FREE_BUSY_FIELD && !copy.contains_key(key))
        {
            continue;
        }
        let val = if key == FREE_BUSY_FIELD {
            copy.get(FREE_BUSY_FIELD).and_then(|v| {
                if matches!(v.as_str(), "free" | "busy") {
                    Some(Zeroizing::new(v.as_str().to_string()))
                } else {
                    None
                }
            })
        } else {
            copy.get(key).cloned()
        };
        if let Some(v) = val
            && !v.trim().is_empty()
            && v.len() <= 512
        {
            profile.insert(key.clone(), v);
            // Measure serialized JSON size without copying values unnecessarily
            let size: usize = 2 + profile
                .iter()
                .enumerate()
                .map(|(idx, (k, val))| {
                    let comma = usize::from(idx > 0);
                    comma
                        + serde_json::to_string(k).map(|s| s.len()).unwrap_or(0)
                        + 1
                        + serde_json::to_string(val.as_str())
                            .map(|s| s.len())
                            .unwrap_or(0)
                })
                .sum::<usize>();
            if size > 4096 {
                profile.remove(key);
            }
        }
    }
    profile
}
