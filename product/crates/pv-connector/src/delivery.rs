use std::fs::File;
use std::path::{Path, PathBuf};

use pv_core::types::Receipt;
use serde_json::{Value, json};

use crate::client::{ApiClient, read_agent_credentials};
use crate::error::{ConnError, Result};
use crate::private_record::{append_extension_path, ensure_private_dir, save_private};

#[derive(Clone)]
pub struct ReceiptSink {
    folder: PathBuf,
}

impl ReceiptSink {
    pub fn for_agent_file(file: &Path) -> Result<Self> {
        let creds = read_agent_credentials(file)?;
        let root = append_extension_path(file, ".receipts");
        let folder = root.join(&creds.agent_id);
        ensure_private_dir(&folder)?;
        File::open(&root)?.sync_all()?;
        let parent = root
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        File::open(parent)?.sync_all()?;
        Ok(Self { folder })
    }

    pub fn folder(&self) -> &Path {
        &self.folder
    }

    pub fn write(&self, record: &Value) -> Result<()> {
        write_receipt(&self.folder, record)
    }
}

/// Materialize one immutable receipt before reporting it saved to a caller.
pub fn write_receipt(folder: &Path, record: &Value) -> Result<()> {
    let clean: Receipt =
        serde_json::from_value(record.clone()).map_err(|_| ConnError::new("Invalid receipt"))?;
    let valid = match clean.outcome.as_str() {
        "agreed" => clean.option.is_some_and(|n| (1..=8).contains(&n)),
        "no_agreement" | "unavailable" => clean.option.is_none(),
        _ => false,
    };
    if !valid {
        return Err(ConnError::new("Invalid receipt"));
    }
    let name = format!("{}.json", clean.id);
    // Compare the full stored JSON, including its field set, on redelivery.
    let clean = serde_json::to_value(clean)?;
    let saved = save_private(folder, &name, &clean, false)?;
    if saved != clean {
        return Err(ConnError::new("Stored receipt differs from this delivery"));
    }
    Ok(())
}

pub async fn deliver(api: &ApiClient, sink: &ReceiptSink) -> Result<usize> {
    let inbox_val = api.get("/connector/deliveries").await?;
    let inbox = inbox_val
        .as_array()
        .ok_or_else(|| ConnError::new("Invalid deliveries response"))?;
    for receipt in inbox {
        sink.write(receipt)?;
        let id = receipt
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| ConnError::new("Invalid receipt"))?;
        api.put(&format!("/connector/deliveries/{id}"), &json!({}))
            .await?;
    }
    Ok(inbox.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Json, Router,
        http::StatusCode,
        routing::{get, put},
    };
    use std::fs;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use uuid::Uuid;

    #[tokio::test]
    async fn delivery_retries_only_after_durable_matching_write() {
        let id = Uuid::new_v4();
        let record = json!({"id":id,"friend":"Robin","proposal":Uuid::new_v4(),"option":2,"outcome":"agreed"});
        let dir = std::env::temp_dir().join(format!("pv-delivery-{id}"));
        let sink = ReceiptSink {
            folder: dir.clone(),
        };
        let mut damaged = record.clone();
        damaged["option"] = json!(1);
        sink.write(&damaged).unwrap();

        let attempts = Arc::new(AtomicUsize::new(0));
        let offer = record.clone();
        let seen = attempts.clone();
        let acknowledgments = attempts.clone();
        let router = Router::new()
            .route(
                "/api/v1/connector/deliveries",
                get(move || {
                    let mut offer = offer.clone();
                    offer["extra"] = json!("stay off disk");
                    let delivered = seen.load(Ordering::SeqCst) >= 2;
                    async move { Json(if delivered { json!([]) } else { json!([offer]) }) }
                }),
            )
            .route(
                &format!("/api/v1/connector/deliveries/{id}"),
                put(move || {
                    let attempt = acknowledgments.fetch_add(1, Ordering::SeqCst);
                    async move {
                        if attempt == 0 {
                            (
                                StatusCode::SERVICE_UNAVAILABLE,
                                r#"{"error":"ack_interrupted"}"#,
                            )
                        } else {
                            // The second ACK commits, but the confirmation body is lost.
                            (StatusCode::OK, "")
                        }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let api =
            ApiClient::new(&format!("http://{}", listener.local_addr().unwrap()), None).unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        assert!(deliver(&api, &sink).await.is_err());
        assert_eq!(attempts.load(Ordering::SeqCst), 0);
        let path = dir.join(format!("{id}.json"));
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap(),
            damaged
        );
        fs::remove_file(&path).unwrap();
        assert_eq!(deliver(&api, &sink).await.unwrap_err().status, Some(503));
        let restarted = ReceiptSink {
            folder: dir.clone(),
        };
        assert!(deliver(&api, &restarted).await.is_err());
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert_eq!(deliver(&api, &restarted).await.unwrap(), 0);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(path).unwrap()).unwrap(),
            record
        );
        server.abort();
        fs::remove_dir_all(dir).unwrap();
    }
}
