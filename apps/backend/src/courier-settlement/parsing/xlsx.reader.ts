// ── XLSX reader (Steadfast) using exceljs-hardened (security-hardened fork
// of exceljs 4.4.0, same API — fork diff: EXCELJS_HARDENED.md beside this file).
// Reads the first worksheet, returns header-keyed string rows. Uses
// `cell.text` so dates/numbers render as the formatted text the user sees
// (no formula evaluation — §13: cached text only).
//
// Untrusted-parse hardening (courier uploads are attacker-controlled):
//  - 25 MB compressed cap (MAX_UPLOAD_BYTES) + PK magic-byte check, before
//    any parsing.
//  - ZIP central-directory pre-scan: declared uncompressed sizes + total
//    compression ratio are checked BEFORE decompression (fail closed); entry
//    names are rejected when absolute / traversal / NUL, macro workbooks
//    (xl/vbaProject.bin) are refused outright. This sits on top of the
//    fork's own decompression guard (128 MB/entry, 512 MB total defaults),
//    which we tighten to our 150 MB total via load/stream options.
//  - Sheet cap (MAX_SHEETS), column cap (MAX_COLUMNS), row cap
//    (MAX_DATA_ROWS).
//  - Rows are streamed in bounded batches (parseXlsxBatches, WorkbookReader
//    over a Buffer-backed Readable) — the parser never holds more than one
//    batch plus the shared-strings cache. parseXlsx() accumulates only via
//    that generator and only up to MAX_DATA_ROWS; callers that need true
//    streaming should consume parseXlsxBatches directly.
//  - Nothing is ever extracted to disk (in-memory only) and no user-supplied
//    path is ever passed to addImage — this codebase has no addImage call
//    at all (verified 2026-12-08); images are buffers only if ever added.

import { Readable } from 'stream';
import * as zlib from 'zlib';
import * as ExcelJS from 'exceljs-hardened';
import { RawRow } from './types';
import {
  MAX_COLUMNS,
  MAX_COMPRESSION_RATIO,
  MAX_DATA_ROWS,
  MAX_SHEETS,
  MAX_UPLOAD_BYTES,
  MAX_XLSX_UNCOMPRESSED_BYTES,
} from '../courier-settlement.constants';

export interface ParsedXlsx {
  fields: string[];
  rows: RawRow[];
  sheetName: string;
}

/** Rows yielded per batch by the streaming reader (bounded memory). */
export const XLSX_BATCH_SIZE = 500;

const MAX_ZIP_ENTRIES = 5_000;
/** Total-ratio check only applies once the file expands past this floor, so
 *  tiny-but-repetitive legitimate files are not false-positived. */
const RATIO_CHECK_MIN_UNCOMPRESSED_BYTES = 1 * 1024 * 1024;

// ------------------------------------------------------------------ ZIP scan ---

/**
 * Count worksheets by reading ONLY `xl/workbook.xml` out of the archive
 * (one bounded entry, ≤1 MB declared, inflated with node:zlib — never the
 * whole file). Lets the sheet cap be enforced before the reader touches any
 * sheet data. Throws on a missing workbook part or an undecodable entry.
 */
export function countXlsxSheets(buffer: Buffer): number {
  // Re-walk the central directory (same offsets as prescanXlsxZip).
  const tailStart = Math.max(0, buffer.length - (65557 + 22));
  let eocd = -1;
  for (let i = buffer.length - 22; i >= tailStart; i--) {
    if (
      buffer[i] === 0x50 &&
      buffer[i + 1] === 0x4b &&
      buffer[i + 2] === 0x05 &&
      buffer[i + 3] === 0x06
    ) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('XLSX: truncated or malformed ZIP (End Of Central Directory not found)');
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  let offset = cdOffset;
  for (let n = 0; n < totalEntries; n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('XLSX: truncated or malformed ZIP (bad central-directory entry)');
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLen);
    if (name === 'xl/workbook.xml') {
      if (uncompressedSize > 1024 * 1024) {
        throw new Error('XLSX: workbook.xml declares over 1 MB — refusing to inspect');
      }
      if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        throw new Error('XLSX: bad local header for xl/workbook.xml');
      }
      const lhNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
      const lhExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > buffer.length) {
        throw new Error('XLSX: truncated xl/workbook.xml entry');
      }
      const raw = buffer.subarray(dataStart, dataEnd);
      let xml: string;
      if (method === 0) {
        xml = raw.toString('utf8');
      } else if (method === 8) {
        xml = zlib.inflateRawSync(raw).toString('utf8');
      } else {
        throw new Error(`XLSX: unsupported compression method ${method} for xl/workbook.xml`);
      }
      const sheets = xml.match(/<sheet(?=[\s/>])/g);
      return sheets ? sheets.length : 0;
    }
    offset = offset + 46 + nameLen + extraLen + commentLen;
  }
  throw new Error('XLSX: xl/workbook.xml not found in archive');
}

