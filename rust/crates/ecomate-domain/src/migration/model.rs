//! Migration types: manifest, package header, phases, chunk plan,
//! delta changes, reconnect checklist. Serde shapes are Node-exact
//! (camelCase, main 69d487c migration-protocol.ts /
//! migration-package.ts); unknown JSON fields are preserved where
//! Node would carry them through canonical hashing.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Protocol version (Node MIGRATION_PROTOCOL_VERSION).
pub const PROTOCOL_VERSION: u32 = 1;
/// Feature key, default locked in all plans (Boss 2026-12-21).
pub const FEATURE_KEY: &str = "store_migration";
/// Package file extension.
pub const FILE_EXTENSION: &str = ".ecomate";
/// Default chunk size, online + file upload (8 MiB).
pub const CHUNK_BYTES: u64 = 8 * 1024 * 1024;
/// Selectable link validity hours (Boss: 1/6/12h+, extendable).
pub const LINK_VALIDITY_HOURS: [u32; 5] = [1, 6, 12, 24, 72];
/// Default link validity when the DTO omits it (Node service).
pub const DEFAULT_VALIDITY_HOURS: u32 = 12;
/// Package magic (Node PACKAGE_MAGIC; note SPEC §6.1 frame format
/// is the later streaming design — Node phase-1 is header-line +
/// ciphertext, and Rust ports Node, not the unbuilt spec bytes).
pub const PACKAGE_MAGIC: &str = "ECOMATE-MIGRATION";
/// Package format version.
pub const PACKAGE_VERSION: u32 = 1;
/// Minimum passphrase length (Node deriveKey gate).
pub const PASSPHRASE_MIN_CHARS: usize = 12;
/// Tables never carried by migration even though tenant-scoped
/// (Node MIGRATION_EXCLUDE_TABLES).
pub const EXCLUDE_TABLES: [&str; 5] = [
    "TenantMigrationJob",
    "TenantMigrationLink",
    "TenantMigrationChunk",
    "TenantMigrationChangeLog",
    "BackupJob",
];

/// Migration direction (Node MigrationDirection).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    /// This store is the source.
    Export,
    /// This store is the target.
    Import,
}

/// Target data policy (Node MigrationMode; Replace is default).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Target tenant data replaced wholesale.
    Replace,
    /// Source merged in, target wins conflicts (SPEC §11.2).
    Merge,
}

impl Mode {
    /// Node default when DTO/manifest omit mode.
    pub const DEFAULT: Mode = Mode::Replace;
}

/// Transport (Node MigrationTransport).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Transport {
    /// Secured link, full copy -> delta -> cutover.
    Online,
    /// Encrypted signed `.ecomate` file, chunked upload.
    File,
}

/// Source deployment kind (manifest source.kind).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    /// EcoMate SaaS tenant.
    Multi,
    /// EcoMate-Web single-tenant store.
    Single,
}

/// Job phase (Node MigrationPhase, exact strings).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Phase {
    /// Job row created, no link yet.
    #[serde(rename = "created")]
    Created,
    /// Link issued, awaiting claim.
    #[serde(rename = "link_issued")]
    LinkIssued,
    /// Link claimed by target (single-use consumed).
    #[serde(rename = "claimed")]
    Claimed,
    /// Full copy export/import in progress or package ready.
    #[serde(rename = "full_copy")]
    FullCopy,
    /// Delta capture/apply loop.
    #[serde(rename = "delta")]
    Delta,
    /// Cutover freeze (declared in Node type; data plane jumps
    /// delta -> completed, cutover phase itself is never written
    /// on main — kept for contract parity).
    #[serde(rename = "cutover")]
    Cutover,
    /// Snapshot/verify leg of import.
    #[serde(rename = "verifying")]
    Verifying,
    /// Terminal: migration complete.
    #[serde(rename = "completed")]
    Completed,
    /// Terminal: failed (errorMessage recorded).
    #[serde(rename = "failed")]
    Failed,
    /// Terminal: target restored from pre-import snapshot.
    #[serde(rename = "rolled_back")]
    RolledBack,
    /// Terminal: link revoked before claim.
    #[serde(rename = "revoked")]
    Revoked,
    /// Terminal: link validity elapsed (declared; Node enforces
    /// expiry at claim time, no sweeper writes this on main).
    #[serde(rename = "expired")]
    Expired,
}

impl Phase {
    /// Node phase string.
    pub fn as_str(self) -> &'static str {
        match self {
            Phase::Created => "created",
            Phase::LinkIssued => "link_issued",
            Phase::Claimed => "claimed",
            Phase::FullCopy => "full_copy",
            Phase::Delta => "delta",
            Phase::Cutover => "cutover",
            Phase::Verifying => "verifying",
            Phase::Completed => "completed",
            Phase::Failed => "failed",
            Phase::RolledBack => "rolled_back",
            Phase::Revoked => "revoked",
            Phase::Expired => "expired",
        }
    }

    /// Terminal phases never transition further (except manual
    /// rollback from completed, handled in rules).
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Phase::Completed | Phase::Failed | Phase::RolledBack | Phase::Revoked | Phase::Expired
        )
    }
}

