/**
 * Media-compute adapter parity + flag/fallback behaviour (Round 6).
 *
 * The JS implementations are the definition; these tests pin:
 * - flag off → JS, native never consulted, results identical to the
 *   direct JS calls (hash, magic verdict/throw, signed URL, manifest);
 * - flag on + native present → native results used;
 * - flag on + native throws/garbage → JS fallback, same results;
 * - native magic rejection is confirmed by JS before throwing, so a
 *   Rust false-negative cannot reject a valid file;
 * - signed URLs minted through the adapter verify with the TS
 *   verifier (the Rust minter is pinned to the same bytes by the
 *   crate tests + the shared reference vector below).
 */
import { createHash, createHmac } from 'crypto';
import {
  __setMediaComputeNativeForTests,
  classifyManifests,
  fingerprintIngest,
  fingerprintIngestBatch,
  mediaComputeLastEngine,
  resetMediaComputeNativeCacheForTests,
  signLocalMediaBatch,
  type MediaComputeNative,
} from './media-compute-rs.adapter';
import {
  signLocalMediaUrl,
  verifyLocalMediaSignature,
} from '../storage/storage-keys';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);

function fakeNative(overrides: Partial<MediaComputeNative> = {}): MediaComputeNative {
  return {
    fingerprintBatchAsync: jest.fn(async (buffers: Buffer[]) =>
      JSON.stringify(
        buffers.map((b, i) => ({
          magicValid: true,
          sha256: createHash('sha256').update(b).digest('hex'),
          size: b.length,
          duplicateOf: i > 0 && b.equals(buffers[0]) ? 0 : null,
        })),
      ),
    ),
    signBatchAsync: jest.fn(async (keys: string[], ttl: number, secret: string, nowMs: number) =>
      JSON.stringify(
        keys.map((key) => {
          try {
            return { ok: true, url: signLocalMediaUrl(key, ttl, secret, nowMs) };
          } catch (err) {
            return { ok: false, error: (err as Error).message };
          }
        }),
      ),
    ),
    classifyManifestsAsync: jest.fn(async (manifests: Array<string | null>) =>
      JSON.stringify(
        manifests.map((m) => {
          const parsed = m ? JSON.parse(m) : null;
          const usable =
            !!parsed &&
            (typeof parsed.small === 'string' || typeof parsed.large === 'string');
          return {
            hasUsableDerivative: usable,
            missingAvif:
              usable &&
              typeof parsed.small_avif !== 'string' &&
              typeof parsed.large_avif !== 'string',
          };
        }),
      ),
    ),
    verifySignatureSync: jest.fn(() => false),
    fingerprintBatchSync: jest.fn(() => '[]'),
    ...overrides,
  };
}

