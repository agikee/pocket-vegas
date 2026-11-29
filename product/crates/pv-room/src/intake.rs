use std::collections::BTreeMap;
use std::time::Duration;

use pv_core::crypto::{MeetingKeyPair, open_opening, open_profile};
use pv_core::profile::validate_profile_copy;
use pv_core::room_policy::RoomProfiles;
use pv_db::LiveConnection;
use tokio::sync::broadcast;
use tokio::time::{Instant, timeout_at};
use uuid::Uuid;
use zeroize::Zeroizing;

pub struct ProfilePolicy {
    pub side: String,
    pub fields: Vec<String>,
}

/// Receives optional encrypted `room_opening` and `delegate_profiles` concurrently on the
/// room's checked-out PostgreSQL connection via transient `LISTEN`/`NOTIFY` channels.
pub async fn receive_room_inputs(
    conn: &LiveConnection,
    request_id: Uuid,
    claim: Uuid,
    expects_opening: bool,
    policies: &[ProfilePolicy],
    remaining_ms: i64,
    mut cancel_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<(Option<Zeroizing<String>>, RoomProfiles), String> {
    let hex_id = request_id.simple().to_string();
    let opening_channel = format!("pv_dinner_{hex_id}");
    let profile_channel = format!("pv_profile_{hex_id}");

    let opening_allowed = expects_opening
        && policies
            .iter()
            .any(|p| p.side == "receiver" && p.fields.iter().any(|f| f == "room_opening"));

    let mut waiting_profiles: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for p in policies {
        if p.fields.iter().any(|f| f != "room_opening") {
            waiting_profiles.insert(p.side.clone(), p.fields.clone());
        }
    }

    if !opening_allowed && waiting_profiles.is_empty() {
        return Ok((None, RoomProfiles::default()));
    }
    if *cancel_rx.borrow() {
        return Ok((None, RoomProfiles::default()));
    }

    let mut rx = conn.notifications.resubscribe();
    let opening_key = opening_allowed.then(MeetingKeyPair::generate);
    let profile_key = (!waiting_profiles.is_empty()).then(MeetingKeyPair::generate);

    let mut waiting_opening = false;
    if let Some(ref ok) = opening_key {
        conn.client
            .batch_execute(&format!("LISTEN {opening_channel}"))
            .await
            .map_err(|e| format!("LISTEN opening failed: {e}"))?;
        let ready: bool = conn
            .client
            .query_one(
                "SELECT pv.prepare_opening($1,$2,$3) AS ready",
                &[&request_id, &claim, &ok.public_key],
            )
            .await
            .map_err(|e| format!("prepare_opening failed: {e}"))?
            .get("ready");
        waiting_opening = ready;
    }

    if let Some(ref pk) = profile_key {
        conn.client
            .batch_execute(&format!("LISTEN {profile_channel}"))
            .await
            .map_err(|e| format!("LISTEN profile failed: {e}"))?;
        conn.client
            .execute(
                "SELECT pv.profile_key($1,$2,$3)",
                &[&request_id, &claim, &pk.public_key],
            )
            .await
            .map_err(|e| format!("profile_key failed: {e}"))?;
    }

    let now = Instant::now();
    let opening_deadline = now + Duration::from_millis((remaining_ms - 1000).clamp(0, 5000) as u64);
    let profile_deadline =
        now + Duration::from_millis((remaining_ms - 1200).clamp(0, 18000) as u64);

    let mut opening_val: Option<Zeroizing<String>> = None;
    let mut profiles = RoomProfiles::default();
    let req_str = request_id.to_string();

    while waiting_opening || !waiting_profiles.is_empty() {
        if *cancel_rx.borrow() {
            break;
        }
        let now_loop = Instant::now();
        if waiting_opening && now_loop >= opening_deadline {
            waiting_opening = false;
        }
        if !waiting_profiles.is_empty() && now_loop >= profile_deadline {
            waiting_profiles.clear();
        }
        if !waiting_opening && waiting_profiles.is_empty() {
            break;
        }
        let next_deadline = match (waiting_opening, !waiting_profiles.is_empty()) {
            (true, true) => opening_deadline.min(profile_deadline),
            (true, false) => opening_deadline,
            (false, true) => profile_deadline,
            (false, false) => break,
        };

        tokio::select! {
            _ = cancel_rx.changed() => break,
            recv = timeout_at(next_deadline, rx.recv()) => {
                match recv {
                    Ok(Ok(notif)) => {
                        if waiting_opening && notif.channel() == opening_channel {
                            if let Some(ref ok) = opening_key
                                && let Ok(text) = open_opening(notif.payload(), &ok.private_key, &req_str)
                            {
                                opening_val = Some(text);
                                waiting_opening = false;
                            }
                        } else if !waiting_profiles.is_empty() && notif.channel() == profile_channel
                            && let Some(ref pk) = profile_key
                            && let Ok((side, box_str)) = serde_json::from_str::<(String, String)>(notif.payload())
                            && let Some(allowed) = waiting_profiles.get(&side)
                            && let Ok(raw_map) = open_profile(&box_str, &pk.private_key, &req_str, &side)
                        {
                            let filtered = validate_profile_copy(&raw_map, allowed);
                            if side == "sender" {
                                profiles.sender = Some(filtered);
                            } else if side == "receiver" {
                                profiles.receiver = Some(filtered);
                            }
                            waiting_profiles.remove(&side);
                        }
                    }
                    Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                    Ok(Err(broadcast::error::RecvError::Closed)) => break,
                    Err(_) => {
                        // One of the deadlines elapsed; loop header clears expired waiters.
                    }
                }
            }
        }
    }

    if opening_key.is_some() {
        let _ = conn
            .client
            .execute(
                "SELECT pv.prepare_opening($1,$2,NULL)",
                &[&request_id, &claim],
            )
            .await;
        let _ = conn
            .client
            .batch_execute(&format!("UNLISTEN {opening_channel}"))
            .await;
    }
    if profile_key.is_some() {
        let _ = conn
            .client
            .execute("SELECT pv.profile_key($1,$2,NULL)", &[&request_id, &claim])
            .await;
        let _ = conn
            .client
            .batch_execute(&format!("UNLISTEN {profile_channel}"))
            .await;
    }

    Ok((opening_val, profiles))
}
