//! Typed module errors (messages are Node-parity strings).

/// Order-domain rule violation; message is the exact Node message.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct OrderRuleError(pub String);
