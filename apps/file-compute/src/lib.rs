//! File compute core — pure Rust for EcoMate's file pipelines
//! (Go/Rust audit slice B: file/media, imports/exports, feeds, PDF,
//! reports).
//!
//! Adopted here (genuinely more perfect at thousands-of-tenants
//! scale, measured — see the slice REPORT):
//! * `csv_parse` — PapaParse-parity import parsing off the event
//!   loop (782 ms block per 14.7 MB / 50k rows in JS today).
//! * `feed_xml` — product-feed item rendering per 250-product chunk
//!   off the event loop (~3.0 s strip+escape per 50k items in JS).
//!
//! Deliberately NOT here (rejected with evidence in the REPORT):
//! * Image resize/derivatives — sharp/libvips is native, SIMD,
//!   streaming; Rust/Go codecs are slower and AVIF/HEIC parity is
//!   worse. Ingest hash/magic already lives in media-compute.
//! * XLSX export — ExcelJS's own streaming WorkbookWriter is the
//!   fix (11 s/770 MB heap → 2.9 s/25 MB at 50k rows, measured);
//!   a Rust writer would still pay napi row-crossing + formatting
//!   parity risk for the remainder.
//! * PDF (invoice/margin) — pdfkit renders a 1-page invoice in
//!   single-digit ms at low frequency; Rust PDF stacks add font /
//!   shaping risk (Bengali, ৳) for no scale win.
//! * CSV export serialisation — capped at 5k/10k rows, trivial
//!   string work; the real gap is formula-injection escaping in TS.
//! * Backup tar.gz — already streaming (pipeline + system tar +
//!   native zlib); nothing to win.
//!
//! DB, storage, tenant context stay in TypeScript. Callable through
//! the napi-rs binding (feature-gated) behind `FILE_COMPUTE_RUST=1`
//! with the JS implementations as the always-available fallback.
//! Parity rule: flipping the flag changes performance, never output.

pub mod boundary;
pub mod csv_parse;
pub mod feed_xml;

#[cfg(feature = "napi")]
pub mod napi;
