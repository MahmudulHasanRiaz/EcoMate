// ── PILOT ONLY — @kuramajs/excel (Rust/calamine → WASM) reader ─────────────
// NOT wired into any production path. Nothing in this directory is imported
// by invoice-parser.service, the import service, or any controller. It exists
// solely to prove (or disprove) byte-for-byte parity against the production
// exceljs-hardened reader before any production swap is proposed.
// Keep exceljs-hardened for formatted exports regardless of the pilot outcome:
// kuramajs is a READER (its writer cannot reproduce the styled POS export).
//
// Known semantic gaps vs the hardened reader (measured, not assumed):
//  - kuramajs returns TYPED cells (number / boolean / Date / null / string);
//    exceljs returns formatted TEXT (cell.text). This module converts typed
//    cells to strings (see kuramajsCellToString), so parity is measured AFTER
//    that conversion. One representation gap survives conversion and is
//    reported by the pilot spec rather than papered over:
//      (a) numbers: NO GAP — measured 2026-12-08, cell.text does NOT apply a
//          number numFmt ("#,##0.00" still reads "5000"), so String(number)
//          matches exceljs text exactly.
//      (b) dates stored as Excel serials: exceljs text is Date.toString()
//          (e.g. "Thu Aug 07 2025 10:00:00 GMT+0000 ..."), kuramajs yields a
//          Date rendered here as "YYYY-MM-DD HH:mm:ss" local time — same
//          instant, different string. Downstream parseDate() accepts both,
//          so FINANCE parity survives, but raw TEXT parity does not for
//          serial-date cells. The pilot spec measures this case explicitly.
//  - kuramajs evaluates no formulas either (calamine returns cached values),
//    same as exceljs here — not a gap.
//  - Shared strings are held in memory by kuramajs; LazyWorkbook.open(path)
//    is the big-file path (not usable from a Buffer — see README).

import { Workbook } from '@kuramajs/excel';
import type { Cell } from '@kuramajs/excel';
import { RawRow } from '../types';
import { prescanXlsxZip, countXlsxSheets } from '../xlsx.reader';
import {
  MAX_COLUMNS,
  MAX_DATA_ROWS,
  MAX_SHEETS,
} from '../../courier-settlement.constants';
import { ParsedXlsx, XLSX_BATCH_SIZE } from '../xlsx.reader';

export const KURAMAJS_PILOT_VERSION = '0.3.1';

/**
 * Convert one kuramajs typed cell to the string the production reader would
 * have produced via exceljs `cell.text`. See the header comment for the two
 * representation gaps this conversion cannot close (formatted numbers,
 * serial dates).
 */
export function kuramajsCellToString(cell: Cell): string {
  if (cell === null || cell === undefined) return '';
  if (typeof cell === 'string') return cell;
  if (typeof cell === 'number') return String(cell);
  if (typeof cell === 'boolean') return cell ? 'TRUE' : 'FALSE';
  if (cell instanceof Date) {
    const p = (n: number) => String(n).padStart(2, '0');
    return `${cell.getFullYear()}-${p(cell.getMonth() + 1)}-${p(cell.getDate())} ${p(cell.getHours())}:${p(cell.getMinutes())}:${p(cell.getSeconds())}`;
  }
  // { error: string } — surface the error token rather than silently blanking.
  return `#${(cell as { error: string }).error ?? 'ERROR'}`;
}

function rowToRawRow(cells: Cell[], fields: string[]): { row: RawRow; hasValue: boolean } {
  // Trim trailing empty cells: kuramajs pads rows to the sheet width, while
  // exceljs eachCell() stops at the last defined cell — a trailing empty
  // column (e.g. RedX "Comments") must not appear as a "" key in pilot rows.
  const trimmed = trimTrailingEmpty(cells);
  const out: RawRow = {};
  let hasValue = false;
  for (let i = 0; i < trimmed.length; i++) {
    const text = kuramajsCellToString(trimmed[i]);
    if (text.trim() !== '') hasValue = true;
    const header = fields[i + 1] ?? `#${i + 1}`;
    out[header] = text;
  }
  return { row: out, hasValue };
}

/** Drop trailing null/blank cells so a row ends at its last real value. */
function trimTrailingEmpty(cells: Cell[]): Cell[] {
  let end = cells.length;
  while (end > 0 && kuramajsCellToString(cells[end - 1]).trim() === '') end--;
  return cells.slice(0, end);
}

