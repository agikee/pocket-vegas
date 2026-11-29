use std::collections::HashSet;

use chrono::{DateTime, Utc};
use pv_core::crypto::{MeetingSlot, seal_opening};
use serde_json::{Value, json};

use crate::conversation::ChatBinding;
use crate::error::{ConnError, Result};
use crate::meeting_slot::resolve_slot;

fn is_valid_day(day: &str) -> bool {
    let lower = day.to_ascii_lowercase();
    lower == "tomorrow"
        || lower == "today"
        || (day.len() == 10
            && day.as_bytes()[4] == b'-'
            && day.as_bytes()[7] == b'-'
            && day[0..4].bytes().all(|b| b.is_ascii_digit())
            && day[5..7].bytes().all(|b| b.is_ascii_digit())
            && day[8..10].bytes().all(|b| b.is_ascii_digit()))
}

fn is_valid_hhmm(time: &str) -> bool {
    if time.len() != 5 || time.as_bytes()[2] != b':' {
        return false;
    }
    let Ok(h) = time[0..2].parse::<u32>() else {
        return false;
    };
    let Ok(m) = time[3..5].parse::<u32>() else {
        return false;
    };
    h <= 23 && m <= 59
}

pub fn dinner_slots(
    day: &str,
    time_zone: &str,
    dinner_times: Option<&[String]>,
    duration_minutes: u32,
    now: DateTime<Utc>,
) -> Result<Vec<MeetingSlot>> {
    if !is_valid_day(day) {
        return Err(ConnError::new("Choose a dinner date, such as tomorrow."));
    }
    let default_times = vec![
        "18:00".to_string(),
        "19:00".to_string(),
        "20:00".to_string(),
    ];
    let times = dinner_times.unwrap_or(&default_times);
    let unique: HashSet<&str> = times.iter().map(String::as_str).collect();
    if times.is_empty()
        || times.len() > 6
        || unique.len() != times.len()
        || !times.iter().all(|t| is_valid_hhmm(t))
    {
        return Err(ConnError::new(
            "Choose one to six distinct local dinner times in HH:mm format.",
        ));
    }
    let mut slots = Vec::new();
    for time in times {
        match resolve_slot(
            &format!("{day} at {time}"),
            time_zone,
            duration_minutes,
            now,
        ) {
            Ok(slot) => slots.push(slot),
            Err(err) if err.message == "Choose a future start time." => continue,
            Err(err) => return Err(err),
        }
    }
    if slots.is_empty() {
        return Err(ConnError::new("Choose a date with a future dinner time."));
    }
    Ok(slots)
}

pub async fn send_opening(id: &str, chat: &ChatBinding, text: &str) -> Result<bool> {
    let path = format!("/meetings/{id}/opening");
    let info = chat.run(id, &path, "GET", None).await?;
    let Some(public_key) = info.get("publicKey").and_then(Value::as_str) else {
        return Ok(false);
    };
    let envelope = seal_opening(text, public_key, id)?;
    chat.run(id, &path, "POST", Some(&json!({ "envelope": envelope })))
        .await?;
    Ok(true)
}
