use std::collections::HashMap;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use chrono::{DateTime, NaiveDateTime, Utc};
use reqwest::{Client, Method};
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;
use uuid::Uuid;

use crate::error::{ConnError, Result};

#[derive(Debug, Clone, Deserialize)]
pub struct CaldavConfig {
    #[serde(rename = "calendarUrl")]
    pub calendar_url: String,
    pub username: String,
    pub password: String,
    pub organizer: String,
    #[serde(default)]
    pub contacts: HashMap<String, String>,
}

fn utc_ics(dt: DateTime<Utc>) -> String {
    dt.format("%Y%m%dT%H%M%SZ").to_string()
}

fn unfold_lines(body: &str) -> Vec<String> {
    let mut unfolded = String::with_capacity(body.len());
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r'
            && i + 2 < bytes.len()
            && bytes[i + 1] == b'\n'
            && matches!(bytes[i + 2], b' ' | b'\t')
        {
            i += 3;
            continue;
        }
        if bytes[i] == b'\n' && i + 1 < bytes.len() && matches!(bytes[i + 1], b' ' | b'\t') {
            i += 2;
            continue;
        }
        unfolded.push(bytes[i] as char);
        i += 1;
    }
    unfolded.lines().map(str::to_string).collect()
}

fn valid_email(value: &str) -> Result<String> {
    let Some((local, domain)) = value.split_once('@') else {
        return Err(ConnError::new("Invalid local calendar address"));
    };
    let ok_local = !local.is_empty()
        && local
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".!#$%&'*+/=?^_`{|}~-".contains(&b));
    let ok_domain = !domain.is_empty()
        && domain
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'));
    if !ok_local || !ok_domain {
        return Err(ConnError::new("Invalid local calendar address"));
    }
    Ok(value.to_ascii_lowercase())
}

fn component_properties(body: &str, component: &str) -> Result<Vec<Vec<String>>> {
    let mut groups: Vec<Vec<String>> = Vec::new();
    let mut selected: Option<usize> = None;
    let mut stack: Vec<String> = Vec::new();

    for line in unfold_lines(body) {
        if let Some(rest) = line.strip_prefix("BEGIN:").or_else(|| {
            if line.len() >= 6 && line[..6].eq_ignore_ascii_case("BEGIN:") {
                Some(&line[6..])
            } else {
                None
            }
        }) {
            let name = rest.to_ascii_uppercase();
            stack.push(name.clone());
            if name == component && stack.len() == 2 && stack[0] == "VCALENDAR" {
                groups.push(Vec::new());
                selected = Some(groups.len() - 1);
            }
        } else if let Some(rest) = line.strip_prefix("END:").or_else(|| {
            if line.len() >= 4 && line[..4].eq_ignore_ascii_case("END:") {
                Some(&line[4..])
            } else {
                None
            }
        }) {
            let name = rest.to_ascii_uppercase();
            if stack.pop().as_deref() != Some(name.as_str()) {
                return Err(ConnError::new("Incomplete calendar response"));
            }
            if name == component {
                selected = None;
            }
        } else if let Some(idx) = selected
            && stack.len() == 2
        {
            groups[idx].push(line);
        }
    }
    if !stack.is_empty() {
        return Err(ConnError::new("Incomplete calendar response"));
    }
    Ok(groups)
}

#[derive(Debug)]
struct IcsProp {
    name: String,
    params: Vec<(String, String)>,
    value: String,
}

fn parse_property(line: &str) -> Option<IcsProp> {
    let mut quoted = false;
    let mut field = String::new();
    let mut fields: Vec<String> = Vec::new();

    for (i, ch) in line.char_indices() {
        if ch == '"' {
            quoted = !quoted;
        }
        if !quoted && (ch == ';' || ch == ':') {
            fields.push(std::mem::take(&mut field));
            if ch == ':' {
                let name = fields.first()?.to_ascii_uppercase();
                let params = fields[1..]
                    .iter()
                    .map(|p| {
                        let (k, v) = p.split_once('=').unwrap_or((p.as_str(), ""));
                        let unquoted = v
                            .strip_prefix('"')
                            .and_then(|s| s.strip_suffix('"'))
                            .unwrap_or(v);
                        (k.to_ascii_uppercase(), unquoted.to_string())
                    })
                    .collect();
                return Some(IcsProp {
                    name,
                    params,
                    value: line[i + 1..].to_string(),
                });
            }
        } else {
            field.push(ch);
        }
    }
    None
}

