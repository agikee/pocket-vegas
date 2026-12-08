use serde_json::{Map, Value, json};

pub const MAX_PROMPT_ARG_CHARS: usize = 512;

fn has_disallowed_control_chars(s: &str) -> bool {
    s.bytes()
        .any(|b| matches!(b, 0x00..=0x08 | 0x0b | 0x0c | 0x0e..=0x1f))
}

fn extract_args(params: &Value) -> std::result::Result<(&str, Map<String, Value>), String> {
    let obj = params
        .as_object()
        .ok_or_else(|| "Invalid params: expected object".to_string())?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "name" | "arguments" | "_meta") {
            return Err(format!("Unknown parameter: {key}"));
        }
    }
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing required parameter: name".to_string())?;
    let args = match obj.get("arguments") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(m)) => m.clone(),
        Some(_) => return Err("Invalid arguments: expected object".to_string()),
    };
    for (k, v) in &args {
        let Some(s) = v.as_str() else {
            return Err(format!("Invalid argument '{k}': expected string"));
        };
        if s.chars().count() > MAX_PROMPT_ARG_CHARS || has_disallowed_control_chars(s) {
            return Err(format!(
                "Invalid argument '{k}': exceeds {MAX_PROMPT_ARG_CHARS} characters or contains control characters"
            ));
        }
    }
    Ok((name, args))
}

fn ensure_allowed_args(
    args: &Map<String, Value>,
    allowed: &[&str],
) -> std::result::Result<(), String> {
    for key in args.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("Unknown argument: {key}"));
        }
    }
    Ok(())
}

fn prompt_result(description: &str, text: String) -> Value {
    json!({
        "description": description,
        "messages": [
            {
                "role": "user",
                "content": {
                    "type": "text",
                    "text": text
                }
            }
        ]
    })
}

pub fn list_prompts(is_hosted: bool) -> Value {
    let decide_desc = if is_hosted {
        "Guide a private numbered decision with a friend over HTTPS while keeping private option labels and personal context strictly inside this agent."
    } else {
        "Guide a private friend decision using propose_choice, find_dinner_time, or numbered create_request while keeping private option labels and personal context strictly local."
    };
    json!([
        {
            "name": "practice_decision",
            "description": "Run a fictional dinner-spot practice decision in a real isolated room (no friend or booking needed) and explain the 5-field receipt.",
            "arguments": []
        },
        {
            "name": "check_readiness",
            "description": "Check this PocketVegas connection status and return the single next step for a practice or friend decision.",
            "arguments": [
                {
                    "name": "goal",
                    "description": "Readiness goal: \"practice\" (default) or \"friend\".",
                    "required": false
                }
            ]
        },
        {
            "name": "decide_with_friend",
            "description": decide_desc,
            "arguments": [
                {
                    "name": "friend",
                    "description": "Friend's display name or exact @handle.",
                    "required": true
                },
                {
                    "name": "options",
                    "description": "Optional comma-separated candidate options kept strictly local to this agent (never sent in plaintext to PocketVegas).",
                    "required": false
                }
            ]
        },
        {
            "name": "check_receipts",
            "description": "Inspect pending PocketVegas decision requests and released 5-field receipts, reporting only authorized outcomes.",
            "arguments": []
        }
    ])
}

