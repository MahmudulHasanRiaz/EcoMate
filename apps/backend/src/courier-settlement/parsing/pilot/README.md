# @kuramajs/excel pilot — courier-upload untrusted parsing

**Status: PILOT ONLY. Not wired into any production path.** Nothing outside
this directory imports the pilot reader. The production untrusted-parse path
remains `../xlsx.reader.ts` (exceljs-hardened). A production swap may only
be proposed after this pilot proves byte-for-byte parity — it has not yet.

## What is being piloted

`kuramajs.reader.ts` — `@kuramajs/excel@0.3.1` (Rust/calamine → WASM,
0 JS dependencies, `Workbook.forEachRow` / `LazyWorkbook` streaming).
Same `ParsedXlsx` shape as the production reader, same pre-parse guards
(`prescanXlsxZip` + sheet count, 25 MB / 150 MB / ratio 200 / rows / cols /
sheets caps).

## How parity is measured

`../__tests__/kuramajs.pilot.spec.ts` runs both readers over:

- the real `steadfast.xlsx` fixture (reconstructed — see
  `../__fixtures__/README.md`),
- xlsx conversions of the real `pathao.csv`, `carrybee.csv`, `redx.csv`
  fixtures (built in-spec with the hardened writer, string cells verbatim),
- and feeds both readers' output through the same
  `detectProvider` + `normalize` pipeline, comparing the normalised
  `ParsedInvoice` (provider, finance fields, row counts).

Two levels are reported separately — raw-string parity AND normalised
finance parity — because kuramajs returns typed cells, not formatted text
(see the header comment in `kuramajs.reader.ts` for the two known
representation gaps: numFmt-formatted numbers, Excel-serial dates).

## Run it

```sh
cd apps/backend
npx jest src/courier-settlement/parsing/__tests__/kuramajs.pilot.spec.ts
```

## Results (2026-12-08, `kuramajs.pilot.spec.ts` — 11 tests, all passing)

- Raw-string parity: PASS on all 4 fixtures (steadfast real xlsx; pathao /
  carrybee / redx as csv→xlsx) after canonicalising trailing `""` keys
  (see Known gap 1 below). Fields, sheet name and all rows match.
- Normalised finance parity: PASS on all 4 fixtures — same provider,
  same `proven` flag, same row counts, and per-row finance fields
  (collected / charges / net / rowClass / rowKind / anomaly) identical
  through the same `detectProvider` + `normalize` pipeline.
- Streaming parity: `streamXlsxWithKuramajs` (batchSize 2, carrybee 34
  rows) yields 17 bounded batches identical to its whole-file parse.
- Known gap 1 — trailing explicit-empty cells: exceljs keeps a `""` key
  when the XML has an explicit empty `<c>` for that column (RedX "Total"
  row, `Comments`); calamine cannot distinguish explicit-empty from
  absent, so the pilot drops it. Finance unaffected
  (`parseMoney('') === parseMoney(undefined) === 0`); verbatim `rawJson`
  key presence differs for such rows.
- Known gap 2 — Excel-serial dates: same instant, different string
  (exceljs `Date.toString()` vs pilot `"YYYY-MM-DD HH:mm:ss"` local).
  `parseDate()` accepts both. No formatted-number gap: `cell.text` does
  not apply number numFmt in either reader, so `String(number)` matches.
- Recommendation: **do NOT swap production parsing yet.** The pilot
  proves finance parity on the fixtures, but (a) the two gaps above need
  a formatting layer + a decision on verbatim-`rawJson` fidelity before
  any swap, and (b) parity was measured on 4 small fixtures only — a
  swap needs large-file / pathological-file soak tests (100k rows,
  many-sheet, zip-bomb, macro) against the pilot first. Keep
  exceljs-hardened for parsing AND for formatted exports.
- Also verified in the pilot run: kuramajs `Workbook.open` + `forEachRow`
  work under Jest/ts-jest in this repo with zero JS dependencies.
