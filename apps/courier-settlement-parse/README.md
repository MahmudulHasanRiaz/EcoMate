# courier-settlement-parse — Rust streaming courier invoice parser

Round 5 of the Go/Rust/DB optimisation programme (audit chunk 3:
courier settlement import/reconciliation). Pure Rust port of the
TypeScript parsing layer; **the Node parser stays authoritative**
until the flag flips.

## What is ported (TS source → Rust module)

| TS source (`apps/backend/src/courier-settlement/parsing/`) | Rust module |
|---|---|
| `csv.reader.ts` (papaparse) | `src/csv_reader.rs` — streaming records, one reused buffer |
| `xlsx.reader.ts` (exceljs-hardened) | `src/xlsx_reader.rs` — ZIP prescan port + calamine 0.40 `worksheet_cells_reader` cell streaming |
| `descriptors.ts`, `redx-footer.ts` | `src/descriptors.rs` — provider tables, byte-identical in meaning |
| `file-detector.ts`, `normalizer.ts`, `invoice-parser.service.ts` | `src/invoice.rs` — detect → alias → normalize → provenance |
| `helpers.ts` | `src/helpers.rs` — JS `Number`/`trim`/`Date` semantics |
| — | `src/boundary.rs` + `src/napi.rs` — bytes + meta JSON in, `ParsedInvoice` JSON out (AsyncTask) |
| — | `apps/backend/.../parsing/courier-parse-rs.adapter.ts` — flag, fallback, parity shadow, wire revival |

Deliberately NOT ported: matching (`reconciliation/matcher.ts`),
rules (`reconciliation/rules.ts`), persistence, finalize/accounting,
and the stock reconciliation finder. **R4/R7 reconciliation rows
remain human-disposition-only** — this parser never applies any
reconciliation finding; it only parses invoices exactly as Node
does today, including fail-closed branches (RedX structure-only,
CarryBee collected>0 unproven).

## Why Rust here

Node holds the file three times over for CSV (`buffer.toString`,
papaparse's record array, header-keyed rows) before normalising,
and `parseXlsx` accumulates every streamed batch before
normalising. Here CSV records stream through one reused
`ByteRecord` and XLSX cells stream row-by-row, normalising as rows
complete. The output contract still returns every parsed row (the
import service matches/persists them), so peak memory becomes
output-bound instead of input-multiplied. No benchmark numbers are
claimed: none were measured on a seeded tenant yet (that proof
belongs to the parity-shadow staging run).

## Latest-crate choices (checked 2026-12-09)

- **calamine 0.40** (2026-12-07): pure-Rust spreadsheet reader.
  Only the XLSX streaming cell reader is used — never
  `worksheet_range` (whole-sheet load), never XLS/XLSB/ODS.
  Macro workbooks are refused in prescan before calamine sees a
  byte. Shared strings are cached in memory (as exceljs
  `sharedStrings: 'cache'` does), bounded by the prescan caps.
- **csv 1.4**: streaming `Reader`, `read_byte_record` buffer reuse,
  flexible ragged rows. Byte records + lossy UTF-8 per field
  reproduce `buffer.toString('utf8')` replacement behaviour.
- **flate2 1.1.11**: only to inflate the single bounded
  `xl/workbook.xml` entry (≤1 MB, `Read::take`) for sheet counting,
  mirroring Node's `zlib.inflateRawSync` there.
- **napi / napi-derive 3**: same binding shape as
  `apps/analytics-compute`.

## Hardening parity (untrusted uploads)

Same order, same caps, same error strings as `xlsx.reader.ts`:
25 MB compressed cap + PK magic → ZIP central-directory prescan
(declared sizes, 150 MB uncompressed cap, ratio > 200 fail-closed
past 1 MB, entry-name traversal/absolute/NUL rejection, macro
refusal, 5,000-entry cap) → sheet count from `xl/workbook.xml`
alone (≤10 sheets) → first sheet only, ≤200 columns, ≤100,000
data rows. CSV keeps papaparse's delimiter sniffing, blank-line
counting, ragged-row keying, 500k-record preview truncation and
MAX_COLUMNS throw placement.

## Exactness decisions

- **Money stays `f64`.** The TS parser's declared values,
  residuals and proven checks are float arithmetic; exact parity
  of those decisions beats Decimal purity at the parse layer.
  Garbage cells stay NaN (fail-closed) and cross JSON as a
  `{"$num":"NaN"}` sentinel the adapter revives — never null/0.
- **Dates:** naive date-times parse as Node-process local time
  (the adapter passes the zone offset); date-only ISO is UTC
  midnight; Steadfast `am/pm` honoured; JS `Date.toString()`
  round-trips. Free-form V8 date strings (`Aug 6 2025`) are not
  reproduced — parity mode exists to catch a provider shipping one.
- **Two documented `raw` representation gaps** (finance parity
  exact; inherited from the kuramajs pilot's measurements):
  xlsx serial dates render ISO-8601 UTC instead of exceljs
  `Date.toString()` text (same instant), and an explicit-empty
  trailing xlsx cell may lack its `""` key (calamine cannot
  distinguish explicit-empty from absent).

## Rollout (flag + fallback)

```sh
# default: Node parser, byte-for-byte as before
COURIER_PARSE_RUST_PARITY=1   # shadow: both parse, Node returned, mismatches logged
COURIER_PARSE_RUST=1          # Rust first, Node fallback on any native failure
COURIER_PARSE_NATIVE_PATH=/path/to/courier-settlement-parse.node
```

Any native failure (missing artifact, parse error, unsupported
provider, zip-bomb refusal) falls back to Node, so the error
surface is exactly today's whenever Rust cannot prove the same
result. The `.node` artifact is baked into the backend image by the
Dockerfile courier-native stage (adapter candidates include
`/app/courier-settlement-parse/courier-settlement-parse.node` and
`COURIER_PARSE_NATIVE_PATH`); if no binding loads, the adapter warns
once and Node serves everything. Both flags default OFF.

Parity mode compares the error surface as well as successful
parses: Node refusing a file Rust accepts (or refusing with a
different message) logs a `parity mismatch`, and the Node error is
still the one thrown. Soak sequence: enable parity on staging,
confirm the one-line `native Rust binding loaded` log (absence =
binding not found, Node only, soak not running), import real
invoices for every provider (Pathao/CarryBee/RedX CSV, Steadfast
XLSX) plus a refused file, watch for
`[courier-parse] parity mismatch` — the two documented `raw.*`
xlsx representation gaps above are expected noise to quantify, any
finance-field mismatch is a stop — and only then flip
`COURIER_PARSE_RUST=1` (parity off).

## Build, test, lint

```sh
cargo test                  # pure core, synthetic fixtures only
cargo test --features napi  # + napi binding compiles
cargo clippy --all-targets
cargo fmt --check
napi build --release        # produces the .node artifact (CI, per platform)
```

Tests use synthetic data in the real providers' column shapes
(invented ids/amounts, the proven arithmetic identities) — no
customer data. Backend side: `courier-parse-rs.adapter.spec.ts`
(flag gating, fallback, parity logging, wire revival).