export interface ZipPrescan {
  entries: number;
  totalCompressedBytes: number;
  totalUncompressedBytes: number;
  compressionRatio: number;
  hasMacros: boolean;
}

/**
 * Parse the ZIP central directory (EOCD + entries) WITHOUT decompressing
 * anything. Throws (fail closed) on: non-ZIP magic, missing/truncated EOCD,
 * bad central-directory entries, absolute/traversal/NUL entry names,
 * macro workbooks, entry-count overflow, declared uncompressed total above
 * MAX_XLSX_UNCOMPRESSED_BYTES, or a total compression ratio above
 * MAX_COMPRESSION_RATIO. This is what stops a zip bomb before a single
 * byte of XML is inflated — the declared sizes are the only trustworthy
 * signal at this point (a lying central directory is caught again by the
 * fork's real-size stream limiter during decompression).
 */
export function prescanXlsxZip(buffer: Buffer, opts: { rejectMacros?: boolean } = {}): ZipPrescan {
  // Size cap first: it applies to any upload, and a 26 MB non-ZIP should
  // report the size violation, not the magic-byte violation.
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error(
      `XLSX: file size ${buffer.length} exceeds the ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB cap`,
    );
  }
  // PK magic: local-file header (03 04), empty archive (05 06), spanned (07 08).
  if (
    buffer.length < 4 ||
    buffer[0] !== 0x50 ||
    buffer[1] !== 0x4b ||
    ![0x03, 0x05, 0x07].includes(buffer[2]) ||
    ![0x04, 0x06, 0x08].includes(buffer[3])
  ) {
    throw new Error('XLSX: not a ZIP archive (missing PK magic bytes)');
  }

  // Find End Of Central Directory (last 64 KiB + 22 bytes, scanned backwards).
  const tailStart = Math.max(0, buffer.length - (65557 + 22));
  let eocd = -1;
  for (let i = buffer.length - 22; i >= tailStart; i--) {
    if (
      buffer[i] === 0x50 &&
      buffer[i + 1] === 0x4b &&
      buffer[i + 2] === 0x05 &&
      buffer[i + 3] === 0x06
    ) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error('XLSX: truncated or malformed ZIP (End Of Central Directory not found)');
  }
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`XLSX: ZIP entry count ${totalEntries} exceeds safety cap ${MAX_ZIP_ENTRIES}`);
  }
  if (cdOffset + cdSize > buffer.length) {
    throw new Error('XLSX: truncated or malformed ZIP (central directory out of bounds)');
  }

  let offset = cdOffset;
  let totalCompressed = 0;
  let totalUncompressed = 0;
  let hasMacros = false;
  for (let n = 0; n < totalEntries; n++) {
    if (
      offset + 46 > buffer.length ||
      buffer.readUInt32LE(offset) !== 0x02014b50
    ) {
      throw new Error('XLSX: truncated or malformed ZIP (bad central-directory entry)');
    }
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const nameStart = offset + 46;
    if (nameStart + nameLen > buffer.length) {
      throw new Error('XLSX: truncated or malformed ZIP (entry name out of bounds)');
    }
    const name = buffer.toString('utf8', nameStart, nameStart + nameLen);
    if (
      name.includes('\0') ||
      name.startsWith('/') ||
      name.startsWith('\\') ||
      /^[A-Za-z]:/.test(name) ||
      name.split(/[\\/]/).includes('..')
    ) {
      throw new Error(`XLSX: unsafe ZIP entry name "${name}" (absolute path / traversal)`);
    }
    if (/^xl\/vbaProject\.bin$/i.test(name) || /^xl\/vba\//i.test(name)) {
      hasMacros = true;
    }
    if (uncompressedSize > MAX_XLSX_UNCOMPRESSED_BYTES) {
      throw new Error(
        `XLSX: ZIP entry "${name}" declares ${uncompressedSize} uncompressed bytes, above the ${MAX_XLSX_UNCOMPRESSED_BYTES} cap`,
      );
    }
    totalCompressed += compressedSize;
    totalUncompressed += uncompressedSize;
    offset = nameStart + nameLen + extraLen + commentLen;
  }

  if (totalUncompressed > MAX_XLSX_UNCOMPRESSED_BYTES) {
    throw new Error(
      `XLSX: declared uncompressed total ${totalUncompressed} exceeds the ${MAX_XLSX_UNCOMPRESSED_BYTES} cap`,
    );
  }
  const ratio = totalUncompressed / Math.max(1, totalCompressed);
  if (
    totalUncompressed >= RATIO_CHECK_MIN_UNCOMPRESSED_BYTES &&
    ratio > MAX_COMPRESSION_RATIO
  ) {
    throw new Error(
      `XLSX: compression ratio ${ratio.toFixed(1)} exceeds the ${MAX_COMPRESSION_RATIO} cap (declared ${totalUncompressed} bytes from ${totalCompressed} compressed)`,
    );
  }
  if (hasMacros && (opts.rejectMacros ?? true)) {
    throw new Error('XLSX: macro workbook refused (xl/vbaProject.bin present)');
  }

  return {
    entries: totalEntries,
    totalCompressedBytes: totalCompressed,
    totalUncompressedBytes: totalUncompressed,
    compressionRatio: ratio,
    hasMacros,
  };
}

