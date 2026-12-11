# exceljs-hardened — fork notes (2026-12-08)

Production xlsx read/write is `exceljs-hardened@5.1.1`, pinned EXACT
(`"exceljs-hardened": "5.1.1"` in root + `apps/backend/package.json`).
It replaces unmaintained `exceljs@4.4.0` (last release Oct 2023) and the
earlier nested npm override (`"exceljs": {"unzipper": "0.12.5"}`), which was
removed with the swap. No npm `overrides` entry for unzipper is needed:
the fork itself declares `unzipper: ^0.12.5` (Zip Slip fix); `npm ls`
resolves a single `unzipper@0.12.5`.

## Why the fork

Upstream exceljs 4.4.0 is unmaintained with open CVEs; the fork
(`github.com/mateocallec/exceljs-hardened`, 5.1.1 released 2026-11-16)
patches them. Verified against the published tarballs 2026-12-08
(`diff -rq` of `exceljs-4.4.0.tgz` vs `exceljs-hardened-5.1.1.tgz`).

## Material differences vs 4.4.0

New files (all security guards):

- `lib/utils/decompression-guard.js` — zip-bomb guard: declared
  uncompressed sizes checked from the central directory before
  decompression (defaults 128 MB/entry, 512 MB total); a real-size stream
  limiter for the streaming reader; temp-file cleanup on every exit path.
- `lib/utils/media-path-guard.js` — `addImage({filename})` / `addMedia()`
  reject `..` traversal and NUL bytes. (Our codebase has no `addImage`
  call at all — verified 2026-12-08 — so this is defence in depth only.)
- `lib/utils/range-guard.js` — merged-cell / data-validation / defined-name
  ranges are counted against a per-sheet cell budget before materialising
  (a `<mergeCell ref="A1:XFD1048576"/>` used to OOM the process).
- `lib/utils/csv-formula-guard.js` — CSV writes prefix formula-trigger
  values (`= + - @`, incl. after `;`/tab/`|`) with `'`.
- `lib/utils/uuid.js`, pivot-table support (`lib/doc/pivot-table.js`,
  `lib/xlsx/xform/pivot-table/*`, `workbook-pivot-cache-xform.js`).

Changed files (38 under `lib/`): workbook/worksheet/row/cell handling,
`xlsx.js` (decompression budget + media-path assert on write), streaming
reader/writer (temp-file + stream cleanup), `csv.js`, shared-formula,
col-cache, cell-matrix, under-dash, utils.

Dependency changes: `archiver ^5.0.0` → `^8.0.0`,
`unzipper ^0.10.11` → `^0.12.5`, `uuid ^8.3.0` dropped from deps
(the fork vendors its own `lib/utils/uuid.js`).

API compatibility: same `Workbook` / `stream.xlsx.WorkbookReader` /
`WorkbookWriter` / `cell.text` surface our code uses. Two type-level
notes from `index.d.ts`:

- `Column.values` changed `ReadonlyArray<CellValue>` → `CellValue`
  (looks like a fork typo; our code never touches `Column.values`).
- New load options `XlsxReadOptions` (`maxEntryUncompressedSize`,
  `maxTotalUncompressedSize`, `maxMergeCells`, `maxDataValidationCells`,
  `maxDefinedNameCells`, all `Partial` at the call site) and
  `WorkbookStreamReaderOptions.maxEntryUncompressedSize` /
  `maxTotalUncompressedSize`; plus `ExcelJS.utils.safeJoin(baseDir,
  userInput)` for building `addImage` paths safely.

## Measured `cell.text` semantics (2026-12-08, hardened `load()` vs stream)

Identical in both paths: number numFmt is NOT applied by `cell.text`
(`#,##0.00` still reads `"5000"`); an Excel-serial date cell reads as
`Date.toString()`. The streaming reader (`parseXlsxBatches`,
`styles: 'cache'`) therefore preserves the old `load()` behaviour exactly.

## App-level guards (on top of the fork)

`xlsx.reader.ts` adds, before any parse: 25 MB cap + PK magic check, ZIP
central-directory pre-scan (declared sizes, total ratio > 200 fail-closed,
entry-name traversal/absolute/NUL rejection, macro refusal), sheet count
from `xl/workbook.xml` alone, and row/column caps; rows stream in
500-row batches. See `xlsx.reader.ts` and `__tests__/xlsx.reader.spec.ts`.

## Pilot (not production)

`pilot/kuramajs.reader.ts` (`@kuramajs/excel@0.3.1`) is a separate,
unwired reader for courier-upload parsing. See `pilot/README.md` for
parity results. The hardened fork stays for formatted exports regardless.
