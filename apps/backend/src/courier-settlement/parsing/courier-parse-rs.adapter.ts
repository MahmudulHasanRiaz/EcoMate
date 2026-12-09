/**
 * Rust streaming-parser adapter — NestJS side of
 * `apps/courier-settlement-parse` (Round 5, courier settlement
 * import). Mirrors the analytics-compute adapter pattern:
 *
 * - The Node parser (`parseInvoiceFileNode`) stays authoritative.
 *   The Rust engine runs only when `COURIER_PARSE_RUST=1` (or
 *   `true`) AND a native binding loads; any native failure —
 *   missing artifact, wrong platform, parse error, unsupported
 *   provider — falls back to Node, so today's behaviour and error
 *   surface (including `FileTypeUnsupportedError`) are reproduced
 *   exactly whenever Rust cannot prove it did the same job.
 * - `COURIER_PARSE_RUST_PARITY=1` is the rollout shadow mode: both
 *   engines parse, Node's result is returned, and any mismatch is
 *   logged. Flip parity on staging first, then the flag.
 * - Coarse-grained call: whole file bytes + one meta JSON in,
 *   `ParsedInvoice` JSON out, as an napi-rs AsyncTask on the libuv
 *   worker pool — never blocking the event loop, never per-row.
 * - Wire encodings reversed here: non-finite money crosses as
 *   `{"$num":"NaN"|"Infinity"|"-Infinity"}` (JSON has no NaN; a
 *   garbage cell must stay NaN, never become null/0), dates cross
 *   as ISO strings and revive into `Date`, and the xlsx sparse
 *   header slot 0 crosses as `null` and revives to `undefined`
 *   (matching the JS array the Node reader builds).
 * - The Node process timezone offset crosses in the meta so Rust
 *   reproduces JS local-time `new Date(...)` parsing for naive
 *   date-times (Pathao/Steadfast `Created_Date` shapes).
 *
 * Known representation gaps vs Node (finance parity exact, verbatim
 * `raw` differs — see the crate README): xlsx serial dates render
 * as ISO-8601 UTC instead of `Date.toString()` text (same instant),
 * and an explicit-empty trailing xlsx cell may lack its `""` key.
 * Both are why the flag defaults off until Boss flips it knowingly.
 *
 * The JS fallback is injected (`createCourierParseEngine(nodeParse)`)
 * rather than imported, so there is no service → adapter → service
 * runtime cycle (same reason as the analytics adapter).
 */

import type { ParseAlias, ParseInput } from './invoice-parser.service';
import type { ParsedInvoice } from './types';

/** Structural shape of the napi-rs binding. napi-rs exports the
 * Rust `parse_invoice_async` as camelCase `parseInvoiceAsync` in JS. */
export interface CourierParseNative {
  parseInvoiceAsync(bytes: Buffer, metaJson: string): Promise<string>;
  parseInvoiceSync(bytes: Buffer, metaJson: string): string;
}

export type CourierParseMode = 'node' | 'rust' | 'parity';

export interface CourierParseEngine {
  parse(input: ParseInput): Promise<ParsedInvoice>;
  mode(): CourierParseMode;
  /** Engine that produced the last returned result. */
  lastEngine(): 'rust-native' | 'node-fallback';
  /** True once a native binding has loaded successfully. */
  isNative(): boolean;
}

type NodeParse = (input: ParseInput) => Promise<ParsedInvoice>;

function flagOn(value: string | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true';
}

export function courierParseMode(env: NodeJS.ProcessEnv = process.env): CourierParseMode {
  if (flagOn(env.COURIER_PARSE_RUST_PARITY)) return 'parity';
  if (flagOn(env.COURIER_PARSE_RUST)) return 'rust';
  return 'node';
}

// ---------------------------------------------------------------------------
// Wire conversion
// ---------------------------------------------------------------------------

