use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use pv_core::crypto::{digest_hex, seal_profile};
use pv_core::permission_catalog::{
    FREE_BUSY_FIELD, free_busy_value_json, requested_source_keys, source_keys,
};
use pv_core::profile::project_profile;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::client::ApiClient;
use crate::error::{ConnError, Result};
use crate::private_record::{append_extension_path, get_private, save_private};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DelegateSettings {
    File { path: String },
    Provider { command: String, args: Vec<String> },
}

#[derive(Debug, Clone)]
pub struct SourceCatalog {
    pub keys: Vec<String>,
    pub independent: Vec<String>,
    pub signature: String,
}

pub fn configure_delegate(file: &Path, path: &Path, args: Option<Vec<String>>) -> Result<Value> {
    if !path.is_absolute() {
        return Err(ConnError::new(
            "Provide an absolute owner-side source path.",
        ));
    }
    let settings = match args {
        Some(a) => DelegateSettings::Provider {
            command: path.to_string_lossy().into_owned(),
            args: a,
        },
        None => {
            let source: Option<Value> = get_private(path)?;
            if !source.as_ref().is_some_and(Value::is_object) {
                return Err(ConnError::new(
                    "Use an owner-only profile file containing named fields.",
                ));
            }
            DelegateSettings::File {
                path: path.to_string_lossy().into_owned(),
            }
        }
    };
    let parent = file
        .parent()
        .ok_or_else(|| ConnError::new("Invalid connection file path"))?;
    let base = file
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| ConnError::new("Invalid connection file path"))?;
    save_private(parent, &format!("{base}.delegate.json"), &settings, true)?;
    Ok(json!({ "configured": true }))
}

pub async fn run_provider(command: &str, args: &[String], input: &Value) -> Result<Value> {
    let mut child = Command::new(command)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| ConnError::new("The local profile source is unavailable."))?;

    if let Some(mut stdin) = child.stdin.take() {
        let payload = format!("{}\n", serde_json::to_string(input)?);
        let _ = stdin.write_all(payload.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }

    let output = tokio::time::timeout(Duration::from_millis(2500), child.wait_with_output())
        .await
        .map_err(|_| ConnError::new("The local profile source is unavailable."))?
        .map_err(|_| ConnError::new("The local profile source is unavailable."))?;

    if !output.status.success() || output.stdout.len() > 32768 {
        return Err(ConnError::new("The local profile source is unavailable."));
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|_| ConnError::new("The local profile source returned invalid fields."))
}

pub async fn permission_catalog(file: &Path, friend: &str) -> Result<Option<SourceCatalog>> {
    let delegate_path = append_extension_path(file, ".delegate.json");
    let Some(settings) = get_private::<DelegateSettings>(&delegate_path)? else {
        return Ok(None);
    };

    let make_catalog = |keys: Vec<String>, declarations: Option<&Value>| -> Result<SourceCatalog> {
        let independent: Vec<String> = match declarations.and_then(Value::as_array) {
            Some(arr) => keys
                .iter()
                .filter(|k| arr.iter().any(|d| d.as_str() == Some(k.as_str())))
                .cloned()
                .collect(),
            None => vec![],
        };
        let sig_json = serde_json::to_string(&json!([&settings, &keys, &independent]))?;
        Ok(SourceCatalog {
            keys,
            independent,
            signature: digest_hex(&sig_json),
        })
    };

    match &settings {
        DelegateSettings::File { path } => {
            let Some(Value::Object(source)) = get_private::<Value>(Path::new(path))? else {
                return Ok(None);
            };
            let eligible: Vec<String> = source
                .iter()
                .filter_map(|(k, v)| {
                    v.as_str()
                        .filter(|s| !s.trim().is_empty() && s.len() <= 512)
                        .map(|_| k.clone())
                })
                .collect();
            let mut keys = source_keys(&eligible);
            if free_busy_value_json(&source).is_some() {
                keys.push(FREE_BUSY_FIELD.to_string());
            }
            Ok(Some(make_catalog(
                keys,
                source.get("pv_independent_fields"),
            )?))
        }
        DelegateSettings::Provider { command, args } => {
            let description = run_provider(
                command,
                args,
                &json!({ "operation": "describe_fields", "fields": [], "friend": friend }),
            )
            .await?;
            let Some(fields_arr) = description.get("fields").and_then(Value::as_array) else {
                return Ok(None);
            };
            if fields_arr.len() > 256 || !fields_arr.iter().all(Value::is_string) {
                return Ok(None);
            }
            let raw_keys: Vec<String> = fields_arr
                .iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect();
            let mut keys = source_keys(&raw_keys);
            let avail_count = keys
                .iter()
                .filter(|k| {
                    matches!(
                        k.as_str(),
                        "availability" | "free_busy" | "availability_status"
                    )
                })
                .count();
            if avail_count == 1 {
                let req_keys = requested_source_keys(&[FREE_BUSY_FIELD.to_string()]);
                let data = run_provider(
                    command,
                    args,
                    &json!({ "fields": req_keys, "friend": friend }),
                )
                .await?;
                if let Some(obj) = data.as_object()
                    && free_busy_value_json(obj).is_some()
                {
                    keys.push(FREE_BUSY_FIELD.to_string());
                }
            }
            Ok(Some(make_catalog(keys, description.get("independent"))?))
        }
    }
}

pub async fn deliver_profiles(api: &ApiClient, file: &Path) -> Result<usize> {
    let delegate_path = append_extension_path(file, ".delegate.json");
    let Some(settings) = get_private::<DelegateSettings>(&delegate_path)? else {
        return Ok(0);
    };
    let jobs_val = api.get("/connector/profile-handoff").await?;
    let jobs = jobs_val
        .as_array()
        .ok_or_else(|| ConnError::new("Invalid profile handoff response"))?;
    for job in jobs {
        let Some(id) = job.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(side) = job.get("side").and_then(Value::as_str) else {
            continue;
        };
        let Some(public_key) = job.get("publicKey").and_then(Value::as_str) else {
            continue;
        };
        let friend = job.get("friend").and_then(Value::as_str).unwrap_or("");
        let fields: Vec<String> = job
            .get("fields")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();

        let source_obj: Option<Map<String, Value>> = match &settings {
            DelegateSettings::File { path } => get_private::<Value>(Path::new(path))
                .ok()
                .flatten()
                .and_then(|v| v.as_object().cloned()),
            DelegateSettings::Provider { command, args } => {
                let req_keys = requested_source_keys(&fields);
                run_provider(
                    command,
                    args,
                    &json!({ "fields": req_keys, "friend": friend }),
                )
                .await
                .ok()
                .and_then(|v| v.as_object().cloned())
            }
        };

        let empty = Map::new();
        let projected = project_profile(source_obj.as_ref().unwrap_or(&empty), &fields);
        let envelope = seal_profile(&projected, public_key, id, side)?;
        match api
            .post(
                "/connector/profile-handoff",
                &json!({
                    "id": id,
                    "side": side,
                    "publicKey": public_key,
                    "envelope": envelope,
                }),
            )
            .await
        {
            Ok(_) => {}
            Err(err) if err.status == Some(409) => {}
            Err(err) => return Err(err),
        }
    }
    Ok(jobs.len())
}