/// One table segment entry in the manifest.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestTable {
    /// Table name (catalog name, e.g. `Product`).
    pub name: String,
    /// Row count at snapshot.
    pub rows: u64,
    /// COPY body byte length.
    pub bytes: u64,
    /// sha256 hex of the COPY body.
    pub sha256: String,
    /// True when the segment carries secrets (encrypted only).
    pub contains_secrets: bool,
}

/// One file/media entry in the manifest.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ManifestFile {
    /// Storage path inside the package bundle.
    pub path: String,
    /// Byte length.
    pub bytes: u64,
    /// sha256 hex of file bytes.
    pub sha256: String,
}

/// SEO redirect entry (status 301 built by rules; 302 allowed by
/// Node type for externally supplied entries).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RedirectEntry {
    /// Old path.
    pub from: String,
    /// New path.
    pub to: String,
    /// 301 or 302.
    pub status: u16,
}

/// External-connection reconnect checklist item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconnectItem {
    /// Stable key (e.g. `custom_domain_dns`).
    pub key: String,
    /// Admin-facing label.
    pub label: String,
    /// Why it cannot migrate automatically.
    pub reason: String,
    /// Required before the job counts as done.
    pub required: bool,
    /// Admin marked it done/dismissed.
    pub done: bool,
}

/// Manifest source identity (never a credential).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestSource {
    /// multi | single.
    pub kind: SourceKind,
    /// Opaque source store identity.
    pub store_ref: String,
    /// Store slug when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    /// Store display name when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Schema fingerprint (catalog-derived, opaque here).
    pub schema_fingerprint: String,
    /// Source app version when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
}

/// Migration manifest (Node MigrationManifest). `extra` preserves
/// unknown fields so canonical digest matches Node even if the
/// single side adds fields (additive protocol evolution).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    /// Protocol version (1).
    pub protocol_version: u32,
    /// Package UUID.
    pub package_id: String,
    /// ISO-8601 creation time.
    pub created_at: String,
    /// Source identity.
    pub source: ManifestSource,
    /// Replace | merge.
    pub mode: Mode,
    /// Snapshot watermark; rows changed after go in delta.
    pub watermark: String,
    /// Table segments.
    pub tables: Vec<ManifestTable>,
    /// File segments.
    pub files: Vec<ManifestFile>,
    /// SEO redirect map.
    pub redirects: Vec<RedirectEntry>,
    /// Reconnect checklist.
    pub reconnect_checklist: Vec<ReconnectItem>,
    /// sha256 of canonical JSON of every field above except this.
    pub manifest_sha256: String,
    /// Unknown additive fields, carried for digest parity.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `.ecomate` package header (Node PackageHeader, JSON line).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageHeader {
    /// PACKAGE_MAGIC.
    pub magic: String,
    /// PACKAGE_VERSION.
    pub version: u32,
    /// Embedded manifest (plaintext header; payload encrypted).
    pub manifest: Manifest,
    /// KDF name (`scrypt` in v1).
    pub kdf: String,
    /// scrypt salt, base64.
    pub salt: String,
    /// AES-256-GCM IV, base64.
    pub iv: String,
    /// AES-256-GCM auth tag, base64.
    pub auth_tag: String,
    /// sha256 hex of ciphertext.
    pub ciphertext_sha256: String,
    /// Ed25519 public key, SPKI DER base64.
    pub signer_public_key: String,
    /// Ed25519 signature, base64, over signed payload.
    pub signature: String,
}

/// One deterministic chunk of a package/upload (Node ChunkPlanEntry).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChunkPlanEntry {
    /// Chunk index, 0-based.
    pub index: u64,
    /// Byte offset in the whole.
    pub offset: u64,
    /// Byte length of this chunk.
    pub bytes: u64,
}

/// Bundle segment kind (inside encrypted payload).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SegmentKind {
    /// PostgreSQL COPY text body.
    Table,
    /// Raw file bytes.
    File,
}

/// One bundle segment (Node BundleSegment).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundleSegment {
    /// table | file.
    pub kind: SegmentKind,
    /// Table name or file path.
    pub name: String,
    /// Segment body bytes.
    pub body: Vec<u8>,
}

/// Delta operation (change-log op char).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeltaOp {
    /// Insert.
    #[serde(rename = "I")]
    Insert,
    /// Update.
    #[serde(rename = "U")]
    Update,
    /// Delete (tombstone).
    #[serde(rename = "D")]
    Delete,
}

/// Raw change-log entry before collapsing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeltaEntry {
    /// Table name.
    pub table: String,
    /// I | U | D.
    pub op: DeltaOp,
    /// Primary-key values as COPY-text fields, PK column order.
    pub pk: Vec<String>,
}

/// Collapsed delta change (Node DeltaChange).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeltaChange {
    /// Table name.
    pub table: String,
    /// Latest op for this row.
    pub op: DeltaOp,
    /// Primary-key COPY-text fields.
    pub pk: Vec<String>,
    /// Current row as one COPY line; None = tombstone.
    pub row: Option<String>,
}
