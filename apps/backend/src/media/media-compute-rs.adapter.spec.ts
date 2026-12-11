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
  compareFingerprintBatches,
  compareManifestClasses,
  compareSignBatches,
  fingerprintIngest,
  fingerprintIngestBatch,
  mediaComputeLastEngine,
  mediaComputeParityEnabled,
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
  const prevParity = process.env.MEDIA_COMPUTE_RUST_PARITY;

  afterEach(() => {
    if (prevFlag === undefined) delete process.env.MEDIA_COMPUTE_RUST;
    else process.env.MEDIA_COMPUTE_RUST = prevFlag;
    if (prevParity === undefined) delete process.env.MEDIA_COMPUTE_RUST_PARITY;
    else process.env.MEDIA_COMPUTE_RUST_PARITY = prevParity;
    resetMediaComputeNativeCacheForTests();
    jest.restoreAllMocks();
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

  it('parity flag parsing (default off, only 1 enables)', () => {
    expect(mediaComputeParityEnabled({})).toBe(false);
    expect(mediaComputeParityEnabled({ MEDIA_COMPUTE_RUST_PARITY: '1' })).toBe(true);
    expect(mediaComputeParityEnabled({ MEDIA_COMPUTE_RUST_PARITY: '0' })).toBe(false);
  });

  it('parity mode: JS result returned, matching Rust logs nothing', async () => {
    delete process.env.MEDIA_COMPUTE_RUST;
    process.env.MEDIA_COMPUTE_RUST_PARITY = '1';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const native = fakeNative();
    __setMediaComputeNativeForTests(native);
    const out = await fingerprintIngest(PNG, 'image/png');
    expect(out.sha256).toBe(createHash('sha256').update(PNG).digest('hex'));
    expect(native.fingerprintBatchAsync).toHaveBeenCalledTimes(1);
    expect(mediaComputeLastEngine()).toBe('js-fallback');
    const nowMs = 1_893_455_100_000;
    const [signed] = await signLocalMediaBatch(
      ['tenants/x/a b.jpg'],
      900,
      'test-secret',
      nowMs,
    );
    expect(signed.url).toBe(
      signLocalMediaUrl('tenants/x/a b.jpg', 900, 'test-secret', nowMs),
    );
    expect(await classifyManifests([{ small: 'u' }])).toEqual([
      { hasUsableDerivative: true, missingAvif: true },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('parity mode wins over serving flag and logs drift without secrets', async () => {
    process.env.MEDIA_COMPUTE_RUST = '1';
    process.env.MEDIA_COMPUTE_RUST_PARITY = '1';
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    __setMediaComputeNativeForTests(
      fakeNative({
        fingerprintBatchAsync: jest.fn(async () =>
          JSON.stringify([
            { magicValid: true, sha256: 'deadbeef', size: 999, duplicateOf: null },
          ]),
        ),
        signBatchAsync: jest.fn(async () =>
          JSON.stringify([{ ok: true, url: '/uploads/x?exp=1&sig=deadbeef' }]),
        ),
        classifyManifestsAsync: jest.fn(async () =>
          JSON.stringify([{ hasUsableDerivative: false, missingAvif: false }]),
        ),
      }),
    );
    // JS values stand everywhere despite the serving flag also being on.
    const out = await fingerprintIngest(PNG, 'image/png');
    expect(out.sha256).toBe(createHash('sha256').update(PNG).digest('hex'));
    const nowMs = 1_893_455_100_000;
    const [signed] = await signLocalMediaBatch(['a.jpg'], 900, 'test-secret', nowMs);
    expect(signed.url).toBe(signLocalMediaUrl('a.jpg', 900, 'test-secret', nowMs));
    expect(await classifyManifests([{ small: 'u' }])).toEqual([
      { hasUsableDerivative: true, missingAvif: true },
    ]);
    expect(mediaComputeLastEngine()).toBe('js-fallback');
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('parity mismatch (fingerprint');
    expect(logged).toContain('fingerprint[0].sha256 differs');
    expect(logged).toContain('parity mismatch (sign');
    expect(logged).toContain('sign[0].url differs');
    expect(logged).toContain('parity mismatch (classify');
    // Never the secret, a signature, or a signed URL.
    expect(logged).not.toContain('test-secret');
    expect(logged).not.toContain('sig=');
    expect(logged).not.toContain('deadbeef');
  });

  it('parity mode: native failure never breaks the JS result', async () => {
    delete process.env.MEDIA_COMPUTE_RUST;
    process.env.MEDIA_COMPUTE_RUST_PARITY = '1';
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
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

  it('compare helpers pin exact parity semantics', () => {
    expect(
      compareFingerprintBatches(
        [{ sha256: 'a', size: 1, magicValid: true, duplicateOf: null }],
        [{ sha256: 'a', size: 1, magicValid: true, duplicateOf: 0 }],
      ),
    ).toEqual(['fingerprint[0].duplicateOf null vs 0']);
    expect(
      compareSignBatches([{ ok: false, error: 'Unsafe storage key: x' }], [
        { ok: false, error: 'Unsafe storage key: x' },
      ]),
    ).toEqual([]);
    expect(
      compareManifestClasses(
        [{ hasUsableDerivative: true, missingAvif: true }],
        [{ hasUsableDerivative: true, missingAvif: false }],
      ),
    ).toEqual(['classify[0].missingAvif true vs false']);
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
