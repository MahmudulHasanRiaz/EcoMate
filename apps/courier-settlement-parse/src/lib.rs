//! courier-settlement-parse — Rust streaming port of the EcoMate
//! courier settlement invoice parser.
//!
//! TS source of truth: `apps/backend/src/courier-settlement/parsing/`
//! (`invoice-parser.service.ts`, `csv.reader.ts`, `xlsx.reader.ts`,
//! `descriptors.ts`, `normalizer.ts`, `file-detector.ts`,
//! `helpers.ts`). This crate mirrors it; it does not replace it.
//! The Node parser stays authoritative behind
//! `COURIER_PARSE_RUST` (default off) with automatic fallback on any
//! native failure — see `courier-parse-rs.adapter.ts` and README.md.
//!
//! Why Rust here (Round 5 audit, chunk 3): file parsing is the
//! purest CPU/memory win in the settlement slice. Node holds the
//! whole file as a string, papaparse's record array, the
//! header-keyed rows, and then the normalised rows simultaneously;
//! exceljs streams batches but `parseXlsx` accumulates them all
//! before normalising. Here CSV records stream through one reused
//! buffer and XLSX cells stream row-by-row (calamine 0.40
//! `worksheet_cells_reader`), normalising as rows complete. The
//! output contract still returns every parsed row (the import
//! service matches/persists them), so peak memory is output-bound,
//! not input-multiplied.
//!
//! Money stays `f64` deliberately: the TS parser's declared values,
//! residuals and proven checks are float arithmetic, and exact
//! parity of those decisions matters more than Decimal purity at
//! the parse layer (downstream economics/adjustments are unchanged
//! either way). Garbage money cells stay NaN (fail-closed), never 0.

pub mod boundary;
pub mod csv_reader;
pub mod descriptors;
pub mod helpers;
pub mod invoice;
pub mod types;
pub mod xlsx_reader;

#[cfg(feature = "napi")]
// pub (like analytics/media): a private mod makes clippy
// --all-targets --features napi fail dead-code on the napi exports
// in the lib-test target, where nothing calls them from Rust.
pub mod napi;

pub use invoice::{parse_invoice_file, ParseAlias, ParseError, ParseInput};
pub use types::ParsedInvoice;
