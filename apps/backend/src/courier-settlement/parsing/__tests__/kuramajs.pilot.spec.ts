// ── PILOT ONLY — @kuramajs/excel parity spec ────────────────────────────────
// Measures the pilot reader against the production exceljs-hardened reader.
// NOT a production test: a failure here blocks a production swap, it never
// blocks production parsing. If this spec goes red, the pilot is not ready.
//
// Method: the real courier fixtures are read as xlsx by BOTH readers.
// Pathao / CarryBee / RedX only exist as CSV, so they are converted to xlsx
// in-spec with the hardened writer (string cells, verbatim — the conversion
// itself is covered by the hardened reader reading its own output). Steadfast
// is the real (reconstructed — see __fixtures__/README.md) xlsx fixture.
// Two parity levels are asserted separately:
//   (1) raw-string parity: fields + header-keyed rows deep-equal, and
//   (2) normalised finance parity: both outputs through the same
//       detectProvider + normalize pipeline must give identical provider,
//       proven flag, row counts and per-row finance fields.
// A third case measures the ONE known representation gap (Excel-serial dates)
// and asserts the instants agree even though the strings differ.

import * as fs from 'fs';
import * as path from 'path';
import * as ExcelJS from 'exceljs-hardened';
import Papa from 'papaparse';
import { parseXlsx } from '../xlsx.reader';
import {
  parseXlsxWithKuramajs,
  streamXlsxWithKuramajs,
} from '../pilot/kuramajs.reader';
import { detectProvider } from '../file-detector';
import { normalize } from '../normalizer';
import { parseDate } from '../helpers';
import type { RawRow } from '../types';

const FIX = path.join(__dirname, '..', '__fixtures__');

function load(name: string): Buffer {
  return fs.readFileSync(path.join(FIX, name));
}

