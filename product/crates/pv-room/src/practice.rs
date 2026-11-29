use std::sync::atomic::{AtomicUsize, Ordering};

use pv_core::room_policy::ModelTurnMessage;
use serde_json::Value;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::gateway::{GatewayFuture, ModelGateway};

pub struct PracticeProcessor {
    pub opening: String,
    lines: [String; 4],
    next: AtomicUsize,
}

impl Default for PracticeProcessor {
    fn default() -> Self {
        Self::new()
    }
}

impl PracticeProcessor {
    pub fn new() -> Self {
        let opening = format!("Fictional practice preference {}", Uuid::new_v4());
        let lines = [
            "My practice choices are one and two.".to_string(),
            opening.clone(),
            "We both accept option two.".to_string(),
            "Option two works.".to_string(),
        ];
        Self {
            opening,
            lines,
            next: AtomicUsize::new(0),
        }
    }
}

impl ModelGateway for PracticeProcessor {
    fn is_external_model(&self) -> bool {
        false
    }

    fn dispatch<'a>(&'a self, input: &'a [ModelTurnMessage; 2]) -> GatewayFuture<'a> {
        Box::pin(async move {
            let idx = self.next.fetch_add(1, Ordering::SeqCst);
            if idx >= self.lines.len() {
                return Err("Practice room context mismatch".to_string());
            }
            let payload: Value = serde_json::from_str(&input[1].content)
                .map_err(|_| "Practice room context mismatch".to_string())?;
            let pos = payload
                .get("position")
                .and_then(Value::as_object)
                .ok_or_else(|| "Practice room context mismatch".to_string())?;
            let conv = payload
                .get("conversation")
                .and_then(Value::as_array)
                .ok_or_else(|| "Practice room context mismatch".to_string())?;

            let mut keys: Vec<&str> = pos.keys().map(String::as_str).collect();
            keys.sort_unstable();
            let expected_keys: Vec<&str> = if idx.is_multiple_of(2) {
                vec!["accepted", "optionCount"]
            } else {
                vec!["accepted", "opening", "optionCount"]
            };
            let expected_seat = if idx.is_multiple_of(2) {
                serde_json::json!([1, 2])
            } else {
                serde_json::json!([2, 3])
            };
            if keys != expected_keys
                || pos.get("optionCount").and_then(Value::as_i64) != Some(3)
                || pos.get("accepted") != Some(&expected_seat)
                || pos.get("opening").and_then(Value::as_str)
                    != (if idx % 2 == 1 {
                        Some(self.opening.as_str())
                    } else {
                        None
                    })
                || conv.len() != idx
            {
                return Err("Practice room context mismatch".to_string());
            }
            for (i, line) in conv.iter().enumerate() {
                let expected_speaker = if i % 2 == 1 { "B" } else { "A" };
                if line.get("speaker").and_then(Value::as_str) != Some(expected_speaker)
                    || line.get("message").and_then(Value::as_str) != Some(self.lines[i].as_str())
                {
                    return Err("Practice room context mismatch".to_string());
                }
            }
            Ok(Zeroizing::new(self.lines[idx].clone()))
        })
    }
}