describe('media-compute adapter', () => {
  const prevFlag = process.env.MEDIA_COMPUTE_RUST;

  afterEach(() => {
    if (prevFlag === undefined) delete process.env.MEDIA_COMPUTE_RUST;
    else process.env.MEDIA_COMPUTE_RUST = prevFlag;
    resetMediaComputeNativeCacheForTests();
  });

  it('flag off: JS fingerprint matches direct crypto + magic gate', async () => {
    delete process.env.MEDIA_COMPUTE_RUST;
    __setMediaComputeNativeForTests(fakeNative());
    const out = await fingerprintIngest(PNG, 'image/png');
    expect(out.sha256).toBe(createHash('sha256').update(PNG).digest('hex'));
    expect(out.size).toBe(PNG.length);
    expect(mediaComputeLastEngine()).toBe('js-fallback');
    await expect(fingerprintIngest(PNG, 'image/jpeg')).rejects.toThrow(
      'Invalid file signature for image/jpeg',
    );
  });

  it('flag off: batch dedup grouping + invalid entries never dedup', async () => {
    delete process.env.MEDIA_COMPUTE_RUST;
    const batch = await fingerprintIngestBatch([
      { buffer: PNG, mimetype: 'image/png' },
      { buffer: JPEG, mimetype: 'image/jpeg' },
      { buffer: PNG, mimetype: 'image/png' },
      { buffer: Buffer.from('nope'), mimetype: 'image/png' },
    ]);
    expect(batch.map((b) => b.duplicateOf)).toEqual([null, null, 0, null]);
    expect(batch[3].magicValid).toBe(false);
  });

  it('flag on + native: native results used', async () => {
    process.env.MEDIA_COMPUTE_RUST = '1';
    const native = fakeNative();
    __setMediaComputeNativeForTests(native);
    const out = await fingerprintIngest(PNG, 'image/png');
    expect(out.sha256).toBe(createHash('sha256').update(PNG).digest('hex'));
    expect(native.fingerprintBatchAsync).toHaveBeenCalledTimes(1);
    expect(mediaComputeLastEngine()).toBe('rust-native');
  });

  it('flag on + native throws: JS fallback, same result', async () => {
    process.env.MEDIA_COMPUTE_RUST = '1';
    __setMediaComputeNativeForTests(
      fakeNative({
        fingerprintBatchAsync: jest.fn(async () => {
          throw new Error('native exploded');
        }),
      }),
    );
    const out = await fingerprintIngest(PNG, 'image/png');
    expect(out.sha256).toBe(createHash('sha256').update(PNG).digest('hex'));
    expect(mediaComputeLastEngine()).toBe('js-fallback');
  });

  it('native magic false-negative is overruled by the JS validator', async () => {
    process.env.MEDIA_COMPUTE_RUST = '1';
    __setMediaComputeNativeForTests(
      fakeNative({
        fingerprintBatchAsync: jest.fn(async () =>
          JSON.stringify([
            { magicValid: false, sha256: 'deadbeef', size: PNG.length, duplicateOf: null },
          ]),
        ),
      }),
    );
    // PNG is valid: JS confirms and the ingest proceeds with the JS hash.
    const out = await fingerprintIngest(PNG, 'image/png');
    expect(out.sha256).toBe(createHash('sha256').update(PNG).digest('hex'));
    // A genuinely invalid file still throws the identical message.
    await expect(fingerprintIngest(PNG, 'image/jpeg')).rejects.toThrow(
      'Invalid file signature for image/jpeg',
    );
  });

  it('sign batch: per-key results, URLs verify with the TS verifier', async () => {
    delete process.env.MEDIA_COMPUTE_RUST;
    const nowMs = 1_893_455_100_000;
    const key = 'tenants/x/products/a b.jpg';
    const [good, bad] = await signLocalMediaBatch(
      [key, '../escape.jpg'],
      900,
      'test-secret',
      nowMs,
    );
    expect(good.ok).toBe(true);
    expect(good.url).toBe(signLocalMediaUrl(key, 900, 'test-secret', nowMs));
    // Reference vector shared with the Rust crate tests: exp 1893456000,
    // sig = HMAC-SHA256('test-secret', key + '\n1893456000') hex.
    const expectedSig = createHmac('sha256', 'test-secret')
      .update(`${key}\n1893456000`)
      .digest('hex');
    expect(good.url).toContain(`exp=1893456000&sig=${expectedSig}`);
    expect(
      verifyLocalMediaSignature(key, '1893456000', expectedSig, 'test-secret', nowMs),
    ).toBe(true);
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('Unsafe storage key');
  });

  it('classify manifests matches the JS predicates', async () => {
    delete process.env.MEDIA_COMPUTE_RUST;
    const out = await classifyManifests([
      { small: 'u' },
      { small: 'u', small_avif: 'u' },
      { thumbnail: 'u' },
      null,
      undefined,
      { small: 123 },
    ]);
    expect(out).toEqual([
      { hasUsableDerivative: true, missingAvif: true },
      { hasUsableDerivative: true, missingAvif: false },
      { hasUsableDerivative: false, missingAvif: false },
      { hasUsableDerivative: false, missingAvif: false },
      { hasUsableDerivative: false, missingAvif: false },
      { hasUsableDerivative: false, missingAvif: false },
    ]);
  });
});