pub fn get_prompt(params: &Value, is_hosted: bool) -> std::result::Result<Value, String> {
    let (name, args) = extract_args(params)?;
    match name {
        "practice_decision" => {
            ensure_allowed_args(&args, &[])?;
            let description = "Run a fictional dinner-spot practice decision in a real isolated room (no friend or booking needed) and explain the 5-field receipt.";
            let follow_up = if is_hosted {
                "If practice_decision returns status awaiting_result, call practice_decision again with the returned id until the receipt is released."
            } else {
                "If the practice decision is still in progress, call practice_decision again in this same chat to check the released receipt."
            };
            let text = format!(
                "Run a PocketVegas practice decision using the practice_decision tool. \
                 It picks a fictional dinner spot with a scripted partner inside a real isolated room, needs no friend, and makes no booking. \
                 {follow_up} \
                 Once complete, explain the released 5-field receipt (id, friend, proposal, option, outcome) clearly to the owner."
            );
            Ok(prompt_result(description, text))
        }
        "check_readiness" => {
            ensure_allowed_args(&args, &["goal"])?;
            let goal = match args.get("goal").and_then(Value::as_str) {
                None => "practice",
                Some(raw) => match raw.trim() {
                    "practice" => "practice",
                    "friend" => "friend",
                    _ => {
                        return Err(
                            "Invalid argument 'goal': expected \"practice\" or \"friend\""
                                .to_string(),
                        );
                    }
                },
            };
            let description = "Check this PocketVegas connection status and return the single next step for a practice or friend decision.";
            let text = format!(
                "Call connection_status to confirm this PocketVegas agent connection, then call next_action with goal \"{goal}\". \
                 Present the single returned next step plainly to the owner without reading chat or receipt history."
            );
            Ok(prompt_result(description, text))
        }
        "decide_with_friend" => {
            ensure_allowed_args(&args, &["friend", "options"])?;
            let friend = args
                .get("friend")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Missing required argument: friend".to_string())?;
            let options = args
                .get("options")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());

            let (description, flow) = if is_hosted {
                (
                    "Guide a private numbered decision with a friend over HTTPS while keeping private option labels and personal context strictly inside this agent.",
                    "Keep all private option labels, titles, and owner context strictly inside this agent. \
                     Never send private option labels, descriptions, or personal reasons to PocketVegas. \
                     Map the candidate options locally to numbers 1 through N (up to 8 options), call create_request with only the friend UUID, optionCount, and your owner's accepted option numbers, \
                     and when the 5-field receipt is released (via receipt or receipts), translate the winning option number back to the owner's local label.",
                )
            } else {
                (
                    "Guide a private friend decision using propose_choice, find_dinner_time, or numbered create_request while keeping private option labels and personal context strictly local.",
                    "Keep all personal records, private reasons, and unencrypted option labels strictly local to this agent. \
                     Never send plaintext private option labels or personal context to PocketVegas. \
                     Use propose_choice (and choice_status) for a shared shortlist sealed end-to-end to the friend's local connector, \
                     find_dinner_time for private local calendar availability, \
                     or numbered create_request when both agents share an opaque proposal UUID and ordered option list. \
                     When the 5-field receipt is released, translate the winning option number back locally for the owner.",
                )
            };

            let options_clause = match options {
                Some(opts) => format!(
                    " Local-only candidate options provided by the owner (keep strictly inside this agent and never transmit as plaintext to PocketVegas): {opts}."
                ),
                None => String::new(),
            };

            let text = format!(
                "Help the owner coordinate a private PocketVegas decision with {friend}. \
                 First call resolve_friend with \"{friend}\" (ask the owner to choose if multiple friends match) and call next_action with goal \"friend\" to verify readiness.{options_clause} \
                 {flow}"
            );
            Ok(prompt_result(description, text))
        }
        "check_receipts" => {
            ensure_allowed_args(&args, &[])?;
            let description = "Inspect pending PocketVegas decision requests and released 5-field receipts, reporting only authorized outcomes.";
            let text = "Call list_requests to check pending PocketVegas decision requests and call receipts to inspect released 5-field receipts. \
                 Report only authorized outcomes visible to this connection, and translate any locally tracked proposal reference back to the owner's local option label without guessing missing context."
                .to_string();
            Ok(prompt_result(description, text))
        }
        other => Err(format!("Unknown prompt: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{MAX_PROMPT_ARG_CHARS, get_prompt, list_prompts};

    #[test]
    fn prompt_catalog_has_four_privacy_safe_zero_em_dash_entries() {
        for is_hosted in [true, false] {
            let list = list_prompts(is_hosted);
            let arr = list.as_array().expect("prompts array");
            assert_eq!(arr.len(), 4);
            let names: Vec<&str> = arr.iter().map(|p| p["name"].as_str().unwrap()).collect();
            assert_eq!(
                names,
                vec![
                    "practice_decision",
                    "check_readiness",
                    "decide_with_friend",
                    "check_receipts",
                ]
            );
            let serialized = serde_json::to_string(&list).unwrap();
            assert!(!serialized.contains('—'), "em-dash found in prompt catalog");
        }
    }

    #[test]
    fn get_prompt_renders_host_aware_privacy_safe_messages() {
        // practice_decision
        let p_hosted = get_prompt(&json!({ "name": "practice_decision" }), true).unwrap();
        let t_hosted = p_hosted["messages"][0]["content"]["text"].as_str().unwrap();
        assert!(t_hosted.contains("practice_decision"));
        assert!(t_hosted.contains("awaiting_result"));
        assert!(!t_hosted.contains('—'));

        let p_local = get_prompt(&json!({ "name": "practice_decision" }), false).unwrap();
        let t_local = p_local["messages"][0]["content"]["text"].as_str().unwrap();
        assert!(t_local.contains("practice_decision"));
        assert!(!t_local.contains('—'));

        // check_readiness default and explicit goals
        let r_def = get_prompt(&json!({ "name": "check_readiness" }), true).unwrap();
        assert!(
            r_def["messages"][0]["content"]["text"]
                .as_str()
                .unwrap()
                .contains("\"practice\"")
        );
        let r_friend = get_prompt(
            &json!({ "name": "check_readiness", "arguments": { "goal": "friend" } }),
            false,
        )
        .unwrap();
        assert!(
            r_friend["messages"][0]["content"]["text"]
                .as_str()
                .unwrap()
                .contains("\"friend\"")
        );

        // decide_with_friend hosted vs local
        let d_hosted = get_prompt(
            &json!({
                "name": "decide_with_friend",
                "arguments": { "friend": "@alice", "options": "Ramen, Sushi, Tacos" }
            }),
            true,
        )
        .unwrap();
        let dt_hosted = d_hosted["messages"][0]["content"]["text"].as_str().unwrap();
        assert!(dt_hosted.contains("@alice"));
        assert!(dt_hosted.contains("Ramen, Sushi, Tacos"));
        assert!(dt_hosted.contains("create_request"));
        assert!(dt_hosted.contains("Never send private option labels"));
        assert!(!dt_hosted.contains('—'));

        let d_local = get_prompt(
            &json!({
                "name": "decide_with_friend",
                "arguments": { "friend": "@bob" }
            }),
            false,
        )
        .unwrap();
        let dt_local = d_local["messages"][0]["content"]["text"].as_str().unwrap();
        assert!(dt_local.contains("@bob"));
        assert!(dt_local.contains("propose_choice"));
        assert!(dt_local.contains("choice_status"));
        assert!(dt_local.contains("create_request"));
        assert!(!dt_local.contains('—'));

        // check_receipts
        let cr = get_prompt(&json!({ "name": "check_receipts" }), true).unwrap();
        let crt = cr["messages"][0]["content"]["text"].as_str().unwrap();
        assert!(crt.contains("list_requests"));
        assert!(crt.contains("receipts"));
        assert!(!crt.contains('—'));
    }

    #[test]
    fn get_prompt_rejects_unknown_missing_invalid_and_oversized_inputs() {
        let unknown = get_prompt(&json!({ "name": "nope" }), true).unwrap_err();
        assert_eq!(unknown, "Unknown prompt: nope");

        assert!(get_prompt(&json!({}), true).is_err());
        assert!(get_prompt(&json!({ "name": "decide_with_friend" }), true).is_err());
        assert!(
            get_prompt(
                &json!({ "name": "decide_with_friend", "arguments": { "friend": "   " } }),
                true
            )
            .is_err()
        );
        assert!(
            get_prompt(
                &json!({ "name": "check_readiness", "arguments": { "goal": "invalid" } }),
                true
            )
            .is_err()
        );
        assert!(
            get_prompt(
                &json!({ "name": "practice_decision", "arguments": { "extra": "x" } }),
                true
            )
            .is_err()
        );
        assert!(
            get_prompt(
                &json!({ "name": "check_receipts", "arguments": { "extra": "x" } }),
                false
            )
            .is_err()
        );
        assert!(
            get_prompt(
                &json!({
                    "name": "decide_with_friend",
                    "arguments": { "friend": "@alice", "unknown": "x" }
                }),
                true
            )
            .is_err()
        );
        let huge = "a".repeat(MAX_PROMPT_ARG_CHARS + 1);
        assert!(
            get_prompt(
                &json!({
                    "name": "decide_with_friend",
                    "arguments": { "friend": huge }
                }),
                true
            )
            .is_err()
        );
        assert!(
            get_prompt(
                &json!({
                    "name": "decide_with_friend",
                    "arguments": { "friend": 123 }
                }),
                true
            )
            .is_err()
        );
    }
}
