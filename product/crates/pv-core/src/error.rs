use serde::Serialize;
use thiserror::Error;

#[derive(Debug, Clone, Error)]
#[error("{code}")]
pub struct Problem {
    pub status: u16,
    pub code: String,
    pub retry_after: Option<u64>,
}

impl Problem {
    pub fn new(status: u16, code: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            retry_after: None,
        }
    }

    pub fn bad_request(code: impl Into<String>) -> Self {
        Self::new(400, code)
    }

    pub fn unauthorized(code: impl Into<String>) -> Self {
        Self::new(401, code)
    }

    pub fn forbidden(code: impl Into<String>) -> Self {
        Self::new(403, code)
    }

    pub fn not_found(code: impl Into<String>) -> Self {
        Self::new(404, code)
    }

    pub fn conflict(code: impl Into<String>) -> Self {
        Self::new(409, code)
    }

    pub fn with_retry_after(mut self, seconds: u64) -> Self {
        self.retry_after = Some(seconds);
        self
    }

    pub fn invalid_input() -> Self {
        Self::new(400, "invalid_input")
    }
}

pub type Result<T> = std::result::Result<T, Problem>;

#[derive(Debug, Serialize)]
pub struct ErrorBody<'a> {
    pub error: &'a str,
}

pub fn ensure(cond: bool, status: u16, code: &str) -> Result<()> {
    if cond {
        Ok(())
    } else {
        Err(Problem::new(status, code))
    }
}
