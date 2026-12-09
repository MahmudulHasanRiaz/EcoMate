/**
 * Rust media-compute adapter — NestJS side of `apps/media-compute`
 * (Round 6 media pipeline).
 *
 * Behind `MEDIA_COMPUTE_RUST=1`: when the flag is off (the default)
 * every call runs the existing JS implementation and the native
 * binding is never even probed, so behaviour is byte-identical to
 * before this slice. When the flag is on and a native `.node` binding
 * loads, batch work (ingest fingerprint, signed-URL minting, manifest
 * classification) runs in Rust as napi-rs AsyncTasks off the event
 * loop; any native failure falls back to JS for that call. A correct
 * result from JS always beats a failed upload/push/backfill.
 *
 * What Rust does here — and does not:
 * - Ingest fingerprint: magic-bytes validation + SHA-256 dedup hash.
 *   The TS hash is synchronous for up to 25 MB on the event loop; the
 *   Rust path moves it to the libuv pool (owned buffer copy, napi-rs
 *   v3 guidance — the JS Buffer backing store is shared/mutable).
 * - Signed-URL batch minting for push-media (one call per product
 *   image set instead of one HMAC per image). Single verify stays TS.
 * - Derivative-manifest classification for backfill pages.
 * - NOT codecs: sharp/libvips remains the only encoder (derivatives,
 *   EXIF strip). No Rust queue worker — BullMQ + sharp stays.
 *
 * Parity guards: a native magic-bytes rejection is confirmed with the
 * JS validator before throwing, so a Rust false-negative can never
 * reject a file JS would accept (invalid files are rare; the confirm
 * costs nothing on the happy path). The thrown error is the identical
 * `BadRequestException` message `validateMagicBytes` produces.
 *
 * Loading candidates mirror the analytics-compute adapter:
 * `MEDIA_COMPUTE_NATIVE_PATH`, `@ecomate/media-compute`, then local
 * `.node` build outputs. The `.node` is baked into the backend image
 * by the Dockerfile media-native musl stage (flag stays OFF until
 * Boss flips it); with the flag on, the first probe logs one line —
 * loaded (candidate) or JS fallback (every candidate's failure
 * reason) — so a flip is provable from the log.
 */

import { createHash } from 'crypto';
import { validateMagicBytes } from '../common/utils/file-validation';
import { signLocalMediaUrl } from '../storage/storage-keys';
import {
  manifestHasUsableDerivative,
  manifestMissingAvif,
} from './media-queue/derivatives';

/** Structural shape of the napi-rs binding (`#[napi]` exports). */
export interface MediaComputeNative {
  fingerprintBatchAsync(buffers: Buffer[], mimes: string[]): Promise<string>;
  signBatchAsync(
    keys: string[],
    expiresInSeconds: number,
    secret: string,
    nowMs: number,
  ): Promise<string>;
  classifyManifestsAsync(manifests: Array<string | null>): Promise<string>;
  verifySignatureSync(
    key: string,
    exp: string,
    sig: string,
    secret: string,
    nowMs: number,
  ): boolean;
  fingerprintBatchSync(buffers: Buffer[], mimes: string[]): string;
}

export interface IngestFingerprint {
  sha256: string;
  size: number;
  magicValid: boolean;
  duplicateOf: number | null;
}

export interface SignBatchEntry {
  ok: boolean;
  url?: string;
  error?: string;
}

export interface ManifestClass {
  hasUsableDerivative: boolean;
  missingAvif: boolean;
}

export function mediaComputeRustEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env['MEDIA_COMPUTE_RUST'] === '1';
}

let nativeBinding: MediaComputeNative | null | undefined;
let nativeLoadWarned = false;
let lastEngineUsed: 'rust-native' | 'js-fallback' = 'js-fallback';

function tryRequire(
  path: string,
): { binding: MediaComputeNative } | { error: string } {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(path);
    const candidate = (mod as any)?.default ?? mod;
    if (
      candidate &&
      typeof candidate.fingerprintBatchAsync === 'function' &&
      typeof candidate.signBatchAsync === 'function' &&
      typeof candidate.classifyManifestsAsync === 'function'
    ) {
      return { binding: candidate as MediaComputeNative };
    }
    return { error: 'module loaded but napi exports missing' };
  } catch (err) {
    // Reason only (error code + first message line): paths, never secrets.
    const e = err as NodeJS.ErrnoException;
    const firstLine = (e?.message ?? String(err)).split('\n')[0].slice(0, 200);
    return { error: e?.code ? `${e.code}: ${firstLine}` : firstLine };
  }
}

