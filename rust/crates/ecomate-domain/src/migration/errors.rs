//! Typed migration errors. Messages preserve Node exact wording
//! (migration-protocol.ts / migration-package.ts / migration-data.ts,
//! main 69d487c) so API mapping stays contract-identical.

use thiserror::Error;

/// Migration domain error.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum MigrationError {
    /// validityHours not in the selectable set (Node message).
    #[error("validityHours must be one of 1, 6, 12, 24, 72")]
    InvalidValidityHours,
    /// Chunk plan totalBytes invalid (Node message).
    #[error("totalBytes must be a non-negative integer")]
    InvalidTotalBytes,
    /// Chunk plan chunkBytes invalid (Node message).
    #[error("chunkBytes must be a positive integer")]
    InvalidChunkBytes,
    /// Redirect conflict for one source path (Node message shape).
    #[error("Conflicting redirects for {from}: {prev} vs {to}")]
    ConflictingRedirect {
        /// Normalized source path.
        from: String,
        /// First target seen.
        prev: String,
        /// Conflicting target.
        to: String,
    },
    /// Redirect loop a <-> b (Node message shape).
    #[error("Redirect loop: {from} <-> {to}")]
    RedirectLoop {
        /// Source path.
        from: String,
        /// Target path that points back.
        to: String,
    },
    /// Bundle stream ended early (Node message).
    #[error("Migration bundle truncated")]
    BundleTruncated,
    /// Bundle segment body overruns the payload (Node message).
    #[error("Migration bundle truncated segment")]
    BundleTruncatedSegment,
    /// Bundle segment header length out of bounds (Node message).
    #[error("Migration bundle: bad segment header length")]
    BundleBadHeaderLength,
    /// Bundle segment header JSON invalid / wrong shape.
    #[error("Migration bundle: bad segment header")]
    BundleBadHeader,
    /// COPY row field count != column count (Node message shape).
    #[error("Migration import: row has {fields} fields, expected {columns}")]
    CopyFieldCount {
        /// Fields found in the row.
        fields: usize,
        /// Columns expected.
        columns: usize,
    },
    /// COPY body is not valid UTF-8 (Node Buffer.toString would
    /// lossy-decode; Rust fails closed instead — divergence noted
    /// in MIGRATION-COVERAGE.md).
    #[error("Migration import: COPY body is not valid UTF-8")]
    CopyNotUtf8,
    /// Passphrase shorter than 12 chars (Node message; char count
    /// is Unicode scalar count here, UTF-16 units in Node).
    #[error("Migration package passphrase must be at least 12 characters")]
    PassphraseTooShort,
    /// Package has no header line (Node message).
    #[error("Invalid .ecomate package: missing header")]
    PackageMissingHeader,
    /// Package header line is not JSON (Node message).
    #[error("Invalid .ecomate package: header is not JSON")]
    PackageHeaderNotJson,
    /// Package magic/version unsupported (Node message shape).
    #[error("Unsupported .ecomate package: {magic} v{version}")]
    PackageUnsupported {
        /// Magic found in header.
        magic: String,
        /// Version found in header.
        version: u64,
    },
    /// Manifest digest mismatch (Node message).
    #[error("Invalid .ecomate package: manifest digest mismatch")]
    ManifestDigestMismatch,
    /// Ciphertext sha256 mismatch (Node message).
    #[error("Invalid .ecomate package: ciphertext checksum mismatch")]
    CiphertextChecksumMismatch,
    /// Phase transition not allowed by the state machine. Node has
    /// no explicit guard (setPhase writes any phase); this is the
    /// Rust-side invariant, API maps it to 409 MIG_E_SESSION_STATE.
    #[error("Migration phase transition {from} -> {to} is not allowed")]
    InvalidPhaseTransition {
        /// Current phase (Node string).
        from: &'static str,
        /// Requested phase (Node string).
        to: &'static str,
    },
    /// Link claim rejected; message is the Node service message.
    #[error("{0}")]
    LinkRejected(&'static str),
}