/** Convert a CSV fixture to xlsx (string cells, verbatim) for the pilot. */
async function csvToXlsx(csvText: string): Promise<Buffer> {
  const parsed = Papa.parse<string[]>(csvText, {
    header: false,
    skipEmptyLines: false,
    dynamicTyping: false,
  });
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  for (const rec of parsed.data as (string[] | null)[]) {
    if (rec == null) continue;
    // Mirror the CSV reader: blank lines (e.g. RedX's leading blank line)
    // are skipped, not emitted as an empty header row.
    if (rec.every((v) => v == null || String(v).trim() === '')) continue;
    ws.addRow(rec.map((v) => (v == null ? '' : String(v))));
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** Drop trailing ""-valued keys: the documented trailing-empty-cell gap
 * (see the KNOWN GAP test below). exceljs keeps a "" key when the XML has an
 * explicit empty <c> for that column; kuramajs cannot see that distinction
 * and drops it. Everything else — including middle "" keys — is compared. */
function stripTrailingEmpty(row: Record<string, string>): Record<string, string> {
  const entries = Object.entries(row);
  let end = entries.length;
  while (end > 0 && entries[end - 1][1] === '') end--;
  return Object.fromEntries(entries.slice(0, end));
}

function normalizeLikeProduction(fields: string[], rows: RawRow[], filename: string) {
  const detected = detectProvider(fields, true, filename);
  expect(detected.provider).not.toBeNull();
  const invoiceNo = filename.replace(/\.[^.]+$/, '');
  return normalize(detected.provider!, fields, rows, undefined, invoiceNo, {
    reason: detected.reason,
    blankLineCount: 0,
  });
}

describe('PILOT — @kuramajs/excel parity vs exceljs-hardened', () => {
  const cases: Array<{ name: string; filename: string; xlsx: () => Promise<Buffer> }> = [
    {
      name: 'steadfast (real xlsx fixture)',
      filename: 'Steadfast 2026-09-27-payment-SFC-25442616.xlsx',
      xlsx: async () => load('steadfast.xlsx'),
    },
    {
      name: 'pathao (csv → xlsx)',
      filename: 'pathao paid_invoice_2026-09-27.csv',
      xlsx: async () => csvToXlsx(load('pathao.csv').toString('utf8')),
    },
    {
      name: 'carrybee (csv → xlsx)',
      filename: 'carrybee invoice-I110526K3DJ5N.csv',
      xlsx: async () => csvToXlsx(load('carrybee.csv').toString('utf8')),
    },
    {
      name: 'redx (csv → xlsx)',
      filename: 'RedX_966809.csv',
      xlsx: async () => csvToXlsx(load('redx.csv').toString('utf8')),
    },
  ];

  for (const c of cases) {
    describe(c.name, () => {
      it('raw-string parity: fields + rows deep-equal', async () => {
        const buf = await c.xlsx();
        const hardened = await parseXlsx(buf);
        const pilot = parseXlsxWithKuramajs(buf);
        expect(pilot.sheetName).toBe(hardened.sheetName);
        expect(pilot.fields).toEqual(hardened.fields);
        // Canonicalised: trailing "" keys are the documented gap (below).
        expect(pilot.rows.map(stripTrailingEmpty)).toEqual(
          hardened.rows.map(stripTrailingEmpty),
        );
      });

      it('normalised finance parity: same provider/proven/finance', async () => {
        const buf = await c.xlsx();
        const hardened = await parseXlsx(buf);
        const pilot = parseXlsxWithKuramajs(buf);
        const invH = normalizeLikeProduction(hardened.fields, hardened.rows, c.filename);
        const invP = normalizeLikeProduction(pilot.fields, pilot.rows, c.filename);
        expect(invP.meta.provider).toBe(invH.meta.provider);
        expect(invP.meta.proven).toBe(invH.meta.proven);
        expect(invP.meta.rowCount).toBe(invH.meta.rowCount);
        // Same canonicalisation on the verbatim raw payload; every finance /
        // classification field is compared whole.
        const canon = (inv: typeof invH) =>
          inv.rows.map((r) => ({ ...r, raw: stripTrailingEmpty(r.raw as RawRow) }));
        expect(canon(invP)).toEqual(canon(invH));
      });
    });
  }

  it('streaming pilot yields bounded batches identical to its whole-file parse', async () => {
    const buf = await csvToXlsx(load('carrybee.csv').toString('utf8'));
    const whole = parseXlsxWithKuramajs(buf);
    expect(whole.rows.length).toBe(34);
    const seen: RawRow[] = [];
    let batches = 0;
    const { rowCount } = streamXlsxWithKuramajs(
      buf,
      ({ rows }) => {
        expect(rows.length).toBeLessThanOrEqual(2);
        batches += 1;
        seen.push(...rows);
      },
      { batchSize: 2 },
    );
    expect(rowCount).toBe(34);
    expect(batches).toBe(17);
    expect(seen).toEqual(whole.rows);
  });

  it('KNOWN GAP — trailing explicit-empty cell: exceljs keeps the "" key, kuramajs drops it', async () => {
    // RedX "Total" row: the CSV has a trailing quoted "" (Comments column).
    // The hardened writer writes an explicit empty <c> for it, so the
    // hardened reader surfaces "Comments": ""; calamine cannot distinguish
    // an explicit empty cell from an absent one, so the pilot drops it.
    // Finance is unaffected — parseMoney('') === parseMoney(undefined) === 0.
    const buf = await csvToXlsx(load('redx.csv').toString('utf8'));
    const hardened = await parseXlsx(buf);
    const pilot = parseXlsxWithKuramajs(buf);
    const totalH = hardened.rows.find((r) => r['Parcel Id'] === 'Total')!;
    const totalP = pilot.rows.find((r) => r['Parcel Id'] === 'Total')!;
    expect(totalH['Comments']).toBe('');
    expect('Comments' in totalP).toBe(false);
    expect(stripTrailingEmpty(totalH)).toEqual(stripTrailingEmpty(totalP));
  });

  it('KNOWN GAP — Excel-serial dates: strings differ, instants agree', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    ws.addRow(['Created At']);
    const row = ws.addRow([new Date(Date.UTC(2025, 7, 7, 10, 0, 0))]);
    row.getCell(1).numFmt = 'yyyy-mm-dd hh:mm:ss';
    const buf = Buffer.from(await wb.xlsx.writeBuffer());

    const hardened = await parseXlsx(buf);
    const pilot = parseXlsxWithKuramajs(buf);
    const hText = hardened.rows[0]['Created At'];
    const pText = pilot.rows[0]['Created At'];
    // Documented gap: exceljs renders Date.toString(), kuramajs renders
    // "YYYY-MM-DD HH:mm:ss". Same instant, different string — this MUST stay
    // a visible difference until the pilot gains a formatting layer.
    expect(hText).not.toBe(pText);
    expect(parseDate(hText)?.getTime()).toBe(parseDate(pText)?.getTime());
  });
});
