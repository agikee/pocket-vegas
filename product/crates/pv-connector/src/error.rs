use std::fmt;

#[derive(Debug, Clone)]
pub struct ConnError {
    pub status: Option<u16>,
    pub message: String,
}

impl ConnError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            status: None,
            message: message.into(),
        }
    }

    pub fn with_status(status: u16, message: impl Into<String>) -> Self {
        Self {
            status: Some(status),
            message: message.into(),
        }
    }

    pub fn not_found() -> Self {
        Self::with_status(404, "not_found")
    }

    pub fn chat_binding_required() -> Self {
        Self::with_status(403, "chat_binding_required")
    }
}

impl fmt::Display for ConnError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ConnError {}

impl From<std::io::Error> for ConnError {
    fn from(e: std::io::Error) -> Self {
        Self::new(e.to_string())
    }
}

impl From<serde_json::Error> for ConnError {
    fn from(e: serde_json::Error) -> Self {
        Self::new(e.to_string())
    }
}

impl From<pv_core::error::Problem> for ConnError {
    fn from(p: pv_core::error::Problem) -> Self {
        Self::with_status(p.status, p.code)
    }
}

pub type Result<T> = std::result::Result<T, ConnError>;