fn period_instant(value: &str) -> Result<i64> {
    if value.len() != 16 || !value.ends_with('Z') {
        return Err(ConnError::new("Invalid free/busy timestamp"));
    }
    let dt = NaiveDateTime::parse_from_str(value, "%Y%m%dT%H%M%SZ")
        .map_err(|_| ConnError::new("Invalid free/busy timestamp"))?
        .and_utc();
    if utc_ics(dt) != value {
        return Err(ConnError::new("Invalid free/busy timestamp"));
    }
    Ok(dt.timestamp_millis())
}

fn parse_iso_duration_ms(s: &str) -> Result<i64> {
    let Some(rest) = s.strip_prefix('P') else {
        return Err(ConnError::new("Invalid free/busy duration"));
    };
    if rest.is_empty() || s.ends_with('T') {
        return Err(ConnError::new("Invalid free/busy duration"));
    }
    let mut total_secs: i64 = 0;
    let mut in_time = false;
    let mut num = String::new();
    for ch in rest.chars() {
        if ch.is_ascii_digit() {
            num.push(ch);
        } else if ch == 'T' && !in_time && num.is_empty() {
            in_time = true;
        } else {
            let n: i64 = num
                .parse()
                .map_err(|_| ConnError::new("Invalid free/busy duration"))?;
            num.clear();
            let mult = match (in_time, ch) {
                (false, 'W') => 7 * 86_400,
                (false, 'D') => 86_400,
                (true, 'H') => 3600,
                (true, 'M') => 60,
                (true, 'S') => 1,
                _ => return Err(ConnError::new("Invalid free/busy duration")),
            };
            total_secs = total_secs
                .checked_add(
                    n.checked_mul(mult)
                        .ok_or_else(|| ConnError::new("Invalid free/busy duration"))?,
                )
                .ok_or_else(|| ConnError::new("Invalid free/busy duration"))?;
        }
    }
    if !num.is_empty() {
        return Err(ConnError::new("Invalid free/busy duration"));
    }
    total_secs
        .checked_mul(1000)
        .ok_or_else(|| ConnError::new("Invalid free/busy duration"))
}

fn period_overlaps(value: &str, start_ms: i64, end_ms: i64) -> Result<bool> {
    let mut parts = value.split('/');
    let (Some(p0), Some(p1), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err(ConnError::new("Invalid free/busy period"));
    };
    let from = period_instant(p0)?;
    let until = if p1.starts_with('P') {
        from.checked_add(parse_iso_duration_ms(p1)?)
            .ok_or_else(|| ConnError::new("Invalid free/busy end"))?
    } else {
        period_instant(p1)?
    };
    if until <= from {
        return Err(ConnError::new("Invalid free/busy end"));
    }
    Ok(from < end_ms && until > start_ms)
}

struct ExpectedEvent<'a> {
    uid: &'a str,
    start: &'a str,
    end: &'a str,
    organizer: &'a str,
    attendee: &'a str,
}

fn event_identity(body: &str, expected: &ExpectedEvent<'_>) -> Result<bool> {
    let groups = component_properties(body, "VEVENT")?;
    if groups.len() != 1 {
        return Ok(false);
    }
    let mut props = Vec::with_capacity(groups[0].len());
    for line in &groups[0] {
        match parse_property(line) {
            Some(p) => props.push(p),
            None => return Ok(false),
        }
    }
    let sole = |name: &str| -> Option<&IcsProp> {
        let mut iter = props.iter().filter(|p| p.name == name);
        let first = iter.next()?;
        if iter.next().is_some() {
            return None;
        }
        Some(first)
    };

    let (Some(uid), Some(dtstart), Some(dtend), Some(org), Some(att)) = (
        sole("UID"),
        sole("DTSTART"),
        sole("DTEND"),
        sole("ORGANIZER"),
        sole("ATTENDEE"),
    ) else {
        return Ok(false);
    };

    if uid.value != expected.uid
        || dtstart.value != expected.start
        || dtend.value != expected.end
        || org.value.to_ascii_lowercase() != format!("mailto:{}", expected.organizer)
        || att.value.to_ascii_lowercase() != format!("mailto:{}", expected.attendee)
    {
        return Ok(false);
    }
    if props
        .iter()
        .any(|p| p.name == "STATUS" && p.value.eq_ignore_ascii_case("CANCELLED"))
    {
        return Ok(false);
    }
    if att
        .params
        .iter()
        .any(|(k, v)| k == "PARTSTAT" && v.eq_ignore_ascii_case("DECLINED"))
    {
        return Ok(false);
    }
    let statuses: Vec<&str> = att
        .params
        .iter()
        .filter(|(k, _)| k == "SCHEDULE-STATUS")
        .map(|(_, v)| v.as_str())
        .collect();
    if statuses.len() != 1 {
        return Ok(false);
    }
    let st = statuses[0];
    let ok_2x = st
        .strip_prefix("2.")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()));
    Ok(st == "1.2" || ok_2x)
}

