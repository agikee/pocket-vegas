use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use pv_core::crypto::{digest_hex, random_token};
use pv_core::input::is_token43;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Sha256;
use uuid::Uuid;

use crate::client::{ApiClient, PairedAudience};
use crate::error::{ConnError, Result};
use crate::private_record::{append_extension_path, get_private, remove_private, save_private};

type HmacSha256 = Hmac<Sha256>;

fn is_uuid(s: &str) -> bool {
    s.len() == 36 && Uuid::parse_str(s).is_ok()
}

fn valid_secret(s: &str) -> bool {
    is_token43(s)
}

fn derive_bytes(namespace: &str, label: &str) -> Result<[u8; 32]> {
    let key = URL_SAFE_NO_PAD
        .decode(namespace)
        .map_err(|_| ConnError::new("Invalid local binding"))?;
    let mut mac =
        <HmacSha256 as Mac>::new_from_slice(&key).map_err(|_| ConnError::new("Invalid key"))?;
    mac.update(label.as_bytes());
    Ok(mac.finalize().into_bytes().into())
}

pub fn scoped_key(namespace: &str, key: &str) -> Result<String> {
    let full = derive_bytes(
        namespace,
        &format!("request-key/{}", key.to_ascii_lowercase()),
    )?;
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&full[..16]);
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    Ok(Uuid::from_bytes(bytes).to_string())
}

