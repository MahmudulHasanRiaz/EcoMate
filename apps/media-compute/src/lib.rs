//! Media compute core — pure Rust port of the EcoMate media pipeline's
//! non-codec compute (Round 6 of the optimisation programme).
//!
//! Scope, decided against `sync-media-storage-upload-audit.md` Chunk B/D:
//! * `ingest` — magic-bytes validation + SHA-256 dedup fingerprinting,
//!   batch + parallel, with in-batch duplicate grouping. (Audit B2:
//!   the TS hash is synchronous on the event loop for 15–25 MB files.)
//! * `signing` — local signed-URL HMAC mint/verify, batch minting for
//!   push-media. (Audit D2: one mint per image per product push.)
//! * `manifest` — derivative-manifest classification for the backfill
//!   sweeps. (Audit B4: up to 10 000 rows classified in JS.)
//! * `storage_key` — key parsing, delivery decision, MIME map, for
//!   batch sweep classification. (Audit D3's pure core.)
//!
//! Deliberately NOT here:
//! * Image codecs / derivatives / EXIF stripping — sharp is native
//!   libvips; a Rust re-encode buys nothing and risks output drift
//!   (audit B1/B3, excluded). The thumbnail queue stays BullMQ + sharp;
//!   a Rust queue worker would duplicate queue/DB/storage wiring for
//!   orchestration the audit says to fix in TS first (concurrency,
//!   AVIF queue split) — not done in this slice.
//! * DB, storage I/O, tenant context — all stay in TypeScript. This
//!   crate is pure compute over owned inputs, callable through the
//!   napi-rs binding (feature-gated) behind `MEDIA_COMPUTE_RUST=1`
//!   with the JS implementations as the always-available fallback.
//!
//! Parity rule: every ported function reproduces the TS semantics
//! exactly, including quirks (see `ingest` TIFF note), so flipping the
//! flag changes performance characteristics, never behaviour.

pub mod boundary;
pub mod ingest;
pub mod manifest;
pub mod signing;
pub mod storage_key;

#[cfg(feature = "napi")]
pub mod napi;