export function parseMetaToNativeJson(input: ParseInput): string {
  return JSON.stringify({
    filename: input.filename,
    mimeType: input.mimeType ?? null,
    aliases: (input.aliases ?? []).map((a: ParseAlias) => ({
      courier: a.courier,
      sourceHeader: a.sourceHeader,
      field: a.field,
      active: a.active ?? null,
    })),
    // Minutes east of UTC for JS local-time date parsing.
    tzOffsetMinutes: -new Date().getTimezoneOffset(),
  });
}

/** Revive the Rust `ParsedInvoice` JSON into the TS shape. */
export function nativeJsonToParsedInvoice(json: string): ParsedInvoice {
  const parsed = JSON.parse(json) as any;
  const reviveNum = (v: unknown): unknown => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const tag = (v as Record<string, unknown>)['$num'];
      if (tag === 'NaN') return NaN;
      if (tag === 'Infinity') return Infinity;
      if (tag === '-Infinity') return -Infinity;
    }
    return v;
  };
  const reviveDate = (v: unknown): Date | undefined =>
    typeof v === 'string' ? new Date(v) : undefined;

  const meta = parsed.meta ?? {};
  meta.invoiceDate = reviveDate(meta.invoiceDate);
  if (Array.isArray(meta.rawHeaders)) {
    // Sparse slot 0 (xlsx 1-based columns): null → undefined, as in JS.
    meta.rawHeaders = meta.rawHeaders.map((h: unknown) => (h === null ? undefined : h));
  }
  if (meta.rawTotals && typeof meta.rawTotals === 'object') {
    for (const k of Object.keys(meta.rawTotals)) {
      meta.rawTotals[k] = reviveNum(meta.rawTotals[k]);
    }
  }
  for (const row of parsed.rows ?? []) {
    for (const key of [
      'collected',
      'collectable',
      'charges',
      'net',
      'effectiveCollected',
      'effectiveCharges',
      'effectiveNet',
    ]) {
      if (key in row) row[key] = reviveNum(row[key]);
    }
    if (row.anomaly) {
      row.anomaly.residual = reviveNum(row.anomaly.residual);
      row.anomaly.arithmeticDelta = reviveNum(row.anomaly.arithmeticDelta);
    }
    for (const c of row.chargeComponents ?? []) c.value = reviveNum(c.value);
    row.invoiceDate = reviveDate(row.invoiceDate);
  }
  return parsed as ParsedInvoice;
}

// ---------------------------------------------------------------------------
// Native loading (lazy, cached, never fatal)
// ---------------------------------------------------------------------------

let nativeBinding: CourierParseNative | null | undefined;
let nativeLoadWarned = false;

function tryRequire(
  path: string,
): { binding: CourierParseNative } | { error: string } {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const mod = require(path);
    const candidate = (mod as any)?.default ?? mod;
    if (candidate && typeof candidate.parseInvoiceAsync === 'function') {
      return { binding: candidate as CourierParseNative };
    }
    return { error: 'module loaded but parseInvoiceAsync export missing' };
  } catch (err) {
    // Reason only (error code + first message line): paths, never secrets.
    const e = err as NodeJS.ErrnoException;
    const firstLine = (e?.message ?? String(err)).split('\n')[0].slice(0, 200);
    return { error: e?.code ? `${e.code}: ${firstLine}` : firstLine };
  }
}

