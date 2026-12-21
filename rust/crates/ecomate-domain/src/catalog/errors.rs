//! Typed catalog errors; API layer maps these to Node HTTP shapes.

/// Catalog rule violations with Node-identical messages.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CatalogError {
    /// Node ConflictException('Slug already exists').
    #[error("Slug already exists")]
    SlugExists,
    /// Node NotFoundException('<Entity> not found').
    #[error("{0} not found")]
    NotFound(&'static str),
    /// Duplicate/empty variant SKU.
    #[error("Duplicate variant SKU: {0}")]
    DuplicateSku(String),
}
