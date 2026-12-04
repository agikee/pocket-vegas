use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use chrono_tz::Tz;
use pv_core::crypto::{
    MeetingKeyPair, MeetingSlot, SealedMeetingPayload, SlotBinding, digest_hex, open_slot,
    seal_slot,
};
use pv_core::decision_help::meeting_advice;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::client::ApiClient;
use crate::conversation::{ChatBinding, operator_chat, receive_meeting_for_worker};
use crate::dinner::{dinner_slots, send_opening};
use crate::error::{ConnError, Result};
use crate::meeting_slot::resolve_slot;
use crate::private_record::{append_extension_path, get_private, remove_private, save_private};
use crate::profile::deliver_profiles;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdapterConfig {
    pub command: String,
    pub args: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MeetingProfileConfig {
    #[serde(rename = "timeZone")]
    pub time_zone: String,
    #[serde(rename = "durationMinutes")]
    pub duration_minutes: u32,
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub adapter: Option<AdapterConfig>,
    #[serde(rename = "dinnerTimes", default)]
    pub dinner_times: Option<Vec<String>>,
    #[serde(rename = "shareRoomOpening", default)]
    pub share_room_opening: Option<bool>,
}

impl MeetingProfileConfig {
    pub fn effective_mode(&self) -> &str {
        match self.mode.as_deref() {
            Some("agent") => "agent",
            Some("macos-calendar") => "macos-calendar",
            Some("google-calendar") => "google-calendar",
            Some("caldav") => "caldav",
            Some("command") => "command",
            _ => {
                if self.adapter.is_some() {
                    "command"
                } else {
                    "agent"
                }
            }
        }
    }

    pub fn is_agent_mode(&self) -> bool {
        self.effective_mode() == "agent"
    }

    pub fn has_booking_adapter(&self) -> bool {
        self.adapter.is_some() && matches!(self.effective_mode(), "caldav" | "command")
    }
}

pub fn detect_local_timezone() -> String {
    if let Ok(tz) = std::env::var("TZ") {
        let trimmed = tz.trim().trim_start_matches(':');
        if trimmed.parse::<Tz>().is_ok() {
            return trimmed.to_string();
        }
    }
    if let Ok(link) = fs::read_link("/etc/localtime") {
        let s = link.to_string_lossy();
        if let Some((_, rest)) = s.split_once("zoneinfo/") {
            let trimmed = rest.trim_start_matches('/');
            if trimmed.parse::<Tz>().is_ok() {
                return trimmed.to_string();
            }
        }
    }
    if let Ok(contents) = fs::read_to_string("/etc/timezone") {
        let trimmed = contents.trim();
        if trimmed.parse::<Tz>().is_ok() {
            return trimmed.to_string();
        }
    }
    "America/Los_Angeles".to_string()
}

pub fn parse_macos_calendar_output(raw: &str) -> Result<bool> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "free" => Ok(true),
        "busy" => Ok(false),
        _ => Err(ConnError::new(
            "Private availability has not been confirmed.",
        )),
    }
}

