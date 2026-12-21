//! Typed media errors; messages Node-exact.

use thiserror::Error;

/// Media domain errors (all 400 in Node unless noted).
#[derive(Debug, Error, PartialEq, Eq)]
pub enum MediaError {
    /// No single file part.
    #[error("No file uploaded")]
    NoFile,
    /// No bulk file parts.
    #[error("No files uploaded")]
    NoFiles,
    /// Bulk count over cap (per-file error entry in Node).
    #[error("Too many files uploaded")]
    TooManyFiles,
    /// Non image/video upload mime.
    #[error("Only images & videos allowed")]
    OnlyImagesVideos,
    /// Over 15MB.
    #[error("File too large")]
    FileTooLarge,
    /// Magic bytes mismatch (incl. SVG script payload).
    #[error("Invalid file signature for {0}")]
    InvalidSignature(String),
    /// Unknown image/video/audio mime: fail closed.
    #[error("Unsupported media type {0}")]
    UnsupportedMediaType(String),
    /// from-url missing url.
    #[error("url is required")]
    UrlRequired,
    /// Folder not a string.
    #[error("Folder must be a string")]
    FolderNotString,
    /// Folder too deep.
    #[error("Folder is too deep (max {0} levels)")]
    FolderTooDeep(usize),
    /// Folder segment shape.
    #[error(
        "Invalid folder name \"{0}\": use letters, numbers, spaces, \"-\" and \"_\", 1-64 characters"
    )]
    InvalidFolderSegment(String),
    /// Reserved first folder segment.
    #[error("Folder \"{0}\" is reserved — choose another name")]
    ReservedFolder(String),
    /// Resize missing path.
    #[error("path parameter is required")]
    PathRequired,
    /// Resize path traversal.
    #[error("Invalid path")]
    InvalidPath,
    /// Resize width.
    #[error("Invalid width parameter")]
    InvalidWidth,
    /// Resize height.
    #[error("Invalid height parameter")]
    InvalidHeight,
    /// Resize quality.
    #[error("Invalid quality parameter (must be 1-100)")]
    InvalidQuality,
    /// Resize fit.
    #[error("Invalid fit parameter")]
    InvalidFit,
    /// Resize version too long.
    #[error("Invalid version parameter")]
    InvalidVersion,
}
