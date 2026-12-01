//! Private, native-chat mapping between a friend's explicitly offered labels
//! and the numbered options understood by a generic decision room.
use std::fs;
use std::path::{Path, PathBuf};

use pv_core::crypto::{
    ShortlistBinding, digest_hex, open_shortlist, seal_shortlist, validate_shortlist,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::client::{ApiClient, PairedAudience};
use crate::conversation::{ChatBinding, pairing_audience};
use crate::delivery::write_receipt;
use crate::error::{ConnError, Result};
use crate::meetings::{active_key, friend_choice};
use crate::private_record::{append_extension_path, get_private, remove_private, save_private};

#[derive(Clone, Serialize, Deserialize)]
struct Peer {
    id: Uuid,
    name: String,
    handle: String,
}

impl Peer {
    fn matches(&self, person: Option<&str>) -> bool {
        person.is_none_or(|p| {
            let query = p.trim().to_lowercase();
            if let Some(handle) = query.strip_prefix('@') {
                self.handle.to_lowercase() == handle
            } else {
                self.name.to_lowercase() == query
                    || self
                        .name
                        .split_whitespace()
                        .next()
                        .is_some_and(|first| first.to_lowercase() == query)
            }
        })
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Choice {
    proposal: Uuid,
    peer: Peer,
    labels: Vec<String>,
    incoming: bool,
}

// Save the randomized ciphertext and request key before the first network
// write. Every retry, including after a crash, must send identical bytes.
#[derive(Serialize, Deserialize)]
struct Draft {
    choice: Choice,
    input: Value,
}

#[derive(Clone, Serialize, Deserialize)]
struct Room {
    id: Uuid,
    choice: Choice,
}

#[derive(Serialize, Deserialize)]
struct Subscription {
    peer: Peer,
    chat: String,
}

struct Candidate {
    room: Room,
    summary: Value,
}

enum Selection {
    One(Candidate),
    Response(Value),
}

fn json_files<T: DeserializeOwned>(dir: &Path) -> Result<Vec<T>> {
    let entries = match fs::read_dir(dir) {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut paths = Vec::new();
    for entry in entries {
        let path = entry?.path();
        if path.extension().is_some_and(|e| e == "json") {
            paths.push(path);
        }
    }
    paths.sort();
    let mut records = Vec::with_capacity(paths.len());
    for path in paths {
        if let Some(record) = get_private(&path)? {
            records.push(record);
        }
    }
    Ok(records)
}

fn bad_record() -> ConnError {
    ConnError::new("The shared choice could not be verified.")
}

fn option_numbers(labels: &[String], accepted: &[String]) -> Result<Vec<usize>> {
    let mut numbers = Vec::with_capacity(accepted.len());
    for label in accepted {
        let query = label.trim().to_lowercase();
        let number = labels
            .iter()
            .position(|s| s.to_lowercase() == query)
            .ok_or_else(|| ConnError::with_status(400, "Use only labels from this shortlist."))?
            + 1;
        if numbers.contains(&number) {
            return Err(ConnError::with_status(
                400,
                "Each accepted label must appear once.",
            ));
        }
        numbers.push(number);
    }
    numbers.sort_unstable();
    Ok(numbers)
}

// These small, immutable chat-local numbers disambiguate even two identical
// offers from different sender chats. Publishing a number never reassigns it.
fn local_number(folder: &Path, room_id: Uuid) -> Result<usize> {
    for number in 1..=usize::MAX {
        let name = format!("{number}.json");
        let owner = match get_private::<Uuid>(&folder.join(&name))? {
            Some(owner) => owner,
            None => save_private(folder, &name, &room_id, false)?,
        };
        if owner == room_id {
            return Ok(number);
        }
    }
    Err(ConnError::new("Too many shared choices in this chat."))
}

pub struct SharedChoice {
    api: ApiClient,
    file: PathBuf,
    chat: ChatBinding,
    audience: PairedAudience,
    pairing_dir: PathBuf,
    chat_dir: PathBuf,
    chat_label: String,
}

impl SharedChoice {
    pub fn new(api: ApiClient, file: PathBuf, chat: ChatBinding) -> Result<Self> {
        let audience = pairing_audience(&api, &file)?;
        if audience.origin != api.origin() {
            return Err(ConnError::not_found());
        }
        let pairing = digest_hex(&serde_json::to_string(&audience)?);
        let pairing_dir = append_extension_path(&file, ".choices").join(pairing);
        let chat_label = digest_hex(chat.namespace());
        let chat_dir = pairing_dir.join("chats").join(&chat_label);
        Ok(Self {
            api,
            file,
            chat,
            audience,
            pairing_dir,
            chat_dir,
            chat_label,
        })
    }

    fn check_pairing(&self) -> Result<()> {
        if pairing_audience(&self.api, &self.file)? != self.audience {
            return Err(ConnError::not_found());
        }
        Ok(())
    }

    async fn resolve(&self, person: &str) -> Result<std::result::Result<Peer, Value>> {
        let value = self
            .api
            .post("/friends/resolve", &json!({"query": person.trim()}))
            .await?;
        let matches = value["matches"].as_array().ok_or_else(bad_record)?;
        if matches.len() != 1 {
            return Ok(Err(friend_choice(matches)));
        }
        Ok(Ok(serde_json::from_value(matches[0].clone())?))
    }

    fn save_room(&self, id: Uuid, choice: &Choice) -> Result<Room> {
        let record = Room {
            id,
            choice: choice.clone(),
        };
        let saved = save_private(
            &self.chat_dir.join("rooms"),
            &format!("{id}.json"),
            &record,
            false,
        )?;
        if saved.id != id
            || saved.choice.proposal != choice.proposal
            || saved.choice.peer.id != choice.peer.id
            || saved.choice.labels != choice.labels
            || saved.choice.incoming != choice.incoming
        {
            return Err(bad_record());
        }
        Ok(saved)
    }

    async fn submit(&self, draft: &Draft) -> Result<Room> {
        let filename = format!("{}.json", draft.choice.proposal);
        let submitted = self.chat_dir.join("submitted");
        let id = match get_private::<Uuid>(&submitted.join(&filename))? {
            Some(id) => id,
            None => {
                let result = match self.chat.start("request", &draft.input).await {
                    Ok(id) => id,
                    Err(e) if matches!(e.status, Some(403 | 404 | 409 | 429)) => {
                        // The API returned a definite denial. A later status
                        // read must not decide to send this on the owner's behalf.
                        save_private(&self.chat_dir.join("denied"), &filename, &true, false)?;
                        return Err(e);
                    }
                    Err(e) => return Err(e), // Unknown outcome: keep the exact draft for replay.
                };
                let id = Uuid::parse_str(&result).map_err(|_| bad_record())?;
                self.save_room(id, &draft.choice)?;
                let saved = save_private(&submitted, &filename, &id, false)?;
                if saved != id {
                    return Err(bad_record());
                }
                id
            }
        };
        self.save_room(id, &draft.choice)
    }

    pub async fn start(
        &self,
        person: &str,
        choices: &[String],
        accepted: &[String],
    ) -> Result<Value> {
        self.check_pairing()?;
        let labels: Vec<_> = choices.iter().map(|s| s.trim().to_owned()).collect();
        validate_shortlist(&labels).map_err(|_| {
            ConnError::with_status(
                400,
                "Offer 2–8 distinct labels of 1–80 bytes each, without control characters.",
            )
        })?;
        let numbers = option_numbers(&labels, accepted)?;
        let peer = match self.resolve(person).await? {
            Ok(p) => p,
            Err(v) => return Ok(v),
        };
        let mut stem = digest_hex(&serde_json::to_string(&(peer.id, &labels))?);
        let drafts = self.chat_dir.join("drafts");
        let mut current_route = None;
        let (filename, existing) = loop {
            let filename = format!("{stem}.json");
            let existing: Option<Draft> = get_private(&drafts.join(&filename))?;
            let Some(draft) = &existing else {
                break (filename, None);
            };
            let proposal = format!("{}.json", draft.choice.proposal);
            if get_private::<Uuid>(&self.chat_dir.join("submitted").join(&proposal))?.is_some()
                || get_private::<bool>(&self.chat_dir.join("denied").join(&proposal))? != Some(true)
            {
                break (filename, existing);
            }
            let route = match &current_route {
                Some(route) => route,
                None => current_route.insert(
                    self.api
                        .get(&format!("/meetings/route/{}", peer.id))
                        .await?,
                ),
            };
            if draft.input["shortlist"]["routeVersion"] == route["routeVersion"] {
                // Retry the immutable key after a transient rejection.
                break (filename, existing);
            }
            // Only an explicit new proposal with changed route authority may
            // replace a rejected draft. Prior approvals/cancellations stay final.
            stem = digest_hex(&format!("{stem}/new-route"));
        };
        let draft = match existing {
            Some(draft) => draft,
            None => {
                let route = match current_route {
                    Some(route) => route,
                    None => {
                        self.api
                            .get(&format!("/meetings/route/{}", peer.id))
                            .await?
                    }
                };
                let agent = route["recipientAgent"].as_str().ok_or_else(bad_record)?;
                let version = route["routeVersion"].as_str().ok_or_else(bad_record)?;
                let public_key = route["publicKey"].as_str().ok_or_else(bad_record)?;
                let friend = peer.id.to_string();
                if route["friend"] != friend {
                    return Err(bad_record());
                }
                let proposal = Uuid::new_v4();
                let proposal_text = proposal.to_string();
                let binding = ShortlistBinding {
                    proposal: &proposal_text,
                    friend: &friend,
                    recipient_agent: agent,
                    route_version: version,
                    count: labels.len(),
                };
                let envelope = seal_shortlist(&labels, public_key, &binding)?;
                let input = json!({
                    "key":Uuid::new_v4(), "friend":peer.id, "proposal":proposal,
                    "optionCount":labels.len(), "accepted":numbers,
                    "shortlist":{"recipientAgent": agent,"routeVersion": version,"envelope": envelope},
                });
                let choice = Choice {
                    proposal,
                    peer,
                    labels,
                    incoming: false,
                };
                save_private(&drafts, &filename, &Draft { choice, input }, false)?
            }
        };
        if draft.input["accepted"] != json!(numbers) {
            return Err(ConnError::with_status(
                400,
                "This shortlist already has an answer from you in this chat.",
            ));
        }
        // Once the owner explicitly retries, an ambiguous transport failure
        // must remain recoverable even if an earlier attempt was denied.
        remove_private(
            &self
                .chat_dir
                .join("denied")
                .join(format!("{}.json", draft.choice.proposal)),
        )?;
        let room = self.submit(&draft).await?;
        self.room_state(&room).await
    }

    pub async fn receive(&self, person: &str) -> Result<Value> {
        self.check_pairing()?;
        let peer = match self.resolve(person).await? {
            Ok(p) => p,
            Err(v) => return Ok(v),
        };
        let filename = format!("{}.json", peer.id);
        let subscriptions = self.pairing_dir.join("receiving");
        let assigned: Option<Subscription> = get_private(&subscriptions.join(&filename))?;
        if assigned.is_some_and(|s| s.chat != self.chat_label) {
            return Ok(json!({"status":"none"}));
        }
        let key = active_key(&append_extension_path(&self.file, ".meetings"))?;
        self.api
            .put("/meetings/key", &json!({"publicKey":key.public_key}))
            .await?;
        let subscription = save_private(
            &subscriptions,
            &filename,
            &Subscription {
                peer: peer.clone(),
                chat: self.chat_label.clone(),
            },
            false,
        )?;
        if subscription.chat != self.chat_label || subscription.peer.id != peer.id {
            return Ok(json!({"status":"none"}));
        }
        save_private(
            &self.chat_dir.join("subscriptions"),
            &filename,
            &subscription,
            false,
        )?;
        let state = match self
            .select(Some(&format!("@{}", peer.handle)), None, true, true)
            .await?
        {
            Selection::One(c) => self.display(&c.room, &c.summary).await?,
            Selection::Response(v) => v,
        };
        if state["status"] == "none" {
            return Ok(json!({"status":"receiving","friend":peer.name}));
        }
        Ok(state)
    }

    async fn fetch_incoming(&self, person: Option<&str>) -> Result<bool> {
        let mut peers = Vec::new();
        for sub in json_files::<Subscription>(&self.chat_dir.join("subscriptions"))? {
            if !sub.peer.matches(person) || sub.chat != self.chat_label {
                continue;
            }
            let owner: Option<Subscription> = get_private(
                &self
                    .pairing_dir
                    .join("receiving")
                    .join(format!("{}.json", sub.peer.id)),
            )?;
            if owner.is_some_and(|s| s.chat == self.chat_label && s.peer.id == sub.peer.id) {
                peers.push(sub.peer);
            }
        }
        if peers.is_empty() {
            return Ok(false);
        }
        let mut unreadable = false;
        let inbox = self.api.get("/connector/conversations/inbox").await?;
        let key = active_key(&append_extension_path(&self.file, ".meetings"))?;
        for row in inbox.as_array().ok_or_else(bad_record)? {
            if row["shortlist"] != true || row["kind"] != "request" {
                continue;
            }
            let Some(peer) = peers.iter().find(|p| row["friend"] == p.id.to_string()) else {
                continue;
            };
            let id: Uuid = serde_json::from_value(row["id"].clone())?;
            if get_private::<Room>(&self.chat_dir.join("rooms").join(format!("{id}.json")))?
                .is_some()
            {
                continue;
            }
            let bad_offers = self.chat_dir.join("unreadable");
            let filename = format!("{id}.json");
            if get_private::<bool>(&bad_offers.join(&filename))? == Some(true) {
                unreadable = true;
                continue;
            }
            let offer = match self
                .chat
                .bind_incoming_offer(&id.to_string(), "request", true)
                .await
            {
                Ok(v) => v,
                Err(e) if matches!(e.status, Some(403 | 404 | 409)) => continue,
                Err(e) => return Err(e),
            };
            if offer.is_null() {
                continue;
            } // Withdrawal won the race with inbox.
            match self.open_offer(&offer, peer, &key.private_key) {
                Ok(choice) => {
                    self.save_room(id, &choice)?;
                }
                Err(_) => {
                    // The envelope is immutable. One unreadable proposal must
                    // never prevent other rooms from being answered or closed.
                    save_private(&bad_offers, &filename, &true, false)?;
                    unreadable = true;
                }
            }
        }
        Ok(unreadable)
    }

    fn open_offer(&self, offer: &Value, peer: &Peer, key: &str) -> Result<Choice> {
        let friend = peer.id.to_string();
        let proposal = offer["proposal"].as_str().ok_or_else(bad_record)?;
        if offer["friend"] != friend || offer["recipientAgent"] != self.audience.agent_id {
            return Err(bad_record());
        }
        let binding = ShortlistBinding {
            proposal,
            friend: &friend,
            recipient_agent: &self.audience.agent_id,
            route_version: offer["routeVersion"].as_str().ok_or_else(bad_record)?,
            count: usize::try_from(offer["optionCount"].as_u64().ok_or_else(bad_record)?)
                .map_err(|_| bad_record())?,
        };
        let labels = open_shortlist(
            offer["envelope"].as_str().ok_or_else(bad_record)?,
            key,
            &binding,
        )?;
        Ok(Choice {
            proposal: Uuid::parse_str(proposal).map_err(|_| bad_record())?,
            peer: peer.clone(),
            labels,
            incoming: true,
        })
    }

    async fn summary(&self, room: &Room) -> Result<Option<Value>> {
        let id = room.id.to_string();
        if !self.chat.may_have_room_authority(&id)? {
            return Ok(None);
        }
        let rows = match self.chat.run(&id, "/requests", "GET", None).await {
            Ok(v) => v,
            Err(e) if matches!(e.status, Some(403 | 404)) => return Ok(None),
            Err(e) => return Err(e),
        };
        let Some(row) = rows
            .as_array()
            .ok_or_else(bad_record)?
            .iter()
            .find(|r| r["id"] == id)
        else {
            return Ok(None);
        };
        let direction = if room.choice.incoming {
            "received"
        } else {
            "sent"
        };
        if row["proposal"] != room.choice.proposal.to_string()
            || row["direction"] != direction
            || row["optionCount"].as_u64() != Some(room.choice.labels.len() as u64)
        {
            return Err(bad_record());
        }
        Ok(Some(row.clone()))
    }

    async fn display(&self, room: &Room, summary: &Value) -> Result<Value> {
        let friend = &room.choice.peer.name;
        let status = summary["status"].as_str().ok_or_else(bad_record)?;
        if status == "approved" {
            let id = room.id.to_string();
            let receipts = self.chat.run(&id, "/receipts", "GET", None).await?;
            let rows = receipts.as_array().ok_or_else(bad_record)?;
            if let Some(receipt) = rows.first() {
                if rows.len() != 1
                    || receipt["id"] != id
                    || receipt["proposal"] != room.choice.proposal.to_string()
                {
                    return Err(bad_record());
                }
                let outcome = receipt["outcome"].as_str().ok_or_else(bad_record)?;
                let mut result = json!({"status":outcome,"friend":friend});
                match outcome {
                    "agreed" => {
                        let index = receipt["option"]
                            .as_u64()
                            .and_then(|i| i.checked_sub(1))
                            .and_then(|i| usize::try_from(i).ok())
                            .ok_or_else(bad_record)?;
                        result["choice"] =
                            json!(room.choice.labels.get(index).ok_or_else(bad_record)?);
                    }
                    "no_agreement" | "unavailable" if receipt["option"].is_null() => (),
                    _ => return Err(bad_record()),
                }
                write_receipt(&self.chat_dir.join("receipts"), receipt)?;
                return Ok(result);
            }
        }
        let mut result = json!({"status":status,"friend":friend});
        if status == "pending" {
            result["choices"] = json!(room.choice.labels);
        }
        Ok(result)
    }

    async fn room_state(&self, room: &Room) -> Result<Value> {
        match self.summary(room).await? {
            Some(s) => self.display(room, &s).await,
            None => Ok(json!({"status":"none"})),
        }
    }

    async fn select(
        &self,
        person: Option<&str>,
        which: Option<&str>,
        incoming_only: bool,
        fetch: bool,
    ) -> Result<Selection> {
        self.check_pairing()?;
        let unreadable = fetch && self.fetch_incoming(person).await?;
        let aliases = self.chat_dir.join("selectors");
        let selector = which.and_then(|s| {
            s.trim()
                .to_ascii_lowercase()
                .strip_prefix("shortlist #")?
                .parse::<usize>()
                .ok()
        });
        let selected: Option<Uuid> = match selector {
            Some(number) => get_private(&aliases.join(format!("{number}.json")))?,
            None => None,
        };
        let label = which.map(|q| q.trim().to_lowercase());
        let matches = |choice: &Choice, id: Option<Uuid>| {
            if !choice.peer.matches(person) || (incoming_only && !choice.incoming) {
                return false;
            }
            match selected {
                Some(room) => id == Some(room),
                None => label
                    .as_ref()
                    .is_none_or(|q| choice.labels.iter().any(|s| &s.to_lowercase() == q)),
            }
        };
        if !incoming_only && selected.is_none() {
            // A crash can occur after the server commits but before the room
            // reference is published. Replay only drafts from this exact chat.
            for draft in json_files::<Draft>(&self.chat_dir.join("drafts"))? {
                if matches(&draft.choice, None)
                    && get_private::<bool>(
                        &self
                            .chat_dir
                            .join("denied")
                            .join(format!("{}.json", draft.choice.proposal)),
                    )? != Some(true)
                    && get_private::<Uuid>(
                        &self
                            .chat_dir
                            .join("submitted")
                            .join(format!("{}.json", draft.choice.proposal)),
                    )?
                    .is_none()
                {
                    match self.submit(&draft).await {
                        Ok(_) => (),
                        Err(e) if matches!(e.status, Some(403 | 404 | 409 | 429)) => (),
                        Err(e) => return Err(e),
                    }
                }
            }
        }
        let mut candidates = Vec::new();
        for room in json_files::<Room>(&self.chat_dir.join("rooms"))? {
            if matches(&room.choice, Some(room.id))
                && let Some(summary) = self.summary(&room).await?
            {
                candidates.push(Candidate { room, summary });
            }
        }
        match candidates.len() {
            0 if unreadable && which.is_none() => Ok(Selection::Response(
                json!({"status":"unreadable","next":"Ask the sender to offer a fresh shortlist."}),
            )),
            0 => Ok(Selection::Response(json!({"status":"none"}))),
            1 => Ok(Selection::One(candidates.pop().expect("one candidate"))),
            _ => {
                let mut shortlists = Vec::new();
                for c in candidates {
                    let number = local_number(&aliases, c.room.id)?;
                    shortlists.push(json!({"friend":c.room.choice.peer.name,"choices":c.room.choice.labels,"which":format!("Shortlist #{number}")}));
                }
                Ok(Selection::Response(
                    json!({"status":"choose_request","shortlists":shortlists}),
                ))
            }
        }
    }

    pub async fn status(&self, person: Option<&str>, which: Option<&str>) -> Result<Value> {
        match self.select(person, which, false, true).await? {
            Selection::One(c) => self.display(&c.room, &c.summary).await,
            Selection::Response(v) => Ok(v),
        }
    }

    pub async fn answer(
        &self,
        person: Option<&str>,
        which: Option<&str>,
        accepted: &[String],
    ) -> Result<Value> {
        let c = match self.select(person, which, true, true).await? {
            Selection::One(c) => c,
            Selection::Response(v) => return Ok(v),
        };
        if c.summary["status"] != "pending" {
            return self.display(&c.room, &c.summary).await;
        }
        let numbers = option_numbers(&c.room.choice.labels, accepted)?;
        self.change(&c, json!({"decision":"approve","accepted":numbers}))
            .await
    }

    pub async fn cancel(&self, person: Option<&str>, which: Option<&str>) -> Result<Value> {
        let c = match self.select(person, which, false, false).await? {
            Selection::One(c) => c,
            Selection::Response(v) => return Ok(v),
        };
        let decision = match c.summary["status"].as_str() {
            Some("pending") if c.room.choice.incoming => "decline",
            Some("pending" | "approved") => "withdraw",
            _ => return self.display(&c.room, &c.summary).await,
        };
        self.change(&c, json!({"decision":decision})).await
    }

    async fn change(&self, c: &Candidate, mut body: Value) -> Result<Value> {
        body["revision"] = c.summary["revision"].clone();
        let id = c.room.id.to_string();
        let path = format!("/requests/{id}/approval");
        match self.chat.run(&id, &path, "PUT", Some(&body)).await {
            Ok(_) => self.room_state(&c.room).await,
            Err(e) if e.status == Some(409) => {
                let state = self.room_state(&c.room).await?;
                if state["status"] == c.summary["status"] {
                    return Err(e);
                }
                Ok(state)
            }
            Err(e) => Err(e),
        }
    }
}