function loadNative(): CourierParseNative | null {
  if (nativeBinding !== undefined) return nativeBinding;
  const candidates: string[] = [];
  if (process.env.COURIER_PARSE_NATIVE_PATH) {
    candidates.push(process.env.COURIER_PARSE_NATIVE_PATH);
  }
  candidates.push(
    '@ecomate/courier-settlement-parse',
    // Crate-local build output (`napi build --release` in
    // apps/courier-settlement-parse), relative to the compiled
    // backend (dist/courier-settlement/parsing → apps/).
    '../../../courier-settlement-parse/courier-settlement-parse.node',
    '../../../courier-settlement-parse/courier-settlement-parse.linux-x64-gnu.node',
    // Baked into the backend image by the Dockerfile courier-native
    // stage at /app/courier-settlement-parse/courier-settlement-parse.node
    // (also set as COURIER_PARSE_NATIVE_PATH there); the relative
    // candidate above resolves to that same path from
    // dist/courier-settlement/parsing.
    '../../../courier-settlement-parse/courier-settlement-parse.linux-x64-musl.node',
  );
  const failures: string[] = [];
  for (const candidate of candidates) {
    const result = tryRequire(candidate);
    if ('error' in result) {
      failures.push(`${candidate} (${result.error})`);
      continue;
    }
    nativeBinding = result.binding;
    // One info line at first load: a flag/parity flip must be
    // provable from the log (vs silently on Node fallback).
    // eslint-disable-next-line no-console
    console.log(
      `[courier-parse] native Rust binding loaded (${candidate}); COURIER_PARSE_RUST serving via Rust, Node fallback retained.`,
    );
    return result.binding;
  }
  nativeBinding = null;
  if (!nativeLoadWarned) {
    nativeLoadWarned = true;
    // eslint-disable-next-line no-console
    console.warn(
      '[courier-parse] native binding NOT loaded; using Node parser fallback. ' +
        `Tried: ${failures.join('; ')}. ` +
        'Build it with `cargo build --release --features napi` in apps/courier-settlement-parse, or set COURIER_PARSE_NATIVE_PATH.',
    );
  }
  return null;
}

/** Test/ops seam: forget the cached load decision (next call re-probes). */
export function resetCourierParseNativeCacheForTests(): void {
  nativeBinding = undefined;
  nativeLoadWarned = false;
}

// ---------------------------------------------------------------------------
// Engine factory (fallback + native loader injected for tests)
// ---------------------------------------------------------------------------

