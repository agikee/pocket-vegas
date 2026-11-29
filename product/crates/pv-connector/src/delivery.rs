use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use uuid::Uuid;

use crate::client::{ApiClient, read_agent_credentials};
use crate::error::{ConnError, Result};
use crate::private_record::{append_extension_path, ensure_private_dir};

#[derive(Clone)]
pub struct ReceiptSink {
    folder: PathBuf,
}

impl ReceiptSink {
    pub fn for_agent_file(file: &Path) -> Result<Self> {
        let creds = read_agent_credentials(file)?;
        let folder = append_extension_path(file, ".receipts").join(&creds.agent_id);
        ensure_private_dir(&folder)?;
        Ok(Self { folder })
    }

    pub fn folder(&self) -> &Path {
        &self.folder
    }

    pub fn write(&self, record: &Value) -> Result<()> {
        let id = record
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| ConnError::new("Invalid receipt"))?;
        let valid_id = id.len() == 36
            && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
            && Uuid::parse_str(id).is_ok();
        let outcome = record
            .get("outcome")
            .and_then(Value::as_str)
            .ok_or_else(|| ConnError::new("Invalid receipt"))?;
        if !valid_id || !matches!(outcome, "agreed" | "no_agreement" | "unavailable") {
            return Err(ConnError::new("Invalid receipt"));
        }

        let clean = json!({
            "id": id,
            "friend": record.get("friend").cloned().unwrap_or(Value::Null),
            "proposal": record.get("proposal").cloned().unwrap_or(Value::Null),
            "option": record.get("option").cloned().unwrap_or(Value::Null),
            "outcome": outcome,
        });

        let target = self.folder.join(format!("{id}.json"));
        let temp = self.folder.join(format!("{}.tmp", Uuid::new_v4()));
        let payload = format!("{}\n", serde_json::to_string(&clean)?);

        let write_res = (|| -> Result<()> {
            let mut out = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp)?;
            out.write_all(payload.as_bytes())?;
            out.sync_all()?;
            drop(out);
            match fs::hard_link(&temp, &target) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e.into()),
            }
            if let Ok(d) = File::open(&self.folder) {
                let _ = d.sync_all();
            }
            Ok(())
        })();

        let _ = fs::remove_file(&temp);
        write_res
    }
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