pub async fn caldav(config: &CaldavConfig, input: &Value) -> Result<Value> {
    let mut calendar = Url::parse(&config.calendar_url)
        .map_err(|_| ConnError::new("Use HTTPS or loopback for the private calendar"))?;
    let host = calendar.host_str().unwrap_or("");
    let scheme_ok = calendar.scheme() == "https"
        || (calendar.scheme() == "http" && matches!(host, "localhost" | "127.0.0.1" | "[::1]"));
    if !calendar.username().is_empty()
        || calendar.password().is_some()
        || calendar.query().is_some()
        || calendar.fragment().is_some()
        || !scheme_ok
    {
        return Err(ConnError::new(
            "Use HTTPS or loopback for the private calendar",
        ));
    }
    if !calendar.path().ends_with('/') {
        let p = format!("{}/", calendar.path());
        calendar.set_path(&p);
    }

    let auth = format!(
        "Basic {}",
        BASE64.encode(format!("{}:{}", config.username, config.password))
    );
    let http = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|e| ConnError::new(e.to_string()))?;

    let slot = &input["slot"];
    let start_str = slot
        .get("start")
        .and_then(Value::as_str)
        .ok_or_else(|| ConnError::new("Invalid slot"))?;
    let duration_minutes = slot
        .get("durationMinutes")
        .and_then(Value::as_u64)
        .filter(|&d| (1..=1440).contains(&d))
        .ok_or_else(|| ConnError::new("Invalid slot"))?;
    let start_dt = DateTime::parse_from_rfc3339(start_str)
        .map_err(|_| ConnError::new("Invalid slot"))?
        .with_timezone(&Utc);
    let start_ms = start_dt.timestamp_millis();
    let end_ms = start_ms + (duration_minutes as i64) * 60_000;
    let end_dt =
        DateTime::from_timestamp_millis(end_ms).ok_or_else(|| ConnError::new("Invalid slot"))?;
    let start = utc_ics(start_dt);
    let end = utc_ics(end_dt);

    let check_free = || async {
        let body = format!(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\
             <c:free-busy-query xmlns:c=\"urn:ietf:params:xml:ns:caldav\">\
             <c:time-range start=\"{start}\" end=\"{end}\"/></c:free-busy-query>"
        );
        let report_method = Method::from_bytes(b"REPORT").unwrap();
        let resp = http
            .request(report_method, calendar.clone())
            .header("Authorization", &auth)
            .header("Content-Type", "application/xml; charset=utf-8")
            .header("Depth", "1")
            .body(body)
            .send()
            .await
            .map_err(|_| ConnError::new("Free/busy lookup unavailable"))?;
        if !resp.status().is_success() {
            return Err(ConnError::new("Free/busy lookup unavailable"));
        }
        let text = resp
            .text()
            .await
            .map_err(|_| ConnError::new("Free/busy lookup unavailable"))?;
        let sets = component_properties(&text, "VFREEBUSY")?;
        let has_begin = text.lines().any(|l| {
            l.trim_end_matches('\r')
                .eq_ignore_ascii_case("BEGIN:VCALENDAR")
        });
        let has_end = text.lines().any(|l| {
            l.trim_end_matches('\r')
                .eq_ignore_ascii_case("END:VCALENDAR")
        });
        if sets.is_empty() || !has_begin || !has_end {
            return Err(ConnError::new("Invalid free/busy response"));
        }
        for props in sets {
            for line in props {
                let upper_pref = line.get(..9).unwrap_or("").to_ascii_uppercase();
                if !(upper_pref.starts_with("FREEBUSY;") || upper_pref.starts_with("FREEBUSY:")) {
                    continue;
                }
                let prop = parse_property(&line)
                    .ok_or_else(|| ConnError::new("Invalid free/busy property"))?;
                if prop
                    .params
                    .iter()
                    .any(|(k, v)| k == "FBTYPE" && v.eq_ignore_ascii_case("FREE"))
                {
                    continue;
                }
                for period in prop.value.split(',') {
                    if period_overlaps(period, start_ms, end_ms)? {
                        return Ok(false);
                    }
                }
            }
        }
        Ok(true)
    };

    let op = input.get("op").and_then(Value::as_str).unwrap_or("");
    if op == "availability" {
        return Ok(json!({ "available": check_free().await? }));
    }
    let key = input.get("key").and_then(Value::as_str).unwrap_or("");
    if !matches!(op, "book" | "lookup_booking") || key.len() != 36 || Uuid::parse_str(key).is_err()
    {
        return Err(ConnError::new("Unknown booking action"));
    }

    let handle = input
        .get("peer")
        .and_then(|p| p.get("handle"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim_start_matches('@')
        .to_ascii_lowercase();
    let attendee_raw = config
        .contacts
        .get(&handle)
        .ok_or_else(|| ConnError::new("Owner has no calendar contact for this handle"))?;
    let organizer = valid_email(&config.organizer)?;
    let attendee = valid_email(attendee_raw)?;
    let uid = format!("{key}@pocketvegas");
    let expected = ExpectedEvent {
        uid: &uid,
        start: &start,
        end: &end,
        organizer: &organizer,
        attendee: &attendee,
    };
    let target = calendar
        .join(&format!("{key}.ics"))
        .map_err(|_| ConnError::new("Invalid target URL"))?;

    let inspect = || async {
        let resp = http
            .get(target.clone())
            .header("Authorization", &auth)
            .header("Accept", "text/calendar")
            .send()
            .await
            .map_err(|_| ConnError::new("Calendar readback unavailable"))?;
        if resp.status().as_u16() == 404 {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(ConnError::new("Calendar readback unavailable"));
        }
        let body = resp
            .text()
            .await
            .map_err(|_| ConnError::new("Calendar readback unavailable"))?;
        if event_identity(&body, &expected)? {
            Ok(Some(json!({ "confirmed": true, "eventId": expected.uid })))
        } else {
            Ok(Some(json!({ "confirmed": false })))
        }
    };

    if let Some(existing) = inspect().await? {
        return Ok(existing);
    }
    if op == "lookup_booking" || start_dt <= Utc::now() || !check_free().await? {
        return Ok(json!({ "confirmed": false }));
    }

    let payload = [
        "BEGIN:VCALENDAR".to_string(),
        "VERSION:2.0".to_string(),
        "PRODID:-//PocketVegas//Owner Agent//EN".to_string(),
        "BEGIN:VEVENT".to_string(),
        format!("UID:{uid}"),
        format!("DTSTAMP:{}", utc_ics(Utc::now())),
        format!("DTSTART:{start}"),
        format!("DTEND:{end}"),
        "SUMMARY:Meeting".to_string(),
        format!("ORGANIZER:mailto:{organizer}"),
        format!("ATTENDEE;RSVP=TRUE:mailto:{attendee}"),
        "END:VEVENT".to_string(),
        "END:VCALENDAR".to_string(),
        String::new(),
    ]
    .join("\r\n");

    let put_resp = http
        .put(target.clone())
        .header("Authorization", &auth)
        .header("If-None-Match", "*")
        .header("Content-Type", "text/calendar; charset=utf-8")
        .body(payload)
        .send()
        .await
        .map_err(|_| ConnError::new("Calendar invitation write unavailable"))?;
    if !put_resp.status().is_success() && put_resp.status().as_u16() != 412 {
        return Err(ConnError::new("Calendar invitation write unavailable"));
    }

    Ok(inspect()
        .await?
        .unwrap_or_else(|| json!({ "confirmed": false })))
}