export function createCourierParseEngine(
  nodeParse: NodeParse,
  opts: {
    mode?: () => CourierParseMode;
    loadNative?: () => CourierParseNative | null;
    log?: (message: string) => void;
  } = {},
): CourierParseEngine {
  const mode = opts.mode ?? (() => courierParseMode());
  const load = opts.loadNative ?? loadNative;
  const log =
    opts.log ??
    // eslint-disable-next-line no-console
    ((message: string) => console.warn(message));
  let last: 'rust-native' | 'node-fallback' = 'node-fallback';

  async function parseNative(
    native: CourierParseNative,
    input: ParseInput,
  ): Promise<ParsedInvoice> {
    const json = await native.parseInvoiceAsync(
      input.buffer,
      parseMetaToNativeJson(input),
    );
    return nativeJsonToParsedInvoice(json);
  }

  return {
    async parse(input: ParseInput): Promise<ParsedInvoice> {
      const currentMode = mode();
      if (currentMode === 'node') {
        last = 'node-fallback';
        return nodeParse(input);
      }
      const native = load();
      if (!native) {
        last = 'node-fallback';
        return nodeParse(input);
      }
      if (currentMode === 'parity') {
        // Shadow: Node result is returned; Rust is only compared.
        // The error surface is compared too: a soak that only sees
        // successful parses would miss Rust accepting a file Node
        // refuses (or refusing with a different message) — exactly
        // the fail-closed branches that must not drift.
        last = 'node-fallback';
        let nodeResult: ParsedInvoice;
        try {
          nodeResult = await nodeParse(input);
        } catch (nodeErr) {
          const nodeMsg =
            nodeErr instanceof Error ? nodeErr.message : String(nodeErr);
          try {
            await parseNative(native, input);
            log(
              `[courier-parse] parity mismatch for "${input.filename}": ` +
                `Node threw "${nodeMsg}" but Rust parsed successfully`,
            );
          } catch (rustErr) {
            const rustMsg =
              rustErr instanceof Error ? rustErr.message : String(rustErr);
            if (rustMsg !== nodeMsg) {
              log(
                `[courier-parse] parity mismatch for "${input.filename}": ` +
                  `Node threw "${nodeMsg}" but Rust threw "${rustMsg}"`,
              );
            }
          }
          throw nodeErr;
        }
        try {
          const rustResult = await parseNative(native, input);
          const mismatches = compareParsedInvoices(nodeResult, rustResult);
          if (mismatches.length > 0) {
            log(
              `[courier-parse] parity mismatch for "${input.filename}" ` +
                `(${mismatches.length}): ${mismatches.slice(0, 10).join('; ')}`,
            );
          }
        } catch (err) {
          log(
            `[courier-parse] parity native parse failed for "${input.filename}", ` +
              `Node result stands: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        return nodeResult;
      }
      // rust mode: native first, Node fallback on any failure so the
      // error surface (unsupported provider, zip-bomb refusal, …)
      // is exactly today's.
      try {
        const result = await parseNative(native, input);
        last = 'rust-native';
        return result;
      } catch (err) {
        log(
          `[courier-parse] native parse failed for "${input.filename}", ` +
            `falling back to Node: ${err instanceof Error ? err.message : String(err)}`,
        );
        last = 'node-fallback';
        return nodeParse(input);
      }
    },
    mode,
    lastEngine: () => last,
    isNative: () => load() !== null,
  };
}

// ---------------------------------------------------------------------------
// Parity comparison (rollout helper, not the hot path)
// ---------------------------------------------------------------------------

/**
 * Compare two `ParsedInvoice`s field-by-field. Numbers compare
 * exactly (NaN equals NaN — both engines must fail closed the same
 * way), dates by instant, `undefined` equals missing/`null` (JSON
 * round-trip), and object key order is ignored. Returns
 * human-readable mismatches (empty = identical). The two documented
 * raw-representation gaps (xlsx serial-date text, explicit-empty
 * trailing cell) WILL show up here as `raw.*` mismatches on xlsx
 * files with those shapes — that is the point of shadow mode:
 * measure them on real files before flipping the flag.
 */
export function compareParsedInvoices(a: unknown, b: unknown): string[] {
  const mismatches: string[] = [];
  const walk = (x: unknown, y: unknown, path: string): void => {
    if (x instanceof Date || y instanceof Date) {
      const xt = x instanceof Date ? x.getTime() : NaN;
      const yt = y instanceof Date ? y.getTime() : NaN;
      if (!(xt === yt || (Number.isNaN(xt) && Number.isNaN(yt)))) {
        mismatches.push(`${path}: date ${String(x)} vs ${String(y)}`);
      }
      return;
    }
    if (typeof x === 'number' && typeof y === 'number') {
      if (!(x === y || (Number.isNaN(x) && Number.isNaN(y)))) {
        mismatches.push(`${path}: ${x} vs ${y}`);
      }
      return;
    }
    const xMissing = x === undefined || x === null;
    const yMissing = y === undefined || y === null;
    if (xMissing || yMissing) {
      if (xMissing !== yMissing) {
        mismatches.push(`${path}: ${String(x)} vs ${String(y)}`);
      }
      return;
    }
    if (Array.isArray(x) || Array.isArray(y)) {
      if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) {
        mismatches.push(`${path}: array shape differs`);
        return;
      }
      x.forEach((v, i) => walk(v, y[i], `${path}[${i}]`));
      return;
    }
    if (typeof x === 'object' && typeof y === 'object') {
      const xo = x as Record<string, unknown>;
      const yo = y as Record<string, unknown>;
      for (const key of new Set([...Object.keys(xo), ...Object.keys(yo)])) {
        walk(xo[key], yo[key], path ? `${path}.${key}` : key);
      }
      return;
    }
    if (x !== y) {
      mismatches.push(`${path}: ${String(x)} vs ${String(y)}`);
    }
  };
  walk(a, b, '');
  return mismatches;
}