fn check_address(id: &str, path: &str) -> Result<()> {
    if !is_uuid(id) {
        return Err(ConnError::not_found());
    }
    let trimmed = path.strip_prefix('/').ok_or_else(ConnError::not_found)?;
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.is_empty() || parts.len() > 3 {
        return Err(ConnError::not_found());
    }
    if !matches!(parts[0], "requests" | "receipts" | "meetings") {
        return Err(ConnError::not_found());
    }
    if parts.len() >= 2 && parts[1] != id {
        return Err(ConnError::not_found());
    }
    if parts.len() == 3 && !matches!(parts[2], "answer" | "approval" | "book" | "opening") {
        return Err(ConnError::not_found());
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrantLease {
    pub id: String,
    pub token: String,
    #[serde(rename = "expiresAt")]
    pub expires_at: String,
}

fn check_grant(val: &Value, expected_id: Option<&str>) -> Result<GrantLease> {
    let id = val
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| ConnError::new("Invalid participant credential"))?;
    let token = val
        .get("token")
        .and_then(Value::as_str)
        .ok_or_else(|| ConnError::new("Invalid participant credential"))?;
    let expires_at = val
        .get("expiresAt")
        .and_then(Value::as_str)
        .ok_or_else(|| ConnError::new("Invalid participant credential"))?;
    if !is_uuid(id) || expected_id.is_some_and(|e| e != id) {
        return Err(ConnError::new("Invalid participant credential"));
    }
    let suffix = token
        .strip_prefix("pvr_")
        .ok_or_else(|| ConnError::new("Invalid participant credential"))?;
    if !is_token43(suffix) || DateTime::parse_from_rfc3339(expires_at).is_err() {
        return Err(ConnError::new("Invalid participant credential"));
    }
    Ok(GrantLease {
        id: id.to_string(),
        token: token.to_string(),
        expires_at: expires_at.to_string(),
    })
}

#[derive(Debug, Serialize, Deserialize)]
struct StoredSecret {
    secret: String,
}

fn stored_secret(dir: &Path, name: &str) -> Result<String> {
    let existing: Option<StoredSecret> = get_private(&dir.join(name))?;
    let rec = match existing {
        Some(v) => v,
        None => save_private(
            dir,
            name,
            &StoredSecret {
                secret: random_token(),
            },
            false,
        )?,
    };
    if !valid_secret(&rec.secret) {
        return Err(ConnError::new("Invalid local binding"));
    }
    Ok(rec.secret)
}

fn incoming_proof(file: &Path, id: &str) -> Result<String> {
    if !is_uuid(id) {
        return Err(ConnError::not_found());
    }
    let dir = append_extension_path(file, ".conversations").join("incoming");
    stored_secret(&dir, &format!("{id}.proof"))
}

struct ReceiverGrant {
    binding: String,
    grant: GrantLease,
    offer: Value,
}

async fn receiver_grant(
    api: &ApiClient,
    file: &Path,
    id: &str,
    kind: &str,
    shortlist_chat: Option<&str>,
) -> Result<ReceiverGrant> {
    let binding = match shortlist_chat {
        Some(namespace) => {
            URL_SAFE_NO_PAD.encode(derive_bytes(namespace, &format!("receive-shortlist/{id}"))?)
        }
        None => incoming_proof(file, id)?,
    };
    let mut input = json!({ "id": id, "binding": binding, "kind": kind });
    if shortlist_chat.is_some() {
        input["shortlist"] = json!(true);
    }
    let result = api.post("/connector/conversations/receive", &input).await?;
    let grant = check_grant(&result, Some(id))?;
    let offer = result.get("offer").cloned().unwrap_or(Value::Null);
    Ok(ReceiverGrant {
        binding,
        grant,
        offer,
    })
}

pub(crate) fn pairing_audience(api: &ApiClient, file: &Path) -> Result<PairedAudience> {
    let device: Value = get_private(file)?.ok_or_else(ConnError::not_found)?;
    let agent_id = device
        .get("agentId")
        .and_then(Value::as_str)
        .filter(|s| is_uuid(s))
        .ok_or_else(ConnError::not_found)?;
    let origin = device
        .get("origin")
        .and_then(Value::as_str)
        .ok_or_else(ConnError::not_found)?;
    let aud = PairedAudience {
        origin: origin.to_string(),
        agent_id: agent_id.to_string(),
    };
    if let Some(paired) = api.paired_audience()
        && paired != &aud
    {
        return Err(ConnError::not_found());
    }
    Ok(aud)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RoomGrantRecord {
    id: String,
    kind: String,
    binding: String,
    audience: PairedAudience,
    #[serde(rename = "createdAt")]
    created_at: u64,
}

#[derive(Debug, Serialize, Deserialize)]
struct IncomingClaim {
    label: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct RevokedMarker {
    revoked: bool,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_millis() as u64
}

fn store_grant(
    rooms: &Path,
    kind: &str,
    binding: &str,
    grant: &GrantLease,
    audience: &PairedAudience,
) -> Result<()> {
    let rec_name = format!("{}.json", grant.id);
    let current: RoomGrantRecord = match get_private(&rooms.join(&rec_name))? {
        Some(c) => c,
        None => save_private(
            rooms,
            &rec_name,
            &RoomGrantRecord {
                id: grant.id.clone(),
                kind: kind.to_string(),
                binding: binding.to_string(),
                audience: audience.clone(),
                created_at: now_ms(),
            },
            false,
        )?,
    };
    if current.kind != kind || current.binding != binding || &current.audience != audience {
        return Err(ConnError::not_found());
    }
    let lease_name = format!("{}.lease", grant.id);
    let existing_lease: Option<GrantLease> = get_private(&rooms.join(&lease_name))?;
    let need_save = match existing_lease {
        Some(l) => l.token != grant.token || l.expires_at != grant.expires_at,
        None => true,
    };
    if need_save {
        save_private(rooms, &lease_name, grant, true)?;
    }
    Ok(())
}

#[derive(Clone)]
pub struct ChatBinding {
    api: ApiClient,
    file: PathBuf,
    namespace: String,
    root: PathBuf,
    label: String,
    rooms: PathBuf,
}

impl ChatBinding {
    pub fn new(api: ApiClient, file: PathBuf, namespace: String) -> Result<Self> {
        if !valid_secret(&namespace) {
            return Err(ConnError::new("A trusted chat binding is required."));
        }
        let root = append_extension_path(&file, ".conversations");
        let label = digest_hex(&namespace);
        let rooms = root.join("chats").join(&label).join("rooms");
        Ok(Self {
            api,
            file,
            namespace,
            root,
            label,
            rooms,
        })
    }

    pub fn namespace(&self) -> &str {
        &self.namespace
    }

    fn read_ref(&self, id: &str) -> Result<Option<RoomGrantRecord>> {
        if !is_uuid(id) {
            return Err(ConnError::not_found());
        }
        get_private(&self.rooms.join(format!("{id}.json")))
    }

    /// Recorded on the host after the grant was issued. Once this upper
    /// bound passes, the server's original 24-hour room has also expired.
    pub(crate) fn may_have_room_authority(&self, id: &str) -> Result<bool> {
        let day_ms = 24 * 60 * 60 * 1000;
        Ok(self
            .read_ref(id)?
            .is_some_and(|r| r.created_at == 0 || now_ms() <= r.created_at.saturating_add(day_ms)))
    }

    pub async fn start(&self, kind: &str, input: &Value) -> Result<String> {
        if !matches!(kind, "request" | "meeting") {
            return Err(ConnError::new("Invalid conversation start"));
        }
        let raw_key = input
            .get("key")
            .and_then(Value::as_str)
            .filter(|s| is_uuid(s))
            .ok_or_else(|| ConnError::new("Invalid conversation start"))?;
        let key = if kind == "request" {
            scoped_key(&self.namespace, raw_key)?
        } else {
            raw_key.to_string()
        };
        let binding =
            URL_SAFE_NO_PAD.encode(derive_bytes(&self.namespace, &format!("{kind}/{key}"))?);
        let audience = pairing_audience(&self.api, &self.file)?;
        let mut scoped_input = input
            .as_object()
            .cloned()
            .ok_or_else(|| ConnError::new("Invalid conversation start"))?;
        scoped_input.insert("key".into(), Value::String(key));
        let result = self
            .api
            .post(
                "/connector/conversations/start",
                &json!({ "kind": kind, "binding": binding, "input": Value::Object(scoped_input) }),
            )
            .await?;
        let grant = check_grant(&result, None)?;
        store_grant(&self.rooms, kind, &binding, &grant, &audience)?;
        Ok(grant.id)
    }

    pub async fn start_practice(&self) -> Result<String> {
        let key = scoped_key(&self.namespace, "practice-dinner-v1")?;
        let binding =
            URL_SAFE_NO_PAD.encode(derive_bytes(&self.namespace, &format!("practice/{key}"))?);
        let audience = pairing_audience(&self.api, &self.file)?;
        let result = self
            .api
            .post(
                "/connector/practice",
                &json!({ "key": key, "binding": binding }),
            )
            .await?;
        let grant = check_grant(&result, None)?;
        store_grant(&self.rooms, "practice", &binding, &grant, &audience)?;
        Ok(grant.id)
    }

    pub async fn bind_incoming(&self, id: &str, kind: &str) -> Result<String> {
        self.bind_incoming_offer(id, kind, false).await?;
        Ok(id.to_owned())
    }

    pub(crate) async fn bind_incoming_offer(
        &self,
        id: &str,
        kind: &str,
        shortlist: bool,
    ) -> Result<Value> {
        if !matches!(kind, "request" | "meeting") || !is_uuid(id) {
            return Err(ConnError::not_found());
        }
        let folder = self.root.join("incoming");
        let claim_file = format!("{id}.chat");
        let previous: Option<IncomingClaim> = get_private(&folder.join(&claim_file))?;
        if let Some(prev) = previous
            && prev.label != self.label
        {
            return Err(ConnError::not_found());
        }
        let audience = pairing_audience(&self.api, &self.file)?;
        let rg = receiver_grant(
            &self.api,
            &self.file,
            id,
            kind,
            shortlist.then_some(self.namespace()),
        )
        .await?;
        let claim = save_private(
            &folder,
            &claim_file,
            &IncomingClaim {
                label: self.label.clone(),
            },
            false,
        )?;
        if claim.label != self.label {
            return Err(ConnError::not_found());
        }
        store_grant(&self.rooms, kind, &rg.binding, &rg.grant, &audience)?;
        Ok(rg.offer)
    }

    pub async fn run(
        &self,
        id: &str,
        path: &str,
        method: &str,
        body: Option<&Value>,
    ) -> Result<Value> {
        check_address(id, path)?;
        let record = self.read_ref(id)?.ok_or_else(ConnError::not_found)?;
        let revoked: Option<RevokedMarker> =
            get_private(&self.rooms.join(format!("{id}.revoked")))?;
        if revoked.is_some() {
            return Err(ConnError::not_found());
        }
        let current = pairing_audience(&self.api, &self.file)?;
        if record.audience != current {
            return Err(ConnError::not_found());
        }
        let lease_file = self.rooms.join(format!("{id}.lease"));
        let renew = || async {
            let response = self
                .api
                .post(
                    "/connector/conversations/renew",
                    &json!({ "id": id, "binding": record.binding }),
                )
                .await?;
            let lease = check_grant(&response, Some(id))?;
            save_private(&self.rooms, &format!("{id}.lease"), &lease, true)?;
            Ok::<GrantLease, ConnError>(lease)
        };

        let mut lease: Option<GrantLease> = get_private(&lease_file)?;
        let expired = match &lease {
            Some(l) => DateTime::parse_from_rfc3339(&l.expires_at)
                .map(|dt| dt.with_timezone(&Utc) <= Utc::now())
                .unwrap_or(true),
            None => true,
        };
        if expired {
            if lease.is_some() {
                remove_private(&lease_file)?;
            }
            lease = Some(renew().await?);
        }

        let lease = lease.unwrap();
        let scoped_client = ApiClient::new(&record.audience.origin, Some(lease.token))?;
        match scoped_client.call(path, method, body).await {
            Ok(v) => Ok(v),
            Err(err) if err.status == Some(401) => {
                remove_private(&lease_file)?;
                let refreshed = renew().await?;
                let retry_client = ApiClient::new(&record.audience.origin, Some(refreshed.token))?;
                retry_client.call(path, method, body).await
            }
            Err(err) => Err(err),
        }
    }

    pub fn list(&self, kind: Option<&str>) -> Result<Vec<String>> {
        let dir_entries = match fs::read_dir(&self.rooms) {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(e) => return Err(e.into()),
        };
        let mut names = Vec::new();
        for ent in dir_entries.flatten() {
            if let Some(s) = ent.file_name().to_str() {
                names.push(s.to_string());
            }
        }
        let revoked: std::collections::HashSet<&str> = names
            .iter()
            .filter_map(|n| n.strip_suffix(".revoked"))
            .collect();
        let mut records: Vec<RoomGrantRecord> = Vec::new();
        for name in &names {
            if let Some(id) = name.strip_suffix(".json")
                && is_uuid(id)
                && !revoked.contains(id)
                && let Some(entry) = get_private::<RoomGrantRecord>(&self.rooms.join(name))?
                && kind.is_none_or(|k| entry.kind == k)
            {
                records.push(entry);
            }
        }
        records.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(records.into_iter().map(|r| r.id).collect())
    }

    pub async fn revoke(&self, id: &str) -> Result<Value> {
        let Some(record) = self.read_ref(id)? else {
            let rev: Option<RevokedMarker> =
                get_private(&self.rooms.join(format!("{id}.revoked")))?;
            if rev.is_some() {
                return Ok(json!({ "revoked": true }));
            }
            return Err(ConnError::not_found());
        };
        let current = pairing_audience(&self.api, &self.file)?;
        if record.audience != current {
            return Err(ConnError::not_found());
        }
        self.api
            .delete(
                &format!("/connector/conversations/{id}"),
                &json!({ "binding": record.binding }),
            )
            .await?;
        save_private(
            &self.rooms,
            &format!("{id}.revoked"),
            &RevokedMarker { revoked: true },
            false,
        )?;
        remove_private(&self.rooms.join(format!("{id}.lease")))?;
        remove_private(&self.rooms.join(format!("{id}.json")))?;
        Ok(json!({ "revoked": true }))
    }
}

pub fn operator_chat(api: ApiClient, file: &Path) -> Result<ChatBinding> {
    let dir = append_extension_path(file, ".conversations");
    let ns = stored_secret(&dir, "operator.json")?;
    ChatBinding::new(api, file.to_path_buf(), ns)
}

pub struct WorkerMeetingAccess {
    pub offer: Value,
    pub chat: ChatBinding,
}

pub async fn receive_meeting_for_worker(
    api: ApiClient,
    file: &Path,
    id: &str,
) -> Result<WorkerMeetingAccess> {
    let audience = pairing_audience(&api, file)?;
    let rg = receiver_grant(&api, file, id, "meeting", None).await?;
    let namespace = URL_SAFE_NO_PAD.encode(derive_bytes(&rg.binding, "incoming-meeting-worker")?);
    let chat = ChatBinding::new(api, file.to_path_buf(), namespace.clone())?;
    let rooms = append_extension_path(file, ".conversations")
        .join("chats")
        .join(digest_hex(&namespace))
        .join("rooms");
    store_grant(&rooms, "meeting", &rg.binding, &rg.grant, &audience)?;
    Ok(WorkerMeetingAccess {
        offer: rg.offer,
        chat,
    })
}

/// Read-only listing of released receipts across all local conversation rooms
/// authorized for this paired agent file. Skips rooms that are revoked, pending,
/// or no longer accessible (403/404).
pub async fn list_local_scoped_receipts(api: &ApiClient, file: &Path) -> Result<Vec<Value>> {
    let current = pairing_audience(api, file)?;
    let chats_dir = append_extension_path(file, ".conversations").join("chats");
    let chat_entries = match fs::read_dir(&chats_dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.into()),
    };

    let mut room_records: Vec<(PathBuf, RoomGrantRecord)> = Vec::new();
    for chat_ent in chat_entries.flatten() {
        let rooms_dir = chat_ent.path().join("rooms");
        let Ok(entries) = fs::read_dir(&rooms_dir) else {
            continue;
        };
        let mut names = Vec::new();
        for ent in entries.flatten() {
            if let Some(s) = ent.file_name().to_str() {
                names.push(s.to_string());
            }
        }
        let revoked: std::collections::HashSet<&str> = names
            .iter()
            .filter_map(|n| n.strip_suffix(".revoked"))
            .collect();
        for name in &names {
            if let Some(id) = name.strip_suffix(".json")
                && is_uuid(id)
                && !revoked.contains(id)
                && let Ok(Some(rec)) = get_private::<RoomGrantRecord>(&rooms_dir.join(name))
                && rec.audience == current
            {
                room_records.push((rooms_dir.clone(), rec));
            }
        }
    }

    room_records.sort_by(|a, b| {
        b.1.created_at
            .cmp(&a.1.created_at)
            .then_with(|| a.1.id.cmp(&b.1.id))
    });

    let mut receipts = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (rooms_dir, record) in room_records {
        if !seen.insert(record.id.clone()) {
            continue;
        }
        let lease_file = rooms_dir.join(format!("{}.lease", record.id));
        let mut lease: Option<GrantLease> = get_private(&lease_file).ok().flatten();
        let expired = match &lease {
            Some(l) => DateTime::parse_from_rfc3339(&l.expires_at)
                .map(|dt| dt.with_timezone(&Utc) <= Utc::now())
                .unwrap_or(true),
            None => true,
        };
        if expired {
            let renewed = api
                .post(
                    "/connector/conversations/renew",
                    &json!({ "id": record.id, "binding": record.binding }),
                )
                .await
                .and_then(|resp| check_grant(&resp, Some(&record.id)));
            match renewed {
                Ok(fresh) => {
                    let _ = save_private(&rooms_dir, &format!("{}.lease", record.id), &fresh, true);
                    lease = Some(fresh);
                }
                Err(err) if matches!(err.status, Some(403 | 404)) => continue,
                Err(_) => continue,
            }
        }
        let Some(lease) = lease else {
            continue;
        };
        let Ok(scoped_client) = ApiClient::new(&record.audience.origin, Some(lease.token)) else {
            continue;
        };
        let path = format!("/receipts/{}", record.id);
        match scoped_client.get(&path).await {
            Ok(v) => receipts.push(v),
            Err(err) if err.status == Some(401) => {
                if let Ok(resp) = api
                    .post(
                        "/connector/conversations/renew",
                        &json!({ "id": record.id, "binding": record.binding }),
                    )
                    .await
                    && let Ok(fresh) = check_grant(&resp, Some(&record.id))
                {
                    let _ = save_private(&rooms_dir, &format!("{}.lease", record.id), &fresh, true);
                    if let Ok(retry_client) =
                        ApiClient::new(&record.audience.origin, Some(fresh.token))
                        && let Ok(v) = retry_client.get(&path).await
                    {
                        receipts.push(v);
                    }
                }
            }
            Err(_) => {}
        }
    }

    Ok(receipts)
}
