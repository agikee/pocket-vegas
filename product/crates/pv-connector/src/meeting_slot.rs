use chrono::{DateTime, Days, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};
use chrono_tz::Tz;
use pv_core::crypto::MeetingSlot;

use crate::error::{ConnError, Result};

fn parse_explicit_iso(raw: &str) -> Result<Option<DateTime<Utc>>> {
    let s = raw.trim();
    if s.len() < 17 {
        return Ok(None);
    }
    let bytes = s.as_bytes();
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || !matches!(bytes[10], b'T' | b't')
        || bytes[13] != b':'
    {
        return Ok(None);
    }
    let year: i32 = s[0..4]
        .parse()
        .map_err(|_| ConnError::new("Use a valid local date."))?;
    let month: u32 = s[5..7]
        .parse()
        .map_err(|_| ConnError::new("Use a valid local date."))?;
    let day: u32 = s[8..10]
        .parse()
        .map_err(|_| ConnError::new("Use a valid local date."))?;
    let hour: u32 = s[11..13]
        .parse()
        .map_err(|_| ConnError::new("Use a valid start time."))?;
    let minute: u32 = s[14..16]
        .parse()
        .map_err(|_| ConnError::new("Use a valid start time."))?;
    if NaiveDate::from_ymd_opt(year, month, day).is_none() {
        return Err(ConnError::new("Use a valid local date."));
    }
    if hour > 23 || minute > 59 {
        return Err(ConnError::new("Use a valid start time."));
    }
    let rest = &s[16..];
    let tz_part = if let Some(r) = rest.strip_prefix(":00.000") {
        r
    } else if let Some(r) = rest.strip_prefix(":00") {
        r
    } else {
        rest
    };
    let valid_tz = tz_part.eq_ignore_ascii_case("z")
        || (tz_part.len() == 6
            && matches!(tz_part.as_bytes()[0], b'+' | b'-')
            && tz_part.as_bytes()[3] == b':'
            && tz_part[1..3].bytes().all(|b| b.is_ascii_digit())
            && tz_part[4..6].bytes().all(|b| b.is_ascii_digit()));
    if !valid_tz {
        return Ok(None);
    }
    let normalized = if rest.starts_with(":00") {
        s.to_string()
    } else {
        format!("{}:00{tz_part}", &s[..16])
    };
    let dt = DateTime::parse_from_rfc3339(&normalized)
        .map_err(|_| ConnError::new("Use a valid start time."))?;
    Ok(Some(dt.with_timezone(&Utc)))
}

pub fn resolve_slot(
    when: &str,
    time_zone: &str,
    duration_minutes: u32,
    now: DateTime<Utc>,
) -> Result<MeetingSlot> {
    if !(1..=1440).contains(&duration_minutes) {
        return Err(ConnError::new(
            "Choose a duration between 1 and 1440 minutes.",
        ));
    }
    let tz: Tz = time_zone
        .parse()
        .map_err(|_| ConnError::new("Invalid time zone."))?;

    let instant = if let Some(explicit) = parse_explicit_iso(when)? {
        explicit
    } else {
        let s = when.trim();
        let lower = s.to_ascii_lowercase();
        let (day_str, rest) = if let Some(r) = lower.strip_prefix("tomorrow") {
            ("tomorrow", r)
        } else if let Some(r) = lower.strip_prefix("today") {
            ("today", r)
        } else if s.len() >= 10
            && s.as_bytes()[4] == b'-'
            && s.as_bytes()[7] == b'-'
            && s[0..4].bytes().all(|b| b.is_ascii_digit())
            && s[5..7].bytes().all(|b| b.is_ascii_digit())
            && s[8..10].bytes().all(|b| b.is_ascii_digit())
        {
            (&s[..10], &lower[10..])
        } else {
            return Err(ConnError::new(
                "Give a local date and time, such as tomorrow at 3 PM.",
            ));
        };

        let after_sep = if let Some(r) = rest.strip_prefix(" at ") {
            r
        } else if rest.starts_with(char::is_whitespace) {
            rest.trim_start()
        } else {
            return Err(ConnError::new(
                "Give a local date and time, such as tomorrow at 3 PM.",
            ));
        };

        let (time_core, meridiem) = if let Some(r) = after_sep.strip_suffix("am") {
            (r.trim_end(), Some("am"))
        } else if let Some(r) = after_sep.strip_suffix("pm") {
            (r.trim_end(), Some("pm"))
        } else {
            (after_sep, None)
        };

        let (hour_str, min_opt) = if let Some((h, m)) = time_core.split_once(':') {
            if m.len() != 2 || !m.bytes().all(|b| b.is_ascii_digit()) {
                return Err(ConnError::new(
                    "Give a local date and time, such as tomorrow at 3 PM.",
                ));
            }
            (h, Some(m))
        } else {
            (time_core, None)
        };

        if hour_str.is_empty()
            || hour_str.len() > 2
            || !hour_str.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(ConnError::new(
                "Give a local date and time, such as tomorrow at 3 PM.",
            ));
        }

        let mut hour: u32 = hour_str
            .parse()
            .map_err(|_| ConnError::new("Use a valid start time."))?;
        let minute: u32 = match min_opt {
            Some(m) => m
                .parse()
                .map_err(|_| ConnError::new("Use a valid start time."))?,
            None => 0,
        };

        if let Some(ampm) = meridiem {
            if !(1..=12).contains(&hour) {
                return Err(ConnError::new("Use an hour from 1 to 12 with AM or PM."));
            }
            hour = (hour % 12) + if ampm == "pm" { 12 } else { 0 };
        } else if min_opt.is_none() && (1..=12).contains(&hour) {
            return Err(ConnError::new("Which time did you mean, AM or PM?"));
        }

        if hour > 23 || minute > 59 {
            return Err(ConnError::new("Use a valid start time."));
        }

        let local_now = now.with_timezone(&tz);
        let date = match day_str {
            "today" => local_now.date_naive(),
            "tomorrow" => local_now
                .date_naive()
                .checked_add_days(Days::new(1))
                .ok_or_else(|| ConnError::new("Use a valid local date."))?,
            other => {
                let y: i32 = other[0..4]
                    .parse()
                    .map_err(|_| ConnError::new("Use a valid local date."))?;
                let m: u32 = other[5..7]
                    .parse()
                    .map_err(|_| ConnError::new("Use a valid local date."))?;
                let d: u32 = other[8..10]
                    .parse()
                    .map_err(|_| ConnError::new("Use a valid local date."))?;
                NaiveDate::from_ymd_opt(y, m, d)
                    .ok_or_else(|| ConnError::new("Use a valid local date."))?
            }
        };

        let naive_time = NaiveTime::from_hms_opt(hour, minute, 0)
            .ok_or_else(|| ConnError::new("Use a valid start time."))?;
        let naive_dt = NaiveDateTime::new(date, naive_time);
        match tz.from_local_datetime(&naive_dt) {
            LocalResult::Single(dt) => dt.with_timezone(&Utc),
            LocalResult::None => {
                return Err(ConnError::new(
                    "That local time does not exist on this date.",
                ));
            }
            LocalResult::Ambiguous(_, _) => {
                return Err(ConnError::new(
                    "That local time occurs twice. Specify the UTC offset.",
                ));
            }
        }
    };

    if instant <= now {
        return Err(ConnError::new("Choose a future start time."));
    }

    Ok(MeetingSlot {
        start: instant.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        duration_minutes: duration_minutes as i32,
    })
}
