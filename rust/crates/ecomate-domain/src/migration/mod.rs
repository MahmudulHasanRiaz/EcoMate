//! Store Migration (Single <-> Multi) pure core (Batch 5 lane C).
//!
//! Node evidence (main 69d487c): tenant-migration/
//! migration-protocol.ts, migration-package.ts, migration-data.ts,
//! tenant-migration.service.ts, tenant-migration.controller.ts
//! (16 routes, superadmin + `store_migration` feature gate),
//! migration-data-plane.service.ts (export/import/delta/rollback
//! IO legs), docs/store-migration.md; protocol SPEC
//! ~/workspace/ecomate-migration-protocol/SPEC.md v1.0-draft.
//!
//! This module is the pure, golden-testable core: manifest and
//! package-header types, link-token lifecycle rules, chunk plan /
//! resume bitmap, canonical-JSON manifest digest, checksum and
//! HMAC verification, bundle codec, COPY tenant rewrite, delta
//! collapse, merge slug, redirect map, reconnect checklist, and
//! the job phase state machine. Crypto primitives that need new
//! dependencies (AES-256-GCM, scrypt, Ed25519) and all DB/storage
//! IO stay at the edge — see MIGRATION-COVERAGE.md.

pub mod data;
pub mod errors;
pub mod model;
pub mod package;
pub mod rules;
#[cfg(test)]
mod tests;

pub use data::{
    collapse_delta, decode_bundle, delta_key, encode_bundle, rewrite_copy_body_tenant,
    rewrite_copy_line_tenant,
};
pub use errors::MigrationError;
pub use model::{
    BundleSegment, CHUNK_BYTES, ChunkPlanEntry, DEFAULT_VALIDITY_HOURS, DeltaChange, DeltaEntry,
    DeltaOp, Direction, EXCLUDE_TABLES, FEATURE_KEY, FILE_EXTENSION, LINK_VALIDITY_HOURS, Manifest,
    ManifestFile, ManifestSource, ManifestTable, Mode, PACKAGE_MAGIC, PACKAGE_VERSION,
    PASSPHRASE_MIN_CHARS, PROTOCOL_VERSION, PackageHeader, Phase, ReconnectItem, RedirectEntry,
    SegmentKind, SourceKind, Transport,
};
pub use package::{
    canonical_json, check_passphrase, manifest_digest, parse_package, sha256_hex,
    sign_chunk_request, signed_payload, verify_chunk_request, verify_manifest_digest,
};
pub use rules::{
    LinkState, build_redirect_map, can_transition, chunk_count, chunk_range, claim_decision,
    default_reconnect_checklist, extend_expiry, hash_link_secret, is_excluded_table,
    is_valid_validity_hours, issue_link_token, link_expires_at, link_secret_matches, merge_slug,
    missing_chunk_indexes, missing_chunks, parse_link_token, plan_chunks, plan_chunks_default,
    transition, upload_complete,
};
