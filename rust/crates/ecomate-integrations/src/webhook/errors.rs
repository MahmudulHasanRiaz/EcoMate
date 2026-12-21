//! Typed webhook intake errors. Display strings mirror Node messages
//! where Node exposes them; callers map to generic HTTP bodies so a
//! failure never becomes an oracle (unknown account and bad signature
//! are indistinguishable to the sender).

/// Why a webhook delivery was rejected before any domain work.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum WebhookError {
    /// No secret configured for this provider/account. Fail closed:
    /// Node courier intake rejects UNCONFIGURED since 2026-12-11, and
    /// Meta/TikTok/store verification returns false/401 without one.
    /// Server-side detail only; never echo to the caller.
    #[error("Webhook secret not configured")]
    MissingSecret,
    /// Signature/token present but does not verify (Node message).
    #[error("Invalid webhook signature")]
    InvalidSignature,
    /// Meta hub handshake failed: wrong mode or verify token
    /// (Node `UnauthorizedException('Webhook verification failed')`).
    #[error("Webhook verification failed")]
    HubVerificationFailed,
    /// Timestamp outside the replay window.
    #[error("Webhook timestamp outside replay window")]
    StaleTimestamp,
    /// A required header/field is absent or malformed.
    #[error("Malformed webhook header: {0}")]
    MalformedHeader(&'static str),
    /// Store delivery carried no delivery id (Node: 400 + anomaly row,
    /// not a silent 401).
    #[error("Missing webhook delivery id")]
    MissingDeliveryId,
}

impl WebhookError {
    /// HTTP status Node maps this failure to at the intake edge.
    pub fn http_status(&self) -> u16 {
        match self {
            Self::MissingDeliveryId => 400,
            _ => 401,
        }
    }
}
