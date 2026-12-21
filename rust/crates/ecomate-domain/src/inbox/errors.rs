//! Typed module errors. Messages are exact Node strings (main
//! `69d487c`); the HTTP status rides along so the api layer maps
//! 1:1 onto the Node exception type (BadRequest 400, Forbidden 403,
//! NotFound 404, Conflict 409).

/// Inbox rule violation with its Node HTTP status.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct InboxRuleError {
    /// HTTP status Node throws for this violation.
    pub status: u16,
    /// Exact Node message.
    pub message: String,
}

impl InboxRuleError {
    /// Node `BadRequestException`.
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: 400,
            message: message.into(),
        }
    }
    /// Node `ForbiddenException`.
    pub fn forbidden(message: impl Into<String>) -> Self {
        Self {
            status: 403,
            message: message.into(),
        }
    }
    /// Node `NotFoundException`.
    pub fn not_found(message: impl Into<String>) -> Self {
        Self {
            status: 404,
            message: message.into(),
        }
    }
    /// Node `ConflictException`.
    pub fn conflict(message: impl Into<String>) -> Self {
        Self {
            status: 409,
            message: message.into(),
        }
    }
}
