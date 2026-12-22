//! Typed internal errors + HTTP mapping identical to Node (PLAN section 9).
//!
//! Parity evidence (main `69d487c`, read 2026-12-22):
//! `apps/backend/src/common/filters/global-exception.filter.ts` and the
//! identical platform-api filter produce for every error
//! `{ ...payload, timestamp: <ISO-8601 UTC>, path: <url without query> }`
//! where payload is `{ message }` (plain string response), the Nest
//! HttpException object `{ statusCode, message, error }`, or
//! `{ statusCode: 500, message: "Internal server error" }` (unhandled).
//! Coded DB errors (`P####`) map via the exact Node table below to
//! `{ message, statusCode, timestamp, path }`.

use serde_json::{Map, Value};

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("config error: {0}")]
    Config(String),
    #[error("money error: {0}")]
    Money(String),
}

/// Error mapping 1:1 onto the Node HTTP contract. `message` may be a
/// string array (Nest validation errors).
#[derive(Debug, Clone)]
pub struct HttpError {
    pub status: u16,
    pub message: Value,
    /// Nest `error` label; absent for plain-string / coded-DB bodies.
    /// `statusCode` is emitted when a label is present, for 500s, and
    /// for coded-DB errors (flagged by `include_status_code`).
    pub error_label: Option<String>,
    pub include_status_code: bool,
}

impl HttpError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: Value::String(message.into()),
            error_label: Some(default_error_label(status).to_string()),
            include_status_code: true,
        }
    }
    /// Node plain-string response: only `message` (+timestamp/path).
    pub fn plain(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: Value::String(message.into()),
            error_label: None,
            include_status_code: false,
        }
    }
    pub fn bad_request(m: impl Into<String>) -> Self {
        Self::new(400, m)
    }
    pub fn unauthorized(m: impl Into<String>) -> Self {
        Self::new(401, m)
    }
    pub fn forbidden(m: impl Into<String>) -> Self {
        Self::new(403, m)
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self::new(404, m)
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self::new(409, m)
    }
    /// Nest ValidationPipe: `{statusCode:400, message:[...], error:"Bad Request"}`.
    pub fn validation(messages: Vec<String>) -> Self {
        Self {
            status: 400,
            message: Value::Array(messages.into_iter().map(Value::String).collect()),
            error_label: Some("Bad Request".to_string()),
            include_status_code: true,
        }
    }
    /// Unhandled: Node hides internals behind this exact body.
    pub fn internal() -> Self {
        Self {
            status: 500,
            message: Value::String("Internal server error".to_string()),
            error_label: None,
            include_status_code: true,
        }
    }
    /// Coded DB error mapping, exact Node messages/statuses. `detail` is
    /// Node's parenthesised suffix for P2002/P2003, e.g. `" (slug)"`.
    pub fn coded_db(code: &str, detail: &str) -> Self {
        let (status, message) = match code {
            "P2000" => (400, "The provided value is too long for the column."),
            "P2002" => (409, "A record with this value already exists."),
            "P2003" => (400, "Referenced record not found."),
            "P2025" => (404, "Record not found."),
            "P1001" => (503, "Database connection failed. Please try again."),
            "P1002" => (503, "Database server timed out. Please try again."),
            "P1017" => (503, "Database server disconnected. Please try again."),
            "P2011" => (
                400,
                "Upload data is incomplete. One or more required fields are missing.",
            ),
            "P2014" => (400, "A required related record is missing."),
            "P2016" => (400, "Query interpretation error. Please try again."),
            "P2021" => (
                503,
                "This feature is temporarily unavailable. Database setup in progress.",
            ),
            "P2023" => (
                503,
                "Database schema update in progress. Please try again shortly.",
            ),
            "P2039" => (
                500,
                "A required database relation is missing. Please contact support.",
            ),
            _ => (500, "A database error occurred. Please try again."),
        };
        Self {
            status,
            message: Value::String(format!("{message}{detail}")),
            error_label: None,
            include_status_code: true,
        }
    }
    /// Exact Node body; query string stripped from path here as Node does.
    pub fn body(&self, path: &str, timestamp_iso: &str) -> Value {
        let mut map = Map::new();
        if self.include_status_code {
            map.insert("statusCode".into(), Value::from(self.status));
        }
        map.insert("message".into(), self.message.clone());
        if let Some(label) = &self.error_label {
            map.insert("error".into(), Value::String(label.clone()));
        }
        map.insert("timestamp".into(), Value::String(timestamp_iso.to_string()));
        map.insert(
            "path".into(),
            Value::String(path.split('?').next().unwrap_or(path).to_string()),
        );
        Value::Object(map)
    }
}

fn default_error_label(status: u16) -> &'static str {
    match status {
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        422 => "Unprocessable Entity",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn nest_object_shape() {
        assert_eq!(
            HttpError::not_found("Product not found")
                .body("/api/products/1?x=2", "2026-12-22T00:00:00.000Z"),
            json!({"statusCode":404,"message":"Product not found","error":"Not Found",
                   "timestamp":"2026-12-22T00:00:00.000Z","path":"/api/products/1"})
        );
    }
    #[test]
    fn plain_and_internal_shapes() {
        let b = HttpError::plain(400, "nope").body("/api/x", "t");
        assert!(b.get("statusCode").is_none() && b.get("error").is_none());
        let b = HttpError::internal().body("/api/x", "t");
        assert_eq!(b["statusCode"], 500);
        assert_eq!(b["message"], "Internal server error");
    }
    #[test]
    fn validation_shape() {
        let b = HttpError::validation(vec!["name should not be empty".into()]).body("/api/x", "t");
        assert_eq!(b["message"], json!(["name should not be empty"]));
        assert_eq!(b["error"], "Bad Request");
    }
    #[test]
    fn coded_db_table() {
        let e = HttpError::coded_db("P2002", " (slug)");
        assert_eq!(e.status, 409);
        assert_eq!(e.message, "A record with this value already exists. (slug)");
        assert_eq!(HttpError::coded_db("P2025", "").status, 404);
        assert_eq!(HttpError::coded_db("P1001", "").status, 503);
        assert_eq!(HttpError::coded_db("P9999", "").status, 500);
        let b = e.body("/api/x", "t");
        assert_eq!(b["statusCode"], 409);
        assert!(b.get("error").is_none());
    }
}
