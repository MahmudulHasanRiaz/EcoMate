//! Request shapes for validated legs.

use serde::Deserialize;

/// Upload-from-url body.
#[derive(Debug, Default, Deserialize)]
pub struct UploadFromUrlDto {
    /// Source URL (required).
    pub url: Option<String>,
    /// Optional filename.
    pub filename: Option<String>,
    /// Optional alt text.
    pub alt: Option<String>,
    /// Optional folder (normalizeFolder rules).
    pub folder: Option<String>,
}

/// Folder create/rename/move body.
#[derive(Debug, Default, Deserialize)]
pub struct FolderDto {
    /// Folder path.
    pub folder: Option<String>,
    /// New folder path (rename/move variants).
    pub to: Option<String>,
}
