//! Media value types. Node: media/upload/images/feed files.

use serde::{Deserialize, Serialize};

/// Upload caps (upload.controller): 15MB/file, 20 bulk files.
pub const MAX_UPLOAD_BYTES: usize = 15 * 1024 * 1024;
/// Bulk upload file cap.
pub const MAX_BULK_FILES: usize = 20;
/// Folder depth cap (media-folders MAX_FOLDER_DEPTH).
pub const MAX_FOLDER_DEPTH: usize = 5;
/// Folder segment length cap.
pub const MAX_FOLDER_SEGMENT_LENGTH: usize = 64;

/// Built-in media category roots.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaCategory {
    /// Product/combo/category/variant images.
    Products,
    /// Branding/storefront images.
    Branding,
    /// Inbox attachments.
    Inbox,
    /// Everything else.
    General,
}

/// Image resize fit modes (images.controller validFits).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResizeFit {
    /// Cover.
    Cover,
    /// Contain.
    Contain,
    /// Fill.
    Fill,
    /// Inside.
    Inside,
    /// Outside.
    Outside,
}

/// Validated resize parameters (quality default 80 in service).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResizeParams {
    /// Source path (no `..`).
    pub path: String,
    /// Width px.
    pub width: Option<i64>,
    /// Height px.
    pub height: Option<i64>,
    /// Quality 1..=100.
    pub quality: Option<i64>,
    /// Fit mode.
    pub fit: Option<ResizeFit>,
    /// Cache version, max 200 chars.
    pub version: Option<String>,
}
