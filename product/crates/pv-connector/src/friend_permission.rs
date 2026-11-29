use std::collections::BTreeSet;
use std::path::Path;

use pv_core::permission_catalog::{FREE_BUSY_FIELD, field_label, known_category, resolve_category};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::client::ApiClient;
use crate::error::Result;
use crate::profile::permission_catalog;

const HINT: &str = "Open Agents, manage this connection, select the friend and allow it to edit your delegate profile.";
const CONTEXT_HELP: &str = "This setting applies to future decisions with this friend until you change it. Would you like a standing permission?";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PermissionArgs {
    pub person: String,
    pub allow: Vec<String>,
    #[serde(rename = "keepPrivate")]
    pub keep_private: Vec<String>,
    #[serde(rename = "appliesTo")]
    pub applies_to: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReviewDraft {
    pub status: String,
    pub message: String,
    pub path: String,
    pub revision: i64,
    pub fields: Vec<String>,
    pub friend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

fn clean(s: &str) -> String {
    s.trim().to_ascii_lowercase()
}

fn by_handle(person: &str, handle: &str) -> bool {
    clean(person) == format!("@{}", handle.to_ascii_lowercase())
}

fn blocked(status: &str, message: &str) -> Value {
    json!({ "status": status, "message": message })
}

fn stale() -> Value {
    blocked(
        "review_again",
        "The permission or its source changed during review. Ask me to show the current permission again.",
    )
}

fn scoped_grant() -> Value {
    blocked("setup_required", HINT)
}

fn unclear() -> Value {
    blocked(
        "needs_separate_field",
        "Your agent cannot safely separate those categories. Your current permissions still apply. Review them in Friends, or ask your agent to provide the information separately.",
    )
}

fn describe_fields(fields: &[String]) -> String {
    if fields.is_empty() {
        "no optional profile information".to_string()
    } else {
        fields
            .iter()
            .map(|f| field_label(f))
            .collect::<Vec<_>>()
            .join(", ")
    }
}

enum TargetOutcome {
    Target { id: String, handle: String },
    Blocked(Value),
}

async fn target_for(api: &ApiClient, person: &str) -> Result<TargetOutcome> {
    let del = api.get("/connector/delegation").await?;
    let target = &del["target"];
    let profile_editing = target
        .get("profileEditing")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let state = target.get("state").and_then(Value::as_str).unwrap_or("");
    if !profile_editing || state != "accepted" {
        return Ok(TargetOutcome::Blocked(scoped_grant()));
    }
    let tid = target
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let handle = target
        .get("peer")
        .and_then(|p| p.get("handle"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    if by_handle(person, &handle) {
        return Ok(TargetOutcome::Target { id: tid, handle });
    }
    if person.trim().starts_with('@') {
        return Ok(TargetOutcome::Blocked(scoped_grant()));
    }

    let resolved = match api
        .post("/friends/resolve", &json!({ "query": person }))
        .await
    {
        Ok(v) => v,
        Err(err) if err.status == Some(403) => {
            return Ok(TargetOutcome::Blocked(blocked(
                "confirm_friend",
                &format!(
                    "Use the exact handle to choose this friend. This connection can edit permissions for @{handle}."
                ),
            )));
        }
        Err(err) => return Err(err),
    };
    let matches = resolved
        .get("matches")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if matches.len() > 1 {
        let handles: Vec<String> = matches
            .iter()
            .filter_map(|m| m.get("handle").and_then(Value::as_str))
            .map(|h| format!("@{h}"))
            .collect();
        return Ok(TargetOutcome::Blocked(json!({
            "status": "choose_friend",
            "message": "Which friend did you mean? Use their @handle.",
            "handles": handles,
        })));
    }
    if matches.is_empty() {
        return Ok(TargetOutcome::Blocked(blocked(
            "friend_not_found",
            "I couldn’t find that friend. Check the name or use their exact @handle.",
        )));
    }
    if matches[0].get("id").and_then(Value::as_str) == Some(tid.as_str()) {
        Ok(TargetOutcome::Target { id: tid, handle })
    } else {
        Ok(TargetOutcome::Blocked(scoped_grant()))
    }
}

pub enum PrepareOutcome {
    Review(ReviewDraft),
    Blocked(Value),
}

pub async fn prepare_permission(
    api: &ApiClient,
    file: &Path,
    args: &PermissionArgs,
) -> Result<PrepareOutcome> {
    if args.applies_to != "future_decisions" {
        return Ok(PrepareOutcome::Blocked(blocked(
            "clarify_scope",
            CONTEXT_HELP,
        )));
    }
    if args.allow.is_empty() && args.keep_private.is_empty() {
        return Ok(PrepareOutcome::Blocked(blocked(
            "clarify_categories",
            "Which information should your delegate be able to use with this friend?",
        )));
    }
    let (id, handle) = match target_for(api, &args.person).await? {
        TargetOutcome::Target { id, handle } => (id, handle),
        TargetOutcome::Blocked(v) => return Ok(PrepareOutcome::Blocked(v)),
    };

    let path = format!("/friends/{id}/profile-fields");
    let current = api.get(&path).await?;
    let current_fields: Vec<String> = current
        .get("fields")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let current_rev = current.get("revision").and_then(Value::as_i64).unwrap_or(1);

    let source = if !args.allow.is_empty() {
        permission_catalog(file, &id).await.ok().flatten()
    } else {
        None
    };
    let catalog: Option<&[String]> = source.as_ref().map(|s| s.keys.as_slice());
    if !args.allow.is_empty() && catalog.is_none() {
        return Ok(PrepareOutcome::Blocked(blocked(
            "source_unavailable",
            "Your agent could not read its profile categories. Reconnect your local profile source, then ask again. Your current permissions still apply.",
        )));
    }

    let mut selected: BTreeSet<String> = current_fields.iter().cloned().collect();
    let mut added: BTreeSet<String> = BTreeSet::new();
    let mut removed: BTreeSet<String> = BTreeSet::new();

    for phrase in &args.allow {
        let matched = resolve_category(phrase, catalog.unwrap_or(&[]), false);
        if matched.len() != 1 || matched[0] == "room_opening" {
            return Ok(PrepareOutcome::Blocked(unclear()));
        }
        added.insert(matched[0].clone());
    }

    let mut known_set: BTreeSet<String> = current_fields.iter().cloned().collect();
    if let Some(cat) = catalog {
        for k in cat {
            known_set.insert(k.clone());
        }
    }
    let known: Vec<String> = known_set.into_iter().collect();

    let clear_all = args.keep_private.iter().any(|p| {
        matches!(
            clean(p).as_str(),
            "everything"
                | "all optional information"
                | "all profile information"
                | "all profile fields"
        )
    });
    if clear_all && !args.allow.is_empty() {
        return Ok(PrepareOutcome::Blocked(unclear()));
    }

    let mut unmapped_exclusion = false;
    for phrase in &args.keep_private {
        if clear_all {
            for k in &current_fields {
                removed.insert(k.clone());
            }
            break;
        }
        let matched = resolve_category(phrase, &known, true);
        if matched.is_empty() {
            if !known_category(phrase) && (!args.allow.is_empty() || !current_fields.is_empty()) {
                return Ok(PrepareOutcome::Blocked(unclear()));
            }
            unmapped_exclusion = true;
        }
        for k in matched {
            removed.insert(k);
        }
    }

    if added.iter().any(|k| removed.contains(k)) {
        return Ok(PrepareOutcome::Blocked(unclear()));
    }
    if added.contains(FREE_BUSY_FIELD) {
        for k in resolve_category("availability", &current_fields, true) {
            if k != FREE_BUSY_FIELD {
                removed.insert(k);
            }
        }
    }

    for k in &removed {
        selected.remove(k);
    }
    for k in &added {
        selected.insert(k.clone());
    }

    let independent: &[String] = source
        .as_ref()
        .map(|s| s.independent.as_slice())
        .unwrap_or(&[]);
    if !args.keep_private.is_empty()
        && !args.allow.is_empty()
        && selected.iter().any(|k| {
            k != FREE_BUSY_FIELD && !known_category(&field_label(k)) && !independent.contains(k)
        })
    {
        return Ok(PrepareOutcome::Blocked(unclear()));
    }
    if unmapped_exclusion
        && selected.iter().any(|k| k != FREE_BUSY_FIELD)
        && (!args.allow.is_empty() || selected.iter().any(|k| !known_category(&field_label(k))))
    {
        return Ok(PrepareOutcome::Blocked(unclear()));
    }
    if selected.len() > 12 {
        return Ok(PrepareOutcome::Blocked(blocked(
            "too_many_categories",
            "This permission can include up to 12 fields. Remove one before adding another.",
        )));
    }

    let fields: Vec<String> = selected.iter().cloned().collect();
    let mut cur_sorted = current_fields.clone();
    cur_sorted.sort();
    let friend = format!("@{handle}");
    if fields == cur_sorted {
        return Ok(PrepareOutcome::Blocked(blocked(
            "unchanged",
            &format!(
                "Your delegate permission for {friend} already allows {}.",
                describe_fields(&fields)
            ),
        )));
    }

    let previously_allowed: Vec<String> = removed
        .iter()
        .filter(|k| current_fields.contains(*k))
        .cloned()
        .collect();
    let omitted: Vec<String> = removed
        .iter()
        .filter(|k| !selected.contains(*k) && !previously_allowed.contains(*k))
        .cloned()
        .collect();

    let mut message = format!(
        "For future decisions with {friend}, your delegate may use {}.",
        describe_fields(&fields)
    );
    if !previously_allowed.is_empty() {
        message.push_str(&format!(
            " This removes {}.",
            describe_fields(&previously_allowed)
        ));
    }
    if !omitted.is_empty() {
        message.push_str(&format!(
            " The copy will omit {}.",
            describe_fields(&omitted)
        ));
    }
    message.push_str(" This permission lasts until you change it.");

    Ok(PrepareOutcome::Review(ReviewDraft {
        status: "review".to_string(),
        message,
        path,
        revision: current_rev,
        fields,
        friend,
        source: source.map(|s| s.signature),
    }))
}

pub async fn apply_reviewed_permission(
    api: &ApiClient,
    file: &Path,
    args: &PermissionArgs,
    review: &ReviewDraft,
) -> Result<Value> {
    match prepare_permission(api, file, args).await? {
        PrepareOutcome::Review(current) if current == *review => {}
        _ => return Ok(stale()),
    }
    match api
        .put(
            &review.path,
            &json!({ "revision": review.revision, "fields": review.fields }),
        )
        .await
    {
        Ok(_) => Ok(json!({
            "status": "saved",
            "message": format!(
                "Saved. For future decisions with {}, your delegate may use {}.",
                review.friend,
                describe_fields(&review.fields)
            ),
        })),
        Err(err) if err.status == Some(409) => Ok(stale()),
        Err(err) if matches!(err.status, Some(403 | 404)) => Ok(scoped_grant()),
        Err(err) => Err(err),
    }
}

pub fn console_review(review: &ReviewDraft) -> Value {
    json!({
        "status": "review_in_friends",
        "message": format!(
            "{} To save it, open Friends in PocketVegas and select {}.",
            review.message, review.friend
        ),
    })
}
