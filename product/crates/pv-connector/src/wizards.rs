use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use crate::client::agent_api;
use crate::error::{ConnError, Result};
use crate::meetings::MeetingHost;
use crate::private_record::save_private;
use crate::profile::configure_delegate;

fn prompt_line<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    label: &str,
    default: Option<&str>,
) -> Result<String> {
    match default {
        Some(d) if !d.is_empty() => write!(writer, "{label} [{d}]: ")?,
        _ => write!(writer, "{label}: ")?,
    }
    writer.flush()?;
    let mut buf = String::new();
    let n = reader.read_line(&mut buf)?;
    if n == 0 {
        return Ok(default.unwrap_or("").to_string());
    }
    let trimmed = buf.trim();
    if trimmed.is_empty() {
        Ok(default.unwrap_or("").to_string())
    } else {
        Ok(trimmed.to_string())
    }
}

pub fn run_init_profile_with_io<R: BufRead, W: Write>(
    agent_file: &Path,
    reader: &mut R,
    writer: &mut W,
) -> Result<Value> {
    let parent = agent_file
        .parent()
        .ok_or_else(|| ConnError::new("Invalid agent credential path"))?;
    let default_path = parent.join("profile.json");

    writeln!(
        writer,
        "Configure an owner-only local delegate profile (stored mode 0600 on this machine)."
    )?;
    writeln!(
        writer,
        "Leave any field blank to omit it. Friends only receive fields you explicitly allow."
    )?;

    let out_str = prompt_line(
        reader,
        writer,
        "Profile file path",
        Some(&default_path.to_string_lossy()),
    )?;
    let out_path = PathBuf::from(out_str);
    if !out_path.is_absolute() {
        return Err(ConnError::new("Profile path must be absolute."));
    }

    let mut obj = Map::new();
    for (key, label) in [
        (
            "dining_preferences",
            "Dining preferences (e.g. ramen, Thai)",
        ),
        (
            "dietary_preferences",
            "Dietary preferences (e.g. vegetarian, no peanuts)",
        ),
        ("budget", "Budget preference (e.g. moderate, under $50)"),
        ("free_busy", "Default free/busy status ('free' or 'busy')"),
    ] {
        let val = prompt_line(reader, writer, label, None)?;
        if !val.is_empty() {
            if key == "free_busy" && !matches!(val.to_ascii_lowercase().as_str(), "free" | "busy") {
                return Err(ConnError::new("free_busy must be 'free' or 'busy'"));
            }
            obj.insert(
                key.to_string(),
                Value::String(if key == "free_busy" {
                    val.to_ascii_lowercase()
                } else {
                    val
                }),
            );
        }
    }

    let extra = prompt_line(
        reader,
        writer,
        "Additional custom field (key=value, blank to finish)",
        None,
    )?;
    if let Some((k, v)) = extra.split_once('=') {
        let key = k.trim();
        let val = v.trim();
        if !key.is_empty() && !val.is_empty() {
            obj.insert(key.to_string(), Value::String(val.to_string()));
        }
    }

    if obj.is_empty() {
        obj.insert(
            "dining_preferences".to_string(),
            Value::String("open".to_string()),
        );
    }

    let out_dir = out_path
        .parent()
        .ok_or_else(|| ConnError::new("Profile path must include a parent directory."))?;
    let out_name = out_path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| ConnError::new("Profile path must include a file name."))?;
    save_private(out_dir, out_name, &Value::Object(obj.clone()), true)?;
    let configured = configure_delegate(agent_file, &out_path, None)?;
    writeln!(
        writer,
        "Saved private profile to {} ({} fields) and linked to connector.",
        out_path.display(),
        obj.len()
    )?;
    Ok(json!({
        "profilePath": out_path.to_string_lossy(),
        "fields": obj.keys().collect::<Vec<_>>(),
        "configured": configured,
    }))
}

pub fn run_init_profile(agent_file: &Path) -> Result<Value> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut r = stdin.lock();
    let mut w = stdout.lock();
    run_init_profile_with_io(agent_file, &mut r, &mut w)
}