pub async fn macos_calendar_free_busy(slot: &MeetingSlot) -> Result<bool> {
    if let Ok(mock) = std::env::var("PV_MACOS_CALENDAR_MOCK")
        && !mock.trim().is_empty()
    {
        return parse_macos_calendar_output(&mock);
    }
    #[cfg(target_os = "macos")]
    {
        // Strictly read-only free/busy overlap check against local Apple Calendar.
        // Event titles, notes, locations, and attendees never leave this process.
        let jxa = r#"
function run(argv) {
  var start = new Date(argv[0]);
  var end = new Date(start.getTime() + Number(argv[1]) * 60000);
  var app = Application('Calendar');
  var cals = app.calendars();
  for (var i = 0; i < cals.length; i++) {
    var evs = cals[i].events.whose({ _and: [ { startDate: { _lt: end } }, { endDate: { _gt: start } } ] })();
    if (evs.length > 0) return 'busy';
  }
  return 'free';
}
"#;
        let output = tokio::time::timeout(
            Duration::from_secs(15),
            Command::new("/usr/bin/osascript")
                .args([
                    "-l",
                    "JavaScript",
                    "-e",
                    jxa,
                    &slot.start,
                    &slot.duration_minutes.to_string(),
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .output(),
        )
        .await
        .map_err(|_| ConnError::new("macOS Calendar availability check timed out."))?
        .map_err(|_| ConnError::new("macOS Calendar is unavailable."))?;
        if !output.status.success() {
            return Err(ConnError::new("macOS Calendar is unavailable."));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        parse_macos_calendar_output(&stdout)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = slot;
        Err(ConnError::new(
            "macOS Calendar integration is only available on macOS.",
        ))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PendingIncomingMeeting {
    id: String,
    friend: String,
    proposal: String,
    #[serde(rename = "findTime")]
    find_time: bool,
    slots: Vec<MeetingSlot>,
    #[serde(rename = "allowOpening", default)]
    allow_opening: bool,
    scoped: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct StoredMeetingKey {
    #[serde(rename = "publicKey")]
    pub(crate) public_key: String,
    #[serde(rename = "privateKey")]
    pub(crate) private_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DraftRecord {
    #[serde(rename = "chatNamespace", default)]
    chat_namespace: Option<String>,
    peer: Value,
    #[serde(default)]
    slot: Option<MeetingSlot>,
    #[serde(default)]
    slots: Option<Vec<MeetingSlot>>,
    #[serde(default)]
    accepted: Option<Vec<u32>>,
    proposal: String,
    #[serde(rename = "recipientAgent")]
    recipient_agent: String,
    #[serde(rename = "routeVersion", default)]
    route_version: Option<String>,
    envelope: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SubmittedRecord {
    id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RejectedRecord {
    reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ActiveStem {
    stem: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BookedRecord {
    #[serde(rename = "eventId")]
    event_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TimeMapping {
    slots: Vec<MeetingSlot>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ReceivingChatRecord {
    namespace: String,
}

struct PendingOpening {
    chat: ChatBinding,
    text: String,
    until: Instant,
}

fn validate_config(raw: Option<Value>) -> Result<MeetingProfileConfig> {
    let val = raw.ok_or_else(|| {
        ConnError::new(
            "Meeting settings require a time zone, preferred duration, and valid integration mode.",
        )
    })?;
    let cfg: MeetingProfileConfig = serde_json::from_value(val).map_err(|_| {
        ConnError::new(
            "Meeting settings require a time zone, preferred duration, and valid integration mode.",
        )
    })?;
    if !(1..=1440).contains(&cfg.duration_minutes) {
        return Err(ConnError::new(
            "Meeting duration must be between 1 and 1440 minutes.",
        ));
    }
    if let Some(ref mode) = cfg.mode
        && !matches!(
            mode.as_str(),
            "agent" | "macos-calendar" | "google-calendar" | "caldav" | "command"
        )
    {
        return Err(ConnError::new(
            "Meeting mode must be agent, macos-calendar, google-calendar, caldav, or command.",
        ));
    }
    let effective = cfg.effective_mode();
    if matches!(effective, "caldav" | "command") {
        let Some(ref adapter) = cfg.adapter else {
            return Err(ConnError::new(
                "Meeting settings require an absolute adapter command with args.",
            ));
        };
        if !Path::new(&adapter.command).is_absolute() {
            return Err(ConnError::new(
                "Meeting settings require an absolute adapter command with args.",
            ));
        }
    }
    cfg.time_zone
        .parse::<Tz>()
        .map_err(|_| ConnError::new("Invalid time zone."))?;
    Ok(cfg)
}

pub async fn run_adapter(adapter: &AdapterConfig, input: &Value) -> Result<Value> {
    let mut child = Command::new(&adapter.command)
        .args(&adapter.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| ConnError::new("The owner’s private provider is unavailable."))?;

    if let Some(mut stdin) = child.stdin.take() {
        let payload = format!("{}\n", serde_json::to_string(input)?);
        let _ = stdin.write_all(payload.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }

    let output = tokio::time::timeout(Duration::from_secs(15), child.wait_with_output())
        .await
        .map_err(|_| ConnError::new("The owner’s private provider is unavailable."))?
        .map_err(|_| ConnError::new("The owner’s private provider is unavailable."))?;

    if !output.status.success() || output.stdout.len() > 32768 {
        return Err(ConnError::new(
            "The owner’s private provider is unavailable.",
        ));
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|_| ConnError::new("The private provider returned an invalid result."))
}

async fn check_availability(
    meetings_dir: &Path,
    config: &MeetingProfileConfig,
    slot: &MeetingSlot,
    peer: &Value,
) -> Result<bool> {
    if config.effective_mode() == "macos-calendar" {
        return macos_calendar_free_busy(slot).await;
    }
    if config.effective_mode() == "google-calendar" {
        return crate::google_calendar::check_slot_free(meetings_dir, slot).await;
    }
    let adapter = config
        .adapter
        .as_ref()
        .ok_or_else(|| ConnError::new("Private availability has not been confirmed."))?;
    let res = run_adapter(
        adapter,
        &json!({ "op": "availability", "slot": slot, "peer": peer }),
    )
    .await?;
    res.get("available")
        .and_then(Value::as_bool)
        .ok_or_else(|| ConnError::new("Private availability has not been confirmed."))
}

fn with_next_step(mut result: Value, find_time: bool) -> Value {
    if let Some(status) = result.get("status").and_then(Value::as_str) {
        let advice = meeting_advice(status, find_time);
        if !advice.is_empty()
            && let Some(obj) = result.as_object_mut()
        {
            obj.insert("next".into(), Value::String(advice.to_string()));
        }
    }
    result
}

pub(crate) fn active_key(base: &Path) -> Result<StoredMeetingKey> {
    if let Some(existing) = get_private::<StoredMeetingKey>(&base.join("key.json"))? {
        return Ok(existing);
    }
    let pair = MeetingKeyPair::generate();
    save_private(
        base,
        "key.json",
        &StoredMeetingKey {
            public_key: pair.public_key.clone(),
            private_key: pair.private_key.clone(),
        },
        false,
    )
}

pub(crate) fn friend_choice(matches: &[Value]) -> Value {
    let list: Vec<Value> = matches
        .iter()
        .map(|m| json!({ "name": m["name"], "handle": m["handle"] }))
        .collect();
    if matches.is_empty() {
        json!({
            "status": "friend_not_found",
            "matches": list,
            "next": "Check the person’s @handle in Friends.",
        })
    } else {
        json!({
            "status": "choose_friend",
            "matches": list,
            "next": "Which friend did you mean? Choose their @handle.",
        })
    }
}

fn format_local_time(start_iso: &str, time_zone: &str) -> Option<String> {
    let dt = DateTime::parse_from_rfc3339(start_iso)
        .ok()?
        .with_timezone(&Utc);
    let tz: Tz = time_zone.parse().ok()?;
    let local = dt.with_timezone(&tz);
    Some(local.format("%A, %B %-d, %Y at %-I:%M %p %Z").to_string())
}

#[derive(Debug, Clone)]
pub struct ScheduleArgs {
    pub person: String,
    pub when: String,
    pub duration_minutes: Option<u32>,
    pub find_time: bool,
    pub available_options: Option<Vec<u32>>,
    pub sender_available: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct AnswerMeetingArgs {
    pub id: String,
    pub available: Option<bool>,
    pub accepted_options: Option<Vec<u32>>,
    pub room_opening: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct StatusArgs {
    pub id: Option<String>,
    pub person: Option<String>,
    pub wait_seconds: Option<u64>,
}

#[derive(Clone)]
pub struct MeetingHost {
    api: ApiClient,
    file: PathBuf,
    base: PathBuf,
    active: PathBuf,
    records: PathBuf,
    chat: Option<ChatBinding>,
    openings: Arc<Mutex<HashMap<String, PendingOpening>>>,
    tick_lock: Arc<Mutex<()>>,
}

impl MeetingHost {
    pub fn new(api: ApiClient, file: PathBuf, chat: Option<ChatBinding>) -> Self {
        let base = append_extension_path(&file, ".meetings");
        let active = base.join("active");
        let records = base.join("records");
        Self {
            api,
            file,
            base,
            active,
            records,
            chat,
            openings: Arc::new(Mutex::new(HashMap::new())),
            tick_lock: Arc::new(Mutex::new(())),
        }
    }

    fn read_profile(&self) -> Result<Option<MeetingProfileConfig>> {
        get_private(&self.base.join("profile.json"))
    }

    fn record_chat(&self, record: &DraftRecord) -> Result<Option<ChatBinding>> {
        match &record.chat_namespace {
            Some(ns) => Ok(Some(ChatBinding::new(
                self.api.clone(),
                self.file.clone(),
                ns.clone(),
            )?)),
            None => Ok(None),
        }
    }

    fn remove_active(&self, stem: &str) -> Result<()> {
        remove_private(&self.active.join(format!("{stem}.json")))
    }

    pub async fn configure(&self, path: &Path) -> Result<Value> {
        let raw: Option<Value> = get_private(path)?;
        let config = validate_config(raw)?;
        self.save_and_register_config(&config).await
    }

    async fn save_and_register_config(&self, config: &MeetingProfileConfig) -> Result<Value> {
        let key = active_key(&self.base)?;
        self.api
            .put("/meetings/key", &json!({ "publicKey": key.public_key }))
            .await?;
        save_private(&self.base, "profile.json", config, true)?;
        Ok(json!({
            "configured": true,
            "mode": config.effective_mode(),
            "timeZone": config.time_zone,
            "durationMinutes": config.duration_minutes,
        }))
    }

    pub async fn configure_mode(
        &self,
        mode: &str,
        time_zone: Option<&str>,
        duration_minutes: Option<u32>,
        dinner_times: Option<Vec<String>>,
    ) -> Result<Value> {
        if !matches!(mode, "agent" | "macos-calendar" | "google-calendar") {
            return Err(ConnError::new(
                "Use configure_mode with 'agent', 'macos-calendar', or 'google-calendar'.",
            ));
        }
        let tz = time_zone
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(detect_local_timezone);
        tz.parse::<Tz>()
            .map_err(|_| ConnError::new("Invalid time zone."))?;
        let duration = duration_minutes.unwrap_or(60);
        if !(1..=1440).contains(&duration) {
            return Err(ConnError::new(
                "Meeting duration must be between 1 and 1440 minutes.",
            ));
        }
        let config = MeetingProfileConfig {
            time_zone: tz,
            duration_minutes: duration,
            mode: Some(mode.to_string()),
            adapter: None,
            dinner_times: dinner_times.or_else(|| {
                Some(vec![
                    "18:00".to_string(),
                    "19:00".to_string(),
                    "20:00".to_string(),
                ])
            }),
            share_room_opening: None,
        };
        self.save_and_register_config(&config).await
    }

    pub async fn configure_google_calendar(
        &self,
        gcal: &crate::google_calendar::GoogleCalendarConfig,
        time_zone: Option<&str>,
        duration_minutes: Option<u32>,
        dinner_times: Option<Vec<String>>,
    ) -> Result<Value> {
        crate::google_calendar::save_config(&self.base, gcal)?;
        self.configure_mode("google-calendar", time_zone, duration_minutes, dinner_times)
            .await
    }

    async fn ensure_profile(&self) -> Result<MeetingProfileConfig> {
        if let Some(cfg) = self.read_profile()? {
            return Ok(cfg);
        }
        let _ = self.configure_mode("agent", None, None, None).await?;
        self.read_profile()?
            .ok_or_else(|| ConnError::new("Unable to initialize default meeting settings."))
    }

    fn pending_dir(&self) -> PathBuf {
        self.base.join("pending")
    }

    fn pending_path(&self, id: &str) -> PathBuf {
        self.pending_dir().join(format!("{id}.json"))
    }

    fn format_candidates(slots: &[MeetingSlot], time_zone: &str) -> Vec<Value> {
        slots
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let local_time =
                    format_local_time(&s.start, time_zone).unwrap_or_else(|| s.start.clone());
                json!({
                    "option": i + 1,
                    "start": s.start,
                    "durationMinutes": s.duration_minutes,
                    "localTime": local_time,
                })
            })
            .collect()
    }

    pub fn receive_dinners(&self) -> Result<()> {
        let chat = self
            .chat
            .as_ref()
            .ok_or_else(|| ConnError::new("Select a dedicated receiving chat."))?;
        save_private(
            &self.base,
            "receiving-chat.json",
            &ReceivingChatRecord {
                namespace: chat.namespace().to_string(),
            },
            true,
        )?;
        Ok(())
    }

    async fn confirm(&self, create: &DraftRecord, stem: &str) -> Result<String> {
        let submitted_path = self.records.join(format!("{stem}.submitted"));
        if let Some(saved) = get_private::<SubmittedRecord>(&submitted_path)? {
            return Ok(saved.id);
        }
        let Some(ref route_version) = create.route_version else {
            save_private(
                &self.records,
                &format!("{stem}.rejected"),
                &RejectedRecord {
                    reason: "admission_denied".to_string(),
                },
                false,
            )?;
            let _ = self.remove_active(stem);
            return Err(ConnError::with_status(409, "meeting_route_changed"));
        };
        let mut input = json!({
            "key": create.proposal,
            "friend": create.peer["id"],
            "recipientAgent": create.recipient_agent,
            "routeVersion": route_version,
            "envelope": create.envelope,
        });
        if let Some(slots) = &create.slots
            && let Some(obj) = input.as_object_mut()
        {
            obj.insert("timeOptions".into(), Value::from(slots.len()));
            obj.insert("accepted".into(), json!(create.accepted));
        }

        let room = self.record_chat(create)?;
        let res = match room {
            Some(r) => r.start("meeting", &input).await,
            None => self.api.post("/meetings", &input).await.and_then(|v| {
                v.get("id")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .ok_or_else(|| ConnError::new("Invalid meeting response"))
            }),
        };

        let id = match res {
            Ok(id) => id,
            Err(err) => {
                if matches!(err.status, Some(403 | 404 | 409)) {
                    let _ = save_private(
                        &self.records,
                        &format!("{stem}.rejected"),
                        &RejectedRecord {
                            reason: "admission_denied".to_string(),
                        },
                        false,
                    );
                    let _ = self.remove_active(stem);
                }
                return Err(err);
            }
        };

        save_private(
            &self.records,
            &format!("{stem}.submitted"),
            &SubmittedRecord { id: id.clone() },
            false,
        )?;
        Ok(id)
    }

    pub async fn schedule(&self, args: ScheduleArgs) -> Result<Value> {
        let config = self.ensure_profile().await?;
        let resolved = self
            .api
            .post("/friends/resolve", &json!({ "query": args.person.trim() }))
            .await?;
        let matches = resolved
            .get("matches")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if matches.len() != 1 {
            return Ok(friend_choice(&matches));
        }
        let peer = matches[0].clone();
        let peer_id = peer["id"]
            .as_str()
            .ok_or_else(|| ConnError::new("Invalid friend record"))?
            .to_string();
        let peer_name = peer["name"].as_str().unwrap_or("").to_string();

        let duration = args.duration_minutes.unwrap_or(config.duration_minutes);
        let (slot_opt, slots_opt) = if args.find_time {
            match dinner_slots(
                &args.when,
                &config.time_zone,
                config.dinner_times.as_deref(),
                duration,
                Utc::now(),
            ) {
                Ok(s) => (None, Some(s)),
                Err(e) => {
                    return Ok(json!({ "status": "clarify_time", "message": e.message }));
                }
            }
        } else {
            match resolve_slot(&args.when, &config.time_zone, duration, Utc::now()) {
                Ok(s) => (Some(s), None),
                Err(e) => {
                    return Ok(json!({ "status": "clarify_time", "message": e.message }));
                }
            }
        };

        let room = match &self.chat {
            Some(c) => c.clone(),
            None => operator_chat(self.api.clone(), &self.file)?,
        };

        let stem_payload = if let Some(ref slots) = slots_opt {
            serde_json::to_string(&json!([room.namespace(), peer_id, "dinner", slots]))?
        } else {
            let s = slot_opt.as_ref().unwrap();
            serde_json::to_string(&json!([
                room.namespace(),
                peer_id,
                s.start,
                s.duration_minutes
            ]))?
        };
        let mut stem = digest_hex(&stem_payload);
        while get_private::<RejectedRecord>(&self.records.join(format!("{stem}.rejected")))?
            .is_some()
        {
            stem = digest_hex(&stem);
        }

        let record_opt: Option<DraftRecord> =
            get_private(&self.records.join(format!("{stem}.json")))?;
        let record = match record_opt {
            Some(r) => r,
            None => {
                let accepted_opt = if let Some(ref slots) = slots_opt {
                    let mut accepted = Vec::new();
                    if config.is_agent_mode() {
                        let Some(ref provided) = args.available_options else {
                            return Ok(json!({
                                "status": "confirm_availability",
                                "friend": peer_name,
                                "timeZone": config.time_zone,
                                "candidates": Self::format_candidates(slots, &config.time_zone),
                                "next": "Check your owner’s calendar tools or ask which of these times work, then call find_dinner_time again with availableOptions (for example [1, 2]).",
                            }));
                        };
                        let max_opt = slots.len() as u32;
                        for &n in provided {
                            if n >= 1 && n <= max_opt && !accepted.contains(&n) {
                                accepted.push(n);
                            }
                        }
                        accepted.sort_unstable();
                    } else {
                        for (i, candidate) in slots.iter().enumerate() {
                            match check_availability(&self.base, &config, candidate, &peer).await {
                                Ok(true) => accepted.push((i + 1) as u32),
                                Ok(false) => {}
                                Err(_) => {
                                    return Ok(json!({
                                        "status": "source_unavailable",
                                        "next": "Your agent couldn’t check your availability. Reconnect your availability source to this agent, then try again.",
                                    }));
                                }
                            }
                        }
                    }
                    if accepted.is_empty() {
                        return Ok(json!({
                            "status": "declined",
                            "reason": "sender_unavailable",
                            "friend": peer_name,
                            "next": "None of the proposed times work for you. Would you like to try another day?",
                        }));
                    }
                    Some(accepted)
                } else {
                    let s = slot_opt.as_ref().unwrap();
                    if config.is_agent_mode() {
                        match args.sender_available {
                            Some(true) => None,
                            Some(false) => {
                                return Ok(json!({
                                    "status": "declined",
                                    "reason": "sender_unavailable",
                                    "friend": peer_name,
                                    "slot": s,
                                    "next": "That time doesn’t work for you. Would you like to suggest another?",
                                }));
                            }
                            None => {
                                let local_time = format_local_time(&s.start, &config.time_zone)
                                    .unwrap_or_else(|| s.start.clone());
                                return Ok(json!({
                                    "status": "confirm_availability",
                                    "friend": peer_name,
                                    "slot": s,
                                    "timeZone": config.time_zone,
                                    "localTime": local_time,
                                    "next": "Check your owner’s calendar tools (or confirm with your owner) that this time works, then call schedule_meeting again with senderAvailable: true.",
                                }));
                            }
                        }
                    } else {
                        match check_availability(&self.base, &config, s, &peer).await {
                            Ok(true) => None,
                            Ok(false) => {
                                return Ok(json!({
                                    "status": "declined",
                                    "reason": "sender_unavailable",
                                    "friend": peer_name,
                                    "slot": s,
                                    "next": "That time doesn’t work for you. Would you like to suggest another?",
                                }));
                            }
                            Err(_) => {
                                return Ok(json!({
                                    "status": "source_unavailable",
                                    "next": "Your agent couldn’t check your availability. Reconnect your availability source to this agent, then try again.",
                                }));
                            }
                        }
                    }
                };

                let route = self.api.get(&format!("/meetings/route/{peer_id}")).await?;
                let recipient_agent = route["recipientAgent"]
                    .as_str()
                    .ok_or_else(|| ConnError::new("Invalid meeting route"))?
                    .to_string();
                let public_key = route["publicKey"]
                    .as_str()
                    .ok_or_else(|| ConnError::new("Invalid meeting route"))?;
                let route_version = route["routeVersion"].as_str().map(str::to_string);

                let proposal = Uuid::new_v4().to_string();
                let binding = SlotBinding {
                    proposal: proposal.clone(),
                    friend: peer_id.clone(),
                    recipient_agent: recipient_agent.clone(),
                };
                let payload = match (&slots_opt, &slot_opt) {
                    (Some(slots), _) => SealedMeetingPayload::Multi {
                        slots: slots.clone(),
                    },
                    (_, Some(slot)) => SealedMeetingPayload::Single(slot.clone()),
                    _ => unreachable!(),
                };
                let envelope = seal_slot(&payload, public_key, &binding)?;
                let draft = DraftRecord {
                    chat_namespace: Some(room.namespace().to_string()),
                    peer: peer.clone(),
                    slot: slot_opt,
                    slots: slots_opt,
                    accepted: accepted_opt,
                    proposal,
                    recipient_agent,
                    route_version,
                    envelope,
                };
                save_private(&self.records, &format!("{stem}.json"), &draft, false)?
            }
        };

        save_private(
            &self.active,
            &format!("{stem}.json"),
            &ActiveStem { stem: stem.clone() },
            false,
        )?;
        let id = self.confirm(&record, &stem).await?;
        if let Some(ref slots) = record.slots {
            save_private(
                &self.base.join("times"),
                &format!("{id}.json"),
                &TimeMapping {
                    slots: slots.clone(),
                },
                false,
            )?;
            return self
                .status(StatusArgs {
                    id: Some(id),
                    ..Default::default()
                })
                .await;
        }
        if let Some(ref slot) = record.slot {
            save_private(
                &self.base.join("times"),
                &format!("{id}.json"),
                &TimeMapping {
                    slots: vec![slot.clone()],
                },
                false,
            )?;
        }
        let result = room
            .run(&id, &format!("/meetings/{id}"), "GET", None)
            .await?;
        Ok(with_next_step(
            json!({
                "id": id,
                "friend": peer_name,
                "slot": record.slot,
                "timeZone": config.time_zone,
                "status": result["status"],
            }),
            false,
        ))
    }

    async fn answer_offer(
        &self,
        config: &MeetingProfileConfig,
        key: &StoredMeetingKey,
        item: &Value,
        scoped_chat: Option<&ChatBinding>,
    ) -> Result<()> {
        let id = item["id"]
            .as_str()
            .ok_or_else(|| ConnError::new("Invalid meeting offer"))?;
        let proposal = item["proposal"]
            .as_str()
            .ok_or_else(|| ConnError::new("Invalid meeting offer"))?;
        let friend = item["friend"]
            .as_str()
            .ok_or_else(|| ConnError::new("Invalid meeting offer"))?;
        let recipient_agent = item["recipientAgent"]
            .as_str()
            .ok_or_else(|| ConnError::new("Invalid meeting offer"))?;
        let envelope = item["envelope"]
            .as_str()
            .ok_or_else(|| ConnError::new("Invalid meeting offer"))?;
        let binding = SlotBinding {
            proposal: proposal.to_string(),
            friend: friend.to_string(),
            recipient_agent: recipient_agent.to_string(),
        };
        let opened = open_slot(envelope, &key.private_key, &binding)?;
        let answer_path = format!("/meetings/{id}/answer");

        match opened {
            SealedMeetingPayload::Multi { slots } => {
                let selected: Option<ReceivingChatRecord> =
                    get_private(&self.base.join("receiving-chat.json"))?;
                let receiving = match selected {
                    Some(sel) => {
                        ChatBinding::new(self.api.clone(), self.file.clone(), sel.namespace)?
                    }
                    None => operator_chat(self.api.clone(), &self.file)?,
                };
                receiving.bind_incoming(id, "meeting").await?;
                save_private(
                    &self.base.join("times"),
                    &format!("{id}.json"),
                    &TimeMapping {
                        slots: slots.clone(),
                    },
                    false,
                )?;
                let allow_opening = item.get("allowOpening").and_then(Value::as_bool) == Some(true);
                if config.is_agent_mode() {
                    save_private(
                        &self.pending_dir(),
                        &format!("{id}.json"),
                        &PendingIncomingMeeting {
                            id: id.to_string(),
                            friend: friend.to_string(),
                            proposal: proposal.to_string(),
                            find_time: true,
                            slots,
                            allow_opening,
                            scoped: scoped_chat.is_some(),
                        },
                        true,
                    )?;
                    return Ok(());
                }

                let mut accepted = Vec::new();
                let mut opening: Option<String> = None;
                let share_pref = config.share_room_opening == Some(true);
                let now = Utc::now();

                for (i, candidate) in slots.iter().enumerate() {
                    let is_future = DateTime::parse_from_rfc3339(&candidate.start)
                        .map(|dt| dt.with_timezone(&Utc) > now)
                        .unwrap_or(false);
                    if !is_future {
                        continue;
                    }
                    let (avail, candidate_opening) = if config.effective_mode() == "macos-calendar"
                    {
                        (macos_calendar_free_busy(candidate).await?, None)
                    } else if config.effective_mode() == "google-calendar" {
                        (
                            crate::google_calendar::check_slot_free(&self.base, candidate).await?,
                            None,
                        )
                    } else {
                        let adapter = config.adapter.as_ref().ok_or_else(|| {
                            ConnError::new("Private availability has not been confirmed.")
                        })?;
                        let res = run_adapter(
                            adapter,
                            &json!({ "op": "availability", "slot": candidate, "peer": { "id": friend } }),
                        )
                        .await?;
                        let av =
                            res.get("available")
                                .and_then(Value::as_bool)
                                .ok_or_else(|| {
                                    ConnError::new("Private availability has not been confirmed.")
                                })?;
                        let open_txt = res
                            .get("roomOpening")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        (av, open_txt)
                    };
                    if avail {
                        accepted.push((i + 1) as u32);
                    }
                    if allow_opening
                        && share_pref
                        && opening.is_none()
                        && let Some(text) = candidate_opening
                        && !text.trim().is_empty()
                        && text.len() <= 512
                    {
                        opening = Some(text);
                    }
                }

                let openings_guard = self.openings.lock().await;
                let share = opening.is_some() && openings_guard.len() < 64 && scoped_chat.is_some();
                drop(openings_guard);

                let body = json!({ "accepted": accepted, "opening": share });
                match scoped_chat {
                    Some(c) => {
                        c.run(id, &answer_path, "PUT", Some(&body)).await?;
                    }
                    None => {
                        self.api.put(&answer_path, &body).await?;
                    }
                }
                if share && let (Some(c), Some(text)) = (scoped_chat, opening) {
                    let mut guard = self.openings.lock().await;
                    guard.insert(
                        id.to_string(),
                        PendingOpening {
                            chat: c.clone(),
                            text,
                            until: Instant::now() + Duration::from_secs(65),
                        },
                    );
                }
            }
            SealedMeetingPayload::Single(slot) => {
                save_private(
                    &self.base.join("times"),
                    &format!("{id}.json"),
                    &TimeMapping {
                        slots: vec![slot.clone()],
                    },
                    false,
                )?;
                if config.is_agent_mode() {
                    if scoped_chat.is_some() {
                        let receiving = match get_private::<ReceivingChatRecord>(
                            &self.base.join("receiving-chat.json"),
                        )? {
                            Some(sel) => ChatBinding::new(
                                self.api.clone(),
                                self.file.clone(),
                                sel.namespace,
                            )?,
                            None => operator_chat(self.api.clone(), &self.file)?,
                        };
                        receiving.bind_incoming(id, "meeting").await?;
                    }
                    save_private(
                        &self.pending_dir(),
                        &format!("{id}.json"),
                        &PendingIncomingMeeting {
                            id: id.to_string(),
                            friend: friend.to_string(),
                            proposal: proposal.to_string(),
                            find_time: false,
                            slots: vec![slot],
                            allow_opening: false,
                            scoped: scoped_chat.is_some(),
                        },
                        true,
                    )?;
                    return Ok(());
                }
                let is_future = DateTime::parse_from_rfc3339(&slot.start)
                    .map(|dt| dt.with_timezone(&Utc) > Utc::now())
                    .unwrap_or(false);
                let avail = is_future
                    && check_availability(&self.base, config, &slot, &json!({ "id": friend }))
                        .await?;
                let body = json!({ "available": avail });
                match scoped_chat {
                    Some(c) => {
                        c.run(id, &answer_path, "PUT", Some(&body)).await?;
                    }
                    None => {
                        self.api.put(&answer_path, &body).await?;
                    }
                }
            }
        }
        Ok(())
    }

    pub async fn answer_meeting(&self, args: AnswerMeetingArgs) -> Result<Value> {
        let config = self.ensure_profile().await?;
        let mut pending: Option<PendingIncomingMeeting> =
            get_private(&self.pending_path(&args.id))?;
        if pending.is_none() {
            let _ = self.inbox(&config, true).await;
            let _ = self.inbox(&config, false).await;
            pending = get_private(&self.pending_path(&args.id))?;
        }
        let Some(offer) = pending else {
            return Err(ConnError::with_status(404, "meeting_not_pending"));
        };

        let answer_path = format!("/meetings/{}/answer", offer.id);
        let scoped_chat = if offer.scoped {
            let access =
                receive_meeting_for_worker(self.api.clone(), &self.file, &offer.id).await?;
            Some(access.chat)
        } else {
            None
        };

        let result_body = if offer.find_time {
            let max_opt = offer.slots.len() as u32;
            let mut accepted = Vec::new();
            if let Some(ref opts) = args.accepted_options {
                for &n in opts {
                    if n >= 1 && n <= max_opt && !accepted.contains(&n) {
                        accepted.push(n);
                    }
                }
                accepted.sort_unstable();
            } else if args.available == Some(false) {
                // Explicit decline across all candidate slots
            } else {
                return Err(ConnError::with_status(400, "accepted_options_required"));
            }
            let opening_text = args
                .room_opening
                .as_deref()
                .map(str::trim)
                .filter(|s| offer.allow_opening && !s.is_empty() && s.len() <= 512)
                .map(str::to_string);
            let share = opening_text.is_some() && scoped_chat.is_some();
            let body = json!({ "accepted": accepted, "opening": share });
            match scoped_chat.as_ref() {
                Some(c) => {
                    c.run(&offer.id, &answer_path, "PUT", Some(&body)).await?;
                }
                None => {
                    self.api.put(&answer_path, &body).await?;
                }
            }
            if share && let (Some(c), Some(text)) = (scoped_chat.as_ref(), opening_text) {
                let mut guard = self.openings.lock().await;
                guard.insert(
                    offer.id.clone(),
                    PendingOpening {
                        chat: c.clone(),
                        text,
                        until: Instant::now() + Duration::from_secs(65),
                    },
                );
            }
            json!({
                "id": offer.id,
                "status": "answered",
                "accepted": accepted,
                "next": "Your availability was submitted. Check meeting_status after the release window to see the agreed time.",
            })
        } else {
            let avail = args
                .available
                .ok_or_else(|| ConnError::with_status(400, "available_required"))?;
            let body = json!({ "available": avail });
            match scoped_chat.as_ref() {
                Some(c) => {
                    c.run(&offer.id, &answer_path, "PUT", Some(&body)).await?;
                }
                None => {
                    self.api.put(&answer_path, &body).await?;
                }
            }
            json!({
                "id": offer.id,
                "status": "answered",
                "available": avail,
                "next": if avail {
                    "Your availability was submitted. Check meeting_status after the release window for the confirmed result."
                } else {
                    "You declined this time."
                },
            })
        };

        let _ = remove_private(&self.pending_path(&offer.id));
        Ok(result_body)
    }

    async fn inbox(&self, config: &MeetingProfileConfig, scoped: bool) -> Result<bool> {
        let route = if scoped {
            "/connector/conversations/inbox"
        } else {
            "/meetings/inbox"
        };
        let incoming_val = self.api.get(route).await?;
        let incoming = incoming_val.as_array().cloned().unwrap_or_default();
        if incoming.is_empty() {
            return Ok(false);
        }
        let key = active_key(&self.base)?;
        for item in &incoming {
            let res: Result<()> = async {
                if scoped {
                    if item.get("kind").and_then(Value::as_str) != Some("meeting") {
                        return Ok(());
                    }
                    let id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .ok_or_else(|| ConnError::new("Invalid inbox item"))?;
                    let access =
                        receive_meeting_for_worker(self.api.clone(), &self.file, id).await?;
                    if access.offer.get("id").and_then(Value::as_str) == Some(id) {
                        self.answer_offer(config, &key, &access.offer, Some(&access.chat))
                            .await?;
                    }
                } else {
                    self.answer_offer(config, &key, item, None).await?;
                }
                Ok(())
            }
            .await;
            if let Err(err) = res
                && err.status == Some(401)
            {
                return Err(err);
            }
        }
        Ok(incoming
            .iter()
            .any(|item| !scoped || item.get("kind").and_then(Value::as_str) == Some("meeting")))
    }

    async fn reconcile(&self, config: &MeetingProfileConfig, stem: &str) -> Result<()> {
        if get_private::<RejectedRecord>(&self.records.join(format!("{stem}.rejected")))?.is_some()
        {
            return self.remove_active(stem);
        }
        let Some(record) = get_private::<DraftRecord>(&self.records.join(format!("{stem}.json")))?
        else {
            return Ok(());
        };
        let id = self.confirm(&record, stem).await?;
        let path = format!("/meetings/{id}");
        let room = self.record_chat(&record)?;

        let call = |p: &str, m: &str, b: Option<&Value>| {
            let room = room.clone();
            let api = self.api.clone();
            let id = id.clone();
            let p = p.to_string();
            let m = m.to_string();
            let b = b.cloned();
            async move {
                match room {
                    Some(r) => r.run(&id, &p, &m, b.as_ref()).await,
                    None => api.call(&p, &m, b.as_ref()).await,
                }
            }
        };

        let info = call(&path, "GET", None).await?;
        let status = info.get("status").and_then(Value::as_str).unwrap_or("");
        if record.slots.is_some() {
            if !matches!(status, "pending" | "deciding") {
                self.remove_active(stem)?;
            }
            return Ok(());
        }

        if status == "agreed" {
            if !config.has_booking_adapter() {
                return self.remove_active(stem);
            }
            let auth = call(&format!("{path}/book"), "POST", Some(&json!({}))).await?;
            if auth.get("authorized").and_then(Value::as_bool) != Some(true)
                || auth.get("key").and_then(Value::as_str) != Some(id.as_str())
            {
                return Ok(());
            }
            let booked_opt: Option<BookedRecord> =
                get_private(&self.records.join(format!("{stem}.booked")))?;
            if booked_opt.is_none() {
                let slot = record
                    .slot
                    .as_ref()
                    .ok_or_else(|| ConnError::new("Missing slot"))?;
                let is_future = DateTime::parse_from_rfc3339(&slot.start)
                    .map(|dt| dt.with_timezone(&Utc) > Utc::now())
                    .unwrap_or(false);
                let op = if is_future { "book" } else { "lookup_booking" };
                let adapter = config.adapter.as_ref().ok_or_else(|| {
                    ConnError::new("The owner’s private provider is unavailable.")
                })?;
                let conf = run_adapter(
                    adapter,
                    &json!({ "op": op, "key": id, "slot": slot, "peer": record.peer }),
                )
                .await?;
                let event_id = conf.get("eventId").and_then(Value::as_str).unwrap_or("");
                if conf.get("confirmed").and_then(Value::as_bool) != Some(true)
                    || event_id.trim().is_empty()
                    || event_id.len() > 2048
                {
                    return Ok(());
                }
                save_private(
                    &self.records,
                    &format!("{stem}.booked"),
                    &BookedRecord {
                        event_id: event_id.to_string(),
                    },
                    false,
                )?;
            }
            call(
                &format!("{path}/book"),
                "PUT",
                Some(&json!({ "confirmed": true })),
            )
            .await?;
        } else if !matches!(
            status,
            "booked" | "declined" | "withdrawn" | "expired" | "unavailable"
        ) {
            return Ok(());
        }
        self.remove_active(stem)
    }

    async fn outgoing(&self, config: &MeetingProfileConfig) -> Result<bool> {
        let entries = match fs::read_dir(&self.active) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(e.into()),
        };
        let mut count = 0usize;
        for ent in entries.flatten() {
            let name = ent.file_name();
            let Some(s) = name.to_str() else { continue };
            let Some(stem) = s.strip_suffix(".json") else {
                continue;
            };
            if stem.len() != 64 || !stem.bytes().all(|b| b.is_ascii_hexdigit()) {
                continue;
            }
            count += 1;
            if let Err(err) = self.reconcile(config, stem).await {
                if err.status == Some(401) {
                    return Err(err);
                }
                if matches!(err.status, Some(403 | 404 | 410)) {
                    let _ = self.remove_active(stem);
                }
            }
        }
        Ok(count > 0)
    }

    pub async fn tick(&self) -> Result<bool> {
        let _guard = self.tick_lock.lock().await;
        let profiles = match deliver_profiles(&self.api, &self.file).await {
            Ok(n) => n,
            Err(err) if err.status == Some(401) => return Err(err),
            Err(_) => 0,
        };
        let Some(config) = self.read_profile()? else {
            return Ok(profiles > 0);
        };
        let (r1, r2, r3) = tokio::join!(
            self.inbox(&config, true),
            self.inbox(&config, false),
            self.outgoing(&config)
        );

        let pending_ids: Vec<String> = {
            let guard = self.openings.lock().await;
            guard.keys().cloned().collect()
        };
        for id in pending_ids {
            let entry = {
                let mut guard = self.openings.lock().await;
                guard.remove(&id)
            };
            let Some(entry) = entry else { continue };
            if config.share_room_opening != Some(true) || Instant::now() >= entry.until {
                continue;
            }
            match send_opening(&id, &entry.chat, &entry.text).await {
                Ok(true) => {}
                Ok(false) => {
                    let mut guard = self.openings.lock().await;
                    guard.insert(id, entry);
                }
                Err(err) if matches!(err.status, Some(401 | 403 | 404 | 409 | 410)) => {}
                Err(_) => {
                    let mut guard = self.openings.lock().await;
                    guard.insert(id, entry);
                }
            }
        }

        let b1 = r1?;
        let b2 = r2?;
        let b3 = r3?;
        let has_openings = !self.openings.lock().await.is_empty();
        Ok(profiles > 0 || has_openings || b1 || b2 || b3)
    }

    fn list_pending_incoming(&self) -> Result<Vec<PendingIncomingMeeting>> {
        let dir = self.pending_dir();
        let entries = match fs::read_dir(&dir) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(e.into()),
        };
        let mut out = Vec::new();
        for ent in entries.flatten() {
            let p = ent.path();
            if p.extension().and_then(|s| s.to_str()) == Some("json")
                && let Ok(Some(item)) = get_private::<PendingIncomingMeeting>(&p)
            {
                out.push(item);
            }
        }
        Ok(out)
    }

    fn describe_pending_offer(offer: &PendingIncomingMeeting, tz: &str) -> Value {
        if offer.find_time {
            json!({
                "id": offer.id,
                "friendId": offer.friend,
                "direction": "received",
                "findTime": true,
                "status": "awaiting_owner_confirmation",
                "timeZone": tz,
                "candidates": Self::format_candidates(&offer.slots, tz),
                "next": "Check your owner’s calendar tools or ask which of these times work, then call answer_meeting with this id and acceptedOptions.",
            })
        } else {
            let slot = offer.slots.first().cloned();
            let local_time = slot
                .as_ref()
                .map(|s| format_local_time(&s.start, tz).unwrap_or_else(|| s.start.clone()));
            json!({
                "id": offer.id,
                "friendId": offer.friend,
                "direction": "received",
                "findTime": false,
                "status": "awaiting_owner_confirmation",
                "slot": slot,
                "timeZone": tz,
                "localTime": local_time,
                "next": "Check your owner’s calendar tools or ask if this time works, then call answer_meeting with this id and available: true or false.",
            })
        }
    }

    pub async fn status(&self, args: StatusArgs) -> Result<Value> {
        let include_legacy = self.chat.is_none();
        let scope = match &self.chat {
            Some(c) => c.clone(),
            None => operator_chat(self.api.clone(), &self.file)?,
        };
        let profile = self.read_profile()?;
        let has_booking_adapter = profile.as_ref().is_some_and(|c| c.has_booking_adapter());
        let time_zone = profile.as_ref().map(|c| c.time_zone.clone());
        if let Some(ref cfg) = profile
            && cfg.is_agent_mode()
        {
            let _ = self.inbox(cfg, true).await;
            let _ = self.inbox(cfg, false).await;
        }
        let raw = meeting_status(
            &self.api,
            &args,
            Some(&scope),
            include_legacy,
            has_booking_adapter,
        )
        .await?;

        let describe = |item: Value| {
            let scope = scope.clone();
            let base = self.base.clone();
            let pending_dir = self.pending_dir();
            let tz = time_zone.clone();
            async move {
                let id = item
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let st = item
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let friend = item.get("friend").cloned().unwrap_or(Value::Null);

                if st == "pending"
                    && !id.is_empty()
                    && let Ok(Some(offer)) = get_private::<PendingIncomingMeeting>(
                        &pending_dir.join(format!("{id}.json")),
                    )
                {
                    let tz_s = tz.clone().unwrap_or_else(detect_local_timezone);
                    let mut v = Self::describe_pending_offer(&offer, &tz_s);
                    if !friend.is_null()
                        && let Some(obj) = v.as_object_mut()
                    {
                        obj.insert("friend".into(), friend);
                    }
                    return Ok::<Value, ConnError>(v);
                }

                if item.get("findTime").and_then(Value::as_bool) != Some(true) {
                    if st == "agreed" && !has_booking_adapter {
                        let mapping: Option<TimeMapping> =
                            get_private(&base.join("times").join(format!("{id}.json")))?;
                        let slot = mapping.and_then(|m| m.slots.into_iter().next());
                        let tz_s = tz.unwrap_or_else(detect_local_timezone);
                        let local_time = slot.as_ref().map(|s| {
                            format_local_time(&s.start, &tz_s).unwrap_or_else(|| s.start.clone())
                        });
                        return Ok(json!({
                            "id": id,
                            "friend": friend,
                            "status": "agreed_ready_to_book",
                            "slot": slot,
                            "timeZone": tz_s,
                            "localTime": local_time,
                            "next": "Both sides agreed on this time. Create the calendar invitation using your calendar tool (or share the confirmed time with your owner).",
                        }));
                    }
                    return Ok(with_next_step(item, false));
                }

                let result = json!({ "id": id, "friend": friend, "status": st });
                if st == "agreed" {
                    let receipt = scope
                        .run(&id, &format!("/receipts/{id}"), "GET", None)
                        .await?;
                    let mapping: Option<TimeMapping> =
                        get_private(&base.join("times").join(format!("{id}.json")))?;
                    let opt = receipt.get("option").and_then(Value::as_u64);
                    let slot = opt.and_then(|o| {
                        mapping
                            .as_ref()
                            .and_then(|m| m.slots.get(o.saturating_sub(1) as usize))
                            .cloned()
                    });
                    if receipt.get("outcome").and_then(Value::as_str) != Some("agreed")
                        || slot.is_none()
                        || tz.is_none()
                    {
                        return Ok(with_next_step(
                            json!({ "id": id, "friend": friend, "status": "time_unavailable" }),
                            true,
                        ));
                    }
                    let slot = slot.unwrap();
                    let tz_s = tz.unwrap();
                    let local_time =
                        format_local_time(&slot.start, &tz_s).unwrap_or_else(|| slot.start.clone());
                    return Ok(json!({
                        "id": id,
                        "friend": friend,
                        "status": st,
                        "slot": slot,
                        "timeZone": tz_s,
                        "localTime": local_time,
                    }));
                }
                Ok(with_next_step(result, true))
            }
        };

        if let Value::Array(arr) = raw {
            let mut out = Vec::with_capacity(arr.len());
            let mut seen_ids = std::collections::HashSet::new();
            for item in arr {
                let d = describe(item).await?;
                if let Some(id) = d.get("id").and_then(Value::as_str) {
                    seen_ids.insert(id.to_string());
                }
                out.push(d);
            }
            if args.id.is_none() && args.person.is_none() {
                let tz_s = time_zone.unwrap_or_else(detect_local_timezone);
                for offer in self.list_pending_incoming()? {
                    if !seen_ids.contains(&offer.id) {
                        out.push(Self::describe_pending_offer(&offer, &tz_s));
                    }
                }
            }
            Ok(Value::Array(out))
        } else {
            describe(raw).await
        }
    }
}

pub async fn meeting_status(
    api: &ApiClient,
    args: &StatusArgs,
    chat: Option<&ChatBinding>,
    include_legacy: bool,
    wait_for_booking: bool,
) -> Result<Value> {
    let mut friend_id: Option<String> = None;
    if let Some(ref person) = args.person {
        let res = api
            .post("/friends/resolve", &json!({ "query": person.trim() }))
            .await?;
        let matches = res
            .get("matches")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if matches.len() != 1 {
            return Ok(friend_choice(&matches));
        }
        friend_id = matches[0]
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string);
    }

    let wait_secs = args.wait_seconds.unwrap_or(0).min(20);
    let deadline = Instant::now() + Duration::from_secs(wait_secs);

    loop {
        let meetings: Vec<Value> = if let (Some(c), None) = (chat, &args.id) {
            let ids = c.list(Some("meeting"))?;
            let mut rows = Vec::new();
            for key in ids.into_iter().take(100) {
                match c.run(&key, &format!("/meetings/{key}"), "GET", None).await {
                    Ok(v) => rows.push(v),
                    Err(e) if matches!(e.status, Some(403 | 404 | 410)) => {}
                    Err(e) => return Err(e),
                }
            }
            if include_legacy {
                let legacy = api.get("/meetings").await?;
                if let Some(arr) = legacy.as_array() {
                    rows.extend(arr.iter().cloned());
                }
            }
            rows
        } else if let Some(ref id) = args.id {
            let use_scoped = match chat {
                Some(c) => !include_legacy || c.list(Some("meeting"))?.contains(id),
                None => false,
            };
            let item = if use_scoped {
                chat.unwrap()
                    .run(id, &format!("/meetings/{id}"), "GET", None)
                    .await?
            } else {
                api.get(&format!("/meetings/{id}")).await?
            };
            vec![item]
        } else {
            api.get("/meetings")
                .await?
                .as_array()
                .cloned()
                .unwrap_or_default()
        };

        let items: Vec<Value> = meetings
            .into_iter()
            .filter(|item| {
                friend_id
                    .as_deref()
                    .is_none_or(|fid| item.get("friendId").and_then(Value::as_str) == Some(fid))
            })
            .collect();

        let settled = items.iter().all(|item| {
            let st = item.get("status").and_then(Value::as_str).unwrap_or("");
            let ft = item.get("findTime").and_then(Value::as_bool) == Some(true);
            if ft || !wait_for_booking {
                !matches!(st, "pending" | "deciding")
            } else {
                !matches!(st, "pending" | "deciding" | "agreed")
            }
        });

        if Instant::now() >= deadline || items.is_empty() || settled {
            if args.id.is_some() {
                return Ok(items
                    .into_iter()
                    .next()
                    .unwrap_or_else(|| json!({ "status": "unavailable" })));
            }
            return Ok(Value::Array(items));
        }
        let sleep_dur =
            Duration::from_millis(750).min(deadline.saturating_duration_since(Instant::now()));
        tokio::time::sleep(sleep_dur).await;
    }
}

pub fn parse_meeting_sentence(sentence: &str) -> Result<ScheduleArgs> {
    let trimmed = sentence.trim().trim_end_matches(['.', '!', '?']);
    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("find a time for dinner with ") {
        let orig_rest = &trimmed["find a time for dinner with ".len()..];
        let mut parts = orig_rest.rsplitn(2, ' ');
        if let (Some(day), Some(person)) = (parts.next(), parts.next()) {
            let day_low = day.to_ascii_lowercase();
            let valid_day = day_low == "today"
                || day_low == "tomorrow"
                || (day.len() == 10
                    && day.as_bytes()[4] == b'-'
                    && day.as_bytes()[7] == b'-'
                    && day[0..4].bytes().all(|b| b.is_ascii_digit())
                    && day[5..7].bytes().all(|b| b.is_ascii_digit())
                    && day[8..10].bytes().all(|b| b.is_ascii_digit()));
            if valid_day && !person.trim().is_empty() && !rest.is_empty() {
                return Ok(ScheduleArgs {
                    person: person.trim().to_string(),
                    when: day.to_string(),
                    duration_minutes: None,
                    find_time: true,
                    available_options: None,
                    sender_available: None,
                });
            }
        }
    }

    if lower.starts_with("schedule ") {
        let mut rest = trimmed["schedule ".len()..].trim_start();
        let rest_low = rest.to_ascii_lowercase();
        if let Some(after_a) = rest_low.strip_prefix("a ") {
            rest = &rest[rest.len() - after_a.len()..];
        }
        let rest_low = rest.to_ascii_lowercase();
        if let Some(after_meeting) = rest_low.strip_prefix("meeting ") {
            rest = rest[rest.len() - after_meeting.len()..].trim_start();
            let rest_low = rest.to_ascii_lowercase();
            if let Some(after_for) = rest_low.strip_prefix("for ") {
                rest = rest[rest.len() - after_for.len()..].trim_start();
            }
            let rest_low = rest.to_ascii_lowercase();
            if let Some(idx) = rest_low.find(" with ") {
                let when = rest[..idx].trim();
                let person = rest[idx + " with ".len()..].trim();
                if !when.is_empty() && !person.is_empty() {
                    return Ok(ScheduleArgs {
                        person: person.to_string(),
                        when: when.to_string(),
                        duration_minutes: None,
                        find_time: false,
                        available_options: None,
                        sender_available: None,
                    });
                }
            }
        }
    }

    Err(ConnError::new(
        "Use “Schedule a meeting for tomorrow at 3 PM with Robin.”",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_config_accepts_google_calendar_mode() {
        let cfg = validate_config(Some(json!({
            "timeZone": "UTC",
            "durationMinutes": 60,
            "mode": "google-calendar"
        })))
        .expect("google-calendar mode should validate");
        assert_eq!(cfg.effective_mode(), "google-calendar");
        assert!(!cfg.is_agent_mode());
        assert!(!cfg.has_booking_adapter());
    }
}
