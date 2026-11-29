pub fn receipt_advice(outcome: &str, surface: &str) -> &'static str {
    if outcome == "no_agreement" {
        if surface == "console" {
            return "Ask your agent to try different options in the original chat.";
        }
        return "There wasn’t a shared choice. Would you like to try different options?";
    }
    if outcome == "unavailable" {
        return "This decision couldn’t be completed. You can start a new request in your agent chat.";
    }
    ""
}

pub fn meeting_advice(status: &str, find_time: bool) -> &'static str {
    match status {
        "pending" | "deciding" => "Check this request again in the same chat.",
        "agreed" => {
            if find_time {
                ""
            } else {
                "The time is agreed. Check this request again for booking confirmation."
            }
        }
        "declined" => "No time was agreed. Would you like to try another time?",
        "withdrawn" => "This request was withdrawn. You can start a new one when you’re ready.",
        "expired" => "This request expired. You can send a new request.",
        "unavailable" => receipt_advice("unavailable", "chat"),
        "time_unavailable" => {
            "Your agent can’t read the time for this result. Check the request in the original agent chat."
        }
        _ => "",
    }
}
