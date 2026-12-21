//! Typed stores errors (Node messages preserved where extracted).

use thiserror::Error;

/// Stores domain error.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum StoresError {
    /// CreateStoreDto kind not in STORE_KINDS (class-validator IsIn).
    #[error("kind must be one of the following values: WOOCOMMERCE, SHOPIFY, CUSTOM")]
    InvalidKind,
    /// UpdateStoreDto initialSyncPolicy not adopt_existing (BR-05).
    #[error("initialSyncPolicy must be one of the following values: adopt_existing")]
    InvalidInitialSyncPolicy,
}