pub async fn run_init_calendar_with_io<R: BufRead, W: Write>(
    agent_file: &Path,
    exe: &Path,
    reader: &mut R,
    writer: &mut W,
) -> Result<Value> {
    let parent = agent_file
        .parent()
        .ok_or_else(|| ConnError::new("Invalid agent credential path"))?;
    let caldav_path = parent.join("caldav.json");
    let meetings_path = parent.join("meetings.json");

    writeln!(
        writer,
        "Configure a private CalDAV calendar provider (iCloud, Fastmail, Nextcloud, or custom)."
    )?;
    writeln!(
        writer,
        "Credentials stay mode 0600 on this machine; PocketVegas never sees your calendar."
    )?;

    let url = prompt_line(reader, writer, "CalDAV calendar URL (HTTPS)", None)?;
    if !url.starts_with("https://")
        && !url.starts_with("http://127.0.0.1")
        && !url.starts_with("http://localhost")
    {
        return Err(ConnError::new("Provide an HTTPS (or loopback) CalDAV URL."));
    }
    let username = prompt_line(reader, writer, "CalDAV username / email", None)?;
    if username.is_empty() {
        return Err(ConnError::new("CalDAV username is required."));
    }
    let password = prompt_line(reader, writer, "CalDAV app-specific password", None)?;
    if password.is_empty() {
        return Err(ConnError::new("CalDAV password is required."));
    }
    let tz = prompt_line(
        reader,
        writer,
        "IANA time zone",
        Some("America/Los_Angeles"),
    )?;
    let dur_str = prompt_line(
        reader,
        writer,
        "Default meeting duration (minutes)",
        Some("60"),
    )?;
    let duration_minutes: u32 = dur_str
        .parse()
        .ok()
        .filter(|&d| (15..=240).contains(&d))
        .ok_or_else(|| ConnError::new("Duration must be between 15 and 240 minutes."))?;
    let times_raw = prompt_line(
        reader,
        writer,
        "Preferred dinner times (comma-separated HH:MM)",
        Some("18:00,19:00,20:00"),
    )?;
    let dinner_times: Vec<String> = times_raw
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if dinner_times.is_empty() {
        return Err(ConnError::new("Provide at least one dinner time (HH:MM)."));
    }

    let caldav_cfg = json!({
        "url": url,
        "username": username,
        "password": password,
    });
    save_private(parent, "caldav.json", &caldav_cfg, true)?;

    let meetings_cfg = json!({
        "mode": "caldav",
        "timeZone": tz,
        "durationMinutes": duration_minutes,
        "dinnerTimes": dinner_times,
        "adapter": {
            "command": exe.to_string_lossy(),
            "args": ["caldav-provider", caldav_path.to_string_lossy()],
        }
    });
    save_private(parent, "meetings.json", &meetings_cfg, true)?;

    let api = agent_api(agent_file)?;
    let host = MeetingHost::new(api, agent_file.to_path_buf(), None);
    host.configure(&meetings_path).await?;
    writeln!(
        writer,
        "Saved private CalDAV settings to {} and registered meeting availability.",
        meetings_path.display()
    )?;
    Ok(json!({
        "caldavPath": caldav_path.to_string_lossy(),
        "meetingsPath": meetings_path.to_string_lossy(),
        "timeZone": tz,
        "durationMinutes": duration_minutes,
        "dinnerTimes": dinner_times,
    }))
}

pub async fn run_init_calendar(agent_file: &Path, exe: &Path) -> Result<Value> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut r = stdin.lock();
    let mut w = stdout.lock();
    run_init_calendar_with_io(agent_file, exe, &mut r, &mut w).await
}

pub async fn run_init_google_calendar(
    agent_file: &Path,
    client_id_arg: Option<&str>,
    client_secret_arg: Option<&str>,
    calendar_id_arg: Option<&str>,
    time_zone_arg: Option<&str>,
) -> Result<Value> {
    let env_cid = std::env::var("PV_GOOGLE_CALENDAR_CLIENT_ID")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let env_secret = std::env::var("PV_GOOGLE_CALENDAR_CLIENT_SECRET")
        .ok()
        .filter(|s| !s.trim().is_empty());

    let client_id = match client_id_arg.map(str::to_string).or(env_cid) {
        Some(v) => v,
        None => {
            let stdin = io::stdin();
            let stdout = io::stdout();
            let mut r = stdin.lock();
            let mut w = stdout.lock();
            writeln!(
                w,
                "Connect Google Calendar (read-only free/busy only; event titles never leave your computer)."
            )?;
            let v = prompt_line(&mut r, &mut w, "Google OAuth Desktop client ID", None)?;
            if v.trim().is_empty() {
                return Err(ConnError::new(
                    "Google OAuth client ID is required (pass --client-id or set PV_GOOGLE_CALENDAR_CLIENT_ID).",
                ));
            }
            v
        }
    };
    let client_secret = client_secret_arg.map(str::to_string).or(env_secret);
    let calendar_id = calendar_id_arg.unwrap_or("primary");
    let tz = time_zone_arg
        .map(str::to_string)
        .unwrap_or_else(crate::meetings::detect_local_timezone);

    let gcal_cfg = crate::google_calendar::run_loopback_oauth(
        &client_id,
        client_secret.as_deref(),
        calendar_id,
        None,
        None,
        None,
        true,
    )
    .await?;

    let api = agent_api(agent_file)?;
    let host = MeetingHost::new(api, agent_file.to_path_buf(), None);
    let res = host
        .configure_google_calendar(&gcal_cfg, Some(&tz), None, None)
        .await?;
    println!(
        "Connected Google Calendar (read-only free/busy, calendar: {calendar_id}, timeZone: {tz})."
    );
    Ok(res)
}