function loadNative(): MediaComputeNative | null {
  if (!mediaComputeRustEnabled()) return null;
  if (nativeBinding !== undefined) return nativeBinding;
  const candidates: string[] = [];
  if (process.env.MEDIA_COMPUTE_NATIVE_PATH) {
    candidates.push(process.env.MEDIA_COMPUTE_NATIVE_PATH);
  }
  candidates.push(
    '@ecomate/media-compute',
    // Crate-local build output (`napi build --release` in
    // apps/media-compute), from source and compiled layouts.
    '../../../media-compute/media-compute.node',
    '../../../media-compute/media-compute.linux-x64-gnu.node',
    // Baked into the backend image by the Dockerfile media-native
    // stage at /app/media-compute/media-compute.node (also set as
    // MEDIA_COMPUTE_NATIVE_PATH there); from dist/media -> /app.
    '../../media-compute/media-compute.node',
    '../../media-compute/media-compute.linux-x64-musl.node',
    // Runner image layout: /app/media-compute.node next to dist/.
    '../../../media-compute.node',
  );
  const failures: string[] = [];
  for (const candidate of candidates) {
    const result = tryRequire(candidate);
    if ('error' in result) {
      failures.push(`${candidate} (${result.error})`);
      continue;
    }
    nativeBinding = result.binding;
    // One info line at first load: a flag flip must be provable from
    // the log (vs silently on JS fallback).
    // eslint-disable-next-line no-console
    console.log(
      `[media-compute] native Rust binding loaded (${candidate}); MEDIA_COMPUTE_RUST=1 serving via Rust, JS fallback retained.`,
    );
    return result.binding;
  }
  nativeBinding = null;
  if (!nativeLoadWarned) {
    nativeLoadWarned = true;
    // eslint-disable-next-line no-console
    console.warn(
      '[media-compute] MEDIA_COMPUTE_RUST=1 but native binding NOT loaded; ' +
        `using JS media compute fallback. Tried: ${failures.join('; ')}. ` +
        'Build it with `cargo build --release --features napi` ' +
        'in apps/media-compute, or set MEDIA_COMPUTE_NATIVE_PATH.',
    );
  }
  return null;
}

/** Test/ops seam: forget the cached load decision (next call re-probes). */
export function resetMediaComputeNativeCacheForTests(): void {
  nativeBinding = undefined;
  nativeLoadWarned = false;
  lastEngineUsed = 'js-fallback';
}

/** Test seam: inject a fake native binding (or null to force JS). */
export function __setMediaComputeNativeForTests(
  native: MediaComputeNative | null,
): void {
  nativeBinding = native;
}

export function mediaComputeLastEngine(): 'rust-native' | 'js-fallback' {
  return lastEngineUsed;
}

function warnNativeFailure(what: string, err: unknown): void {
  // eslint-disable-next-line no-console
  console.warn(
    `[media-compute] native ${what} failed, falling back to JS:`,
    err instanceof Error ? err.message : String(err),
  );
}

// ---------------------------------------------------------------------------
// Ingest fingerprint (magic-bytes + SHA-256 dedup hash)
// ---------------------------------------------------------------------------

function jsFingerprintBatch(
  items: Array<{ buffer: Buffer; mimetype: string }>,
): IngestFingerprint[] {
  const firstSeen = new Map<string, number>();
  return items.map((item, index) => {
    let magicValid = true;
    try {
      validateMagicBytes(item.buffer, item.mimetype);
    } catch {
      magicValid = false;
    }
    const sha256 = createHash('sha256').update(item.buffer).digest('hex');
    let duplicateOf: number | null = null;
    if (magicValid) {
      const first = firstSeen.get(sha256);
      if (first !== undefined) duplicateOf = first;
      else firstSeen.set(sha256, index);
    }
    return { sha256, size: item.buffer.length, magicValid, duplicateOf };
  });
}

