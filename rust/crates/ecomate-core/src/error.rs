//! Typed internal errors. HTTP error contract (status/body/codes) is mapped
//! at the API edge to match Node exactly (PLAN section 9); never leak these.

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("config error: {0}")]
    Config(String),
    #[error("money error: {0}")]
    Money(String),
}
