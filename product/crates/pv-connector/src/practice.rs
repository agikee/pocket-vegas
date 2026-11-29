use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::conversation::ChatBinding;
use crate::error::Result;

const VENUES: &[&str] = &["Juniper Kitchen", "Cedar Café", "Harbor Noodles"];

pub async fn practice_decision(chat: &ChatBinding) -> Result<Value> {
    let id = chat.start_practice().await?;
    let end = Instant::now() + Duration::from_secs(14);
    for wait_ms in [0u64, 9000, 1000, 2000, 2000] {
        if wait_ms > 0 {
            let rem = end.saturating_duration_since(Instant::now());
            let dur = Duration::from_millis(wait_ms).min(rem);
            if !dur.is_zero() {
                tokio::time::sleep(dur).await;
            }
        }
        let receipts = chat.run(&id, "/receipts", "GET", None).await?;
        if let Some(receipt) = receipts.as_array().and_then(|a| a.first()) {
            let mut out = serde_json::Map::new();
            out.insert("practice".into(), Value::Bool(true));
            out.insert("receipt".into(), receipt.clone());
            if receipt.get("outcome").and_then(Value::as_str) == Some("agreed") {
                if let Some(opt) = receipt.get("option").and_then(Value::as_u64)
                    && let Some(spot) = VENUES.get(opt.saturating_sub(1) as usize)
                {
                    out.insert("dinnerSpot".into(), Value::String((*spot).to_string()));
                }
            } else {
                out.insert(
                    "next".into(),
                    Value::String(
                        "This practice decision ended without a choice. Start a new practice chat to try again."
                            .to_string(),
                    ),
                );
            }
            return Ok(Value::Object(out));
        }
        let requests = chat.run(&id, "/requests", "GET", None).await?;
        if let Some(req) = requests.as_array().and_then(|a| a.first())
            && let Some(st) = req.get("status").and_then(Value::as_str)
            && matches!(st, "withdrawn" | "declined" | "expired")
        {
            return Ok(json!({
                "id": id,
                "practice": true,
                "status": st,
                "next": "This practice request is closed. Start a new practice chat to try again.",
            }));
        }
    }
    Ok(json!({
        "id": id,
        "practice": true,
        "status": "awaiting_receipt",
        "next": "Ask me to check the practice decision again in this chat.",
    }))
}