/** Whole-file pilot parse, same shape as production parseXlsx. */
export function parseXlsxWithKuramajs(
  buffer: Buffer,
  opts: { headerRow?: number } = {},
): ParsedXlsx {
  prescanXlsxZip(buffer);
  const sheetCount = countXlsxSheets(buffer);
  if (sheetCount === 0) throw new Error('XLSX (kuramajs pilot): workbook has no worksheets');
  if (sheetCount > MAX_SHEETS) {
    throw new Error(`XLSX (kuramajs pilot): sheet count ${sheetCount} exceeds safety cap ${MAX_SHEETS}`);
  }
  const headerRowIdx = opts.headerRow ?? 1;
  const wb = Workbook.open(new Uint8Array(buffer));
  try {
    const sheets = wb.sheets();
    const sheetName = sheets[0].name;
    const fields: string[] = [];
    const rows: RawRow[] = [];
    let dataCount = 0;
    wb.forEachRow(sheetName, (cells, index) => {
      const rowNumber = index + 1;
      if (rowNumber < headerRowIdx) return;
      if (rowNumber === headerRowIdx) {
        trimTrailingEmpty(cells).forEach((cell, i) => {
          fields[i + 1] = kuramajsCellToString(cell).trim() || `#${i + 1}`;
        });
        if (fields.length > MAX_COLUMNS) {
          throw new Error(
            `XLSX (kuramajs pilot): column count ${fields.length} exceeds safety cap ${MAX_COLUMNS}`,
          );
        }
        return;
      }
      if (fields.length === 0) return;
      const { row, hasValue } = rowToRawRow(cells, fields);
      if (!hasValue) return;
      if (++dataCount > MAX_DATA_ROWS) {
        throw new Error(`XLSX (kuramajs pilot): row count exceeds safety cap ${MAX_DATA_ROWS}`);
      }
      rows.push(row);
    });
    return { fields, rows, sheetName };
  } finally {
    wb.free();
  }
}

/**
 * Streaming pilot parse: rows are delivered to `onBatch` in bounded batches
 * and never accumulated. Returns the header fields, sheet name and row count.
 */
export function streamXlsxWithKuramajs(
  buffer: Buffer,
  onBatch: (batch: { fields: string[]; rows: RawRow[]; sheetName: string }) => void,
  opts: { headerRow?: number; batchSize?: number } = {},
): { fields: string[]; sheetName: string; rowCount: number } {
  prescanXlsxZip(buffer);
  const sheetCount = countXlsxSheets(buffer);
  if (sheetCount === 0) throw new Error('XLSX (kuramajs pilot): workbook has no worksheets');
  if (sheetCount > MAX_SHEETS) {
    throw new Error(`XLSX (kuramajs pilot): sheet count ${sheetCount} exceeds safety cap ${MAX_SHEETS}`);
  }
  const headerRowIdx = opts.headerRow ?? 1;
  const batchSize = opts.batchSize ?? XLSX_BATCH_SIZE;
  const wb = Workbook.open(new Uint8Array(buffer));
  try {
    const sheetName = wb.sheets()[0].name;
    const fields: string[] = [];
    let batch: RawRow[] = [];
    let rowCount = 0;
    const flush = () => {
      if (batch.length > 0) {
        onBatch({ fields, rows: batch, sheetName });
        batch = [];
      }
    };
    wb.forEachRow(sheetName, (cells, index) => {
      const rowNumber = index + 1;
      if (rowNumber < headerRowIdx) return;
      if (rowNumber === headerRowIdx) {
        trimTrailingEmpty(cells).forEach((cell, i) => {
          fields[i + 1] = kuramajsCellToString(cell).trim() || `#${i + 1}`;
        });
        if (fields.length > MAX_COLUMNS) {
          throw new Error(
            `XLSX (kuramajs pilot): column count ${fields.length} exceeds safety cap ${MAX_COLUMNS}`,
          );
        }
        return;
      }
      if (fields.length === 0) return;
      const { row, hasValue } = rowToRawRow(cells, fields);
      if (!hasValue) return;
      if (++rowCount > MAX_DATA_ROWS) {
        throw new Error(`XLSX (kuramajs pilot): row count exceeds safety cap ${MAX_DATA_ROWS}`);
      }
      batch.push(row);
      if (batch.length >= batchSize) flush();
    });
    flush();
    return { fields, sheetName, rowCount };
  } finally {
    wb.free();
  }
}