/**
 * Fingerprint a batch of ingested files. Never throws for a magic
 * mismatch (the verdict is in `magicValid`); throws only if both the
 * native path and the JS fallback fail unexpectedly.
 */
export async function fingerprintIngestBatch(
  items: Array<{ buffer: Buffer; mimetype: string }>,
): Promise<IngestFingerprint[]> {
  const native = loadNative();
  if (native && items.length > 0) {
    try {
      const json = await native.fingerprintBatchAsync(
        items.map((i) => i.buffer),
        items.map((i) => i.mimetype),
      );
      const parsed = JSON.parse(json) as IngestFingerprint[];
      if (Array.isArray(parsed) && parsed.length === items.length) {
        lastEngineUsed = 'rust-native';
        return parsed;
      }
      throw new Error('native fingerprint batch shape mismatch');
    } catch (err) {
      warnNativeFailure('fingerprint', err);
    }
  }
  lastEngineUsed = 'js-fallback';
  return jsFingerprintBatch(items);
}

/**
 * Single-file ingest gate used by MediaService: validate magic bytes
 * (identical throw to `validateMagicBytes`) and return the dedup hash.
 * Replaces the synchronous `validateMagicBytes(buffer, mime)` +
 * `sha256(buffer)` pair; with the flag off it is exactly that pair.
 */
export async function fingerprintIngest(
  buffer: Buffer,
  mimetype: string,
): Promise<{ sha256: string; size: number }> {
  const [entry] = await fingerprintIngestBatch([{ buffer, mimetype }]);
  if (!entry.magicValid) {
    // Parity guard: confirm a native rejection with the JS validator
    // before throwing. If JS accepts, JS is the definition — use its
    // hash and proceed. (On the JS path this re-throws identically.)
    validateMagicBytes(buffer, mimetype);
    return {
      sha256: createHash('sha256').update(buffer).digest('hex'),
      size: buffer.length,
    };
  }
  return { sha256: entry.sha256, size: entry.size };
}

// ---------------------------------------------------------------------------
// Signed-URL batch minting (local HMAC driver only; S3 SigV4 stays TS)
// ---------------------------------------------------------------------------

export async function signLocalMediaBatch(
  keys: string[],
  expiresInSeconds: number,
  secret: string,
  nowMs: number = Date.now(),
): Promise<SignBatchEntry[]> {
  const native = loadNative();
  if (native && keys.length > 0) {
    try {
      const json = await native.signBatchAsync(
        keys,
        expiresInSeconds,
        secret,
        nowMs,
      );
      const parsed = JSON.parse(json) as SignBatchEntry[];
      if (Array.isArray(parsed) && parsed.length === keys.length) {
        lastEngineUsed = 'rust-native';
        return parsed;
      }
      throw new Error('native sign batch shape mismatch');
    } catch (err) {
      warnNativeFailure('sign batch', err);
    }
  }
  lastEngineUsed = 'js-fallback';
  return keys.map((key) => {
    try {
      return { ok: true, url: signLocalMediaUrl(key, expiresInSeconds, secret, nowMs) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });
}

// ---------------------------------------------------------------------------
// Derivative-manifest classification (backfill pages)
// ---------------------------------------------------------------------------

export async function classifyManifests(
  manifests: unknown[],
): Promise<ManifestClass[]> {
  const native = loadNative();
  if (native && manifests.length > 0) {
    try {
      const json = await native.classifyManifestsAsync(
        manifests.map((m) =>
          m === null || m === undefined ? null : JSON.stringify(m),
        ),
      );
      const parsed = JSON.parse(json) as ManifestClass[];
      if (Array.isArray(parsed) && parsed.length === manifests.length) {
        lastEngineUsed = 'rust-native';
        return parsed;
      }
      throw new Error('native manifest classification shape mismatch');
    } catch (err) {
      warnNativeFailure('manifest classification', err);
    }
  }
  lastEngineUsed = 'js-fallback';
  return manifests.map((m) => {
    const manifest = m as Record<string, unknown> | null | undefined;
    return {
      hasUsableDerivative: manifestHasUsableDerivative(manifest),
      missingAvif: manifestMissingAvif(manifest),
    };
  });
}