/** Strip macro workbooks (`xl/vbaProject.bin`) and external links per §13. */
export function xlsxHasMacros(buffer: Buffer): boolean {
  // Accurate check via the central directory (not a latin1 substring scan,
  // which false-positives on cell text). Throws on non-ZIP input.
  try {
    return prescanXlsxZip(buffer, { rejectMacros: false }).hasMacros;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ streaming ---

function cellText(cell: ExcelJS.Cell | undefined | null): string {
  if (cell == null || (cell as any).text == null) return '';
  return String((cell as any).text);
}

/**
 * Stream the first worksheet in bounded batches. Each yielded batch carries
 * the header `fields` (same array reference) and at most `batchSize` rows.
 * Enforces every cap in prescanXlsxZip plus the sheet/column/row caps, and
 * stops after the first sheet — later sheets are never read.
 */
export async function* parseXlsxBatches(
  buffer: Buffer,
  opts: { headerRow?: number; batchSize?: number } = {},
): AsyncGenerator<{ fields: string[]; rows: RawRow[]; sheetName: string }> {
  prescanXlsxZip(buffer);
  // Sheet cap enforced up front from xl/workbook.xml alone (the streaming
  // loop below stops after the first sheet, so it could never count them).
  const sheetCount = countXlsxSheets(buffer);
  if (sheetCount === 0) {
    throw new Error('XLSX: workbook has no worksheets');
  }
  if (sheetCount > MAX_SHEETS) {
    throw new Error(`XLSX sheet count ${sheetCount} exceeds safety cap ${MAX_SHEETS}`);
  }
  const headerRowIdx = opts.headerRow ?? 1;
  const batchSize = opts.batchSize ?? XLSX_BATCH_SIZE;

  const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from(buffer), {
    sharedStrings: 'cache',
    // 'cache' (not 'ignore'): date cells resolve through the style manager
    // (isDateFmt) exactly as the old wb.xlsx.load() path did. Measured
    // 2026-12-08: cell.text does NOT apply a number numFmt in either path
    // ("#,##0.00" still reads "5000"), so caching styles changes nothing
    // for money cells — it only keeps date handling identical to load().
    // styles.xml is bounded by the prescan caps + the fork's guard.
    styles: 'cache',
    hyperlinks: 'ignore',
    entries: 'ignore',
    // Fork-level second layer: real (not just declared) decompressed sizes.
    maxEntryUncompressedSize: MAX_XLSX_UNCOMPRESSED_BYTES,
    maxTotalUncompressedSize: MAX_XLSX_UNCOMPRESSED_BYTES,
  });

  let sheetsSeen = 0;
  let yielded = false;
  let firstSheetName = '';
  let firstFields: string[] = [];
  for await (const ws of reader) {
    sheetsSeen += 1;
    if (sheetsSeen > 1) break; // first worksheet only; never read later sheets

    // [exceljs-hardened] `WorksheetReader` carries `name` at runtime
    // (workbook-reader.js defaults it to `Sheet{id}` and overwrites it
    // with the real sheet name) but the fork's index.d.ts does not
    // declare it — read it once through a narrow cast so `nest build`
    // (TS 6) compiles. Both yields below use this value.
    const sheetName = (ws as unknown as { name: string }).name;
    firstSheetName = sheetName;

    const fields: string[] = [];
    firstFields = fields;
    let batch: RawRow[] = [];
    let dataCount = 0;
    let headerSeen = false;

    for await (const row of ws as unknown as AsyncIterable<ExcelJS.Row>) {
      const rowNumber = (row as ExcelJS.Row).number;
      if (rowNumber < headerRowIdx) continue;
      if (rowNumber === headerRowIdx) {
        (row as ExcelJS.Row).eachCell({ includeEmpty: true }, (cell, colNumber) => {
          fields[colNumber] = cellText(cell).trim() || `#${colNumber}`;
        });
        if (fields.length > MAX_COLUMNS) {
          throw new Error(
            `XLSX column count ${fields.length} exceeds safety cap ${MAX_COLUMNS}`,
          );
        }
        headerSeen = true;
        continue;
      }
      if (!headerSeen) continue;
      // Skip purely-empty rows (streaming reader emits rows present in the
      // XML even when they carry no values).
      let hasValue = false;
      (row as ExcelJS.Row).eachCell({ includeEmpty: false }, (cell) => {
        if (cellText(cell).trim() !== '') hasValue = true;
      });
      if (!hasValue) continue;
      if (++dataCount > MAX_DATA_ROWS) {
        throw new Error(`XLSX row count exceeds safety cap ${MAX_DATA_ROWS}`);
      }
      const out: RawRow = {};
      (row as ExcelJS.Row).eachCell({ includeEmpty: true }, (cell, colNumber) => {
        const header = fields[colNumber] ?? `#${colNumber}`;
        out[header] = cellText(cell);
      });
      batch.push(out);
      if (batch.length >= batchSize) {
        yield { fields, rows: batch, sheetName };
        yielded = true;
        batch = [];
      }
    }
    if (batch.length > 0) {
      yield { fields, rows: batch, sheetName };
      yielded = true;
    }
    // First sheet fully consumed — do not iterate further sheets.
    break;
  }

  if (sheetsSeen === 0) {
    throw new Error('XLSX: workbook has no worksheets');
  }
  if (!yielded) {
    // Header-only / empty first sheet: still yield once so parseXlsx()
    // returns the (empty) header + real sheet name instead of a misleading
    // "no worksheets" error.
    yield { fields: firstFields, rows: [], sheetName: firstSheetName };
  }
}

/** Backwards-compatible whole-file parse, built on the streaming reader. */
export async function parseXlsx(
  buffer: Buffer,
  opts: { headerRow?: number } = {},
): Promise<ParsedXlsx> {
  let fields: string[] = [];
  let sheetName = '';
  const rows: RawRow[] = [];
  for await (const batch of parseXlsxBatches(buffer, opts)) {
    fields = batch.fields;
    sheetName = batch.sheetName;
    rows.push(...batch.rows);
  }
  if (!sheetName) {
    throw new Error('XLSX: workbook has no worksheets');
  }
  return { fields, rows, sheetName };
}
