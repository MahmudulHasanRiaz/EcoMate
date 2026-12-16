import {
  buildStorageKey,
  parseStorageKey,
  isLegacyStorageKey,
  isNewStorageKey,
  categorizeStorageKey,
  tenantStoragePrefixes,
  storageKeyFromUrl,
  buildFileUrl,
  signLocalMediaUrl,
  verifyLocalMediaSignature,
  canServeMediaFile,
  mimeTypeForKey,
  SIGNED_URL_TTL_SECONDS,
} from './storage-keys';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222';

describe('buildStorageKey', () => {
  it('builds per-tenant categorized keys', () => {
    expect(
      buildStorageKey({
        scope: 'tenant',
        tenantId: TENANT_ID,
        category: 'products',
        filename: 'shoe.jpg',
      }),
    ).toBe(`tenants/${TENANT_ID}/products/shoe.jpg`);
  });

  it('builds inbox images/voice subfolders', () => {
    expect(
      buildStorageKey({
        scope: 'tenant',
        tenantId: TENANT_ID,
        category: 'inbox',
        subfolder: 'images',
        filename: 'photo.png',
      }),
    ).toBe(`tenants/${TENANT_ID}/inbox/images/photo.png`);
    expect(
      buildStorageKey({
        scope: 'tenant',
        tenantId: TENANT_ID,
        category: 'inbox',
        subfolder: 'voice',
        filename: 'note.mp3',
      }),
    ).toBe(`tenants/${TENANT_ID}/inbox/voice/note.mp3`);
  });

  it('builds platform keys separate from tenants/', () => {
    expect(
      buildStorageKey({
        scope: 'platform',
        category: 'branding',
        subfolder: 'system',
        filename: 'logo.png',
      }),
    ).toBe('platform/branding/system/logo.png');
    expect(
      buildStorageKey({ scope: 'platform', category: 'media', filename: 'a.png' }),
    ).toBe('platform/media/a.png');
  });

  it('rejects a non-UUID tenant id and traversal filenames', () => {
    expect(() =>
      buildStorageKey({
        scope: 'tenant',
        tenantId: 'not-a-uuid',
        category: 'products',
        filename: 'x.jpg',
      }),
    ).toThrow('UUID tenantId');
    expect(() =>
      buildStorageKey({
        scope: 'tenant',
        tenantId: TENANT_ID,
        category: 'products',
        filename: '../x.jpg',
      }),
    ).toThrow('Unsafe storage filename');
  });
});

describe('parseStorageKey / legacy detection', () => {
  it('parses new tenant and platform keys', () => {
    expect(parseStorageKey(`tenants/${TENANT_ID}/products/a.jpg`)).toEqual({
      kind: 'new',
      scope: 'tenant',
      tenantId: TENANT_ID,
      category: 'products',
      rest: 'a.jpg',
    });
    expect(parseStorageKey('platform/branding/system/logo.png')).toEqual({
      kind: 'new',
      scope: 'platform',
      tenantId: null,
      category: 'branding',
      rest: 'system/logo.png',
    });
  });

  it('classifies legacy keys', () => {
    expect(isLegacyStorageKey(`t/${TENANT_ID}/photo.png`)).toBe(true);
    expect(isLegacyStorageKey('photo.png')).toBe(true);
    expect(isLegacyStorageKey('derivatives/m-1/thumbnail.webp')).toBe(true);
    expect(isLegacyStorageKey('private-local/cvs/x.pdf')).toBe(true);
    expect(isLegacyStorageKey('backups/job/a.tar.gz')).toBe(true);
    expect(isNewStorageKey(`tenants/${TENANT_ID}/products/a.jpg`)).toBe(true);
    expect(isNewStorageKey(`t/${TENANT_ID}/photo.png`)).toBe(false);
  });
});

describe('categorizeStorageKey (write path)', () => {
  it('rewrites t/ keys into tenants/ preserving the category segment', () => {
    expect(
      categorizeStorageKey(`t/${TENANT_ID}/derivatives/m-1/thumbnail.webp`, {
        tenantId: TENANT_ID,
      }),
    ).toBe(`tenants/${TENANT_ID}/derivatives/m-1/thumbnail.webp`);
    expect(
      categorizeStorageKey(`t/${TENANT_ID}/courier-settlement/abc.pdf`, {
        tenantId: TENANT_ID,
      }),
    ).toBe(`tenants/${TENANT_ID}/courier-settlement/abc.pdf`);
  });

  it('places bare t/ files and flat files in the requested category', () => {
    expect(
      categorizeStorageKey(`t/${TENANT_ID}/abc.png`, {
        tenantId: TENANT_ID,
        category: 'products',
      }),
    ).toBe(`tenants/${TENANT_ID}/products/abc.png`);
    expect(
      categorizeStorageKey('abc.png', {
        tenantId: TENANT_ID,
        category: 'branding',
      }),
    ).toBe(`tenants/${TENANT_ID}/branding/abc.png`);
  });

  it('maps bare category keys (derivatives/, courier-settlement/) under the tenant', () => {
    expect(
      categorizeStorageKey('derivatives/m-1/small.webp', {
        tenantId: TENANT_ID,
      }),
    ).toBe(`tenants/${TENANT_ID}/derivatives/m-1/small.webp`);
    expect(
      categorizeStorageKey('courier-settlement/abc-invoice.pdf', {
        tenantId: TENANT_ID,
      }),
    ).toBe(`tenants/${TENANT_ID}/courier-settlement/abc-invoice.pdf`);
  });

  it('passes new keys and private/backup namespaces through unchanged', () => {
    const key = `tenants/${TENANT_ID}/products/a.jpg`;
    expect(categorizeStorageKey(key, { tenantId: TENANT_ID })).toBe(key);
    expect(
      categorizeStorageKey('private-local/cvs/x.pdf', { tenantId: TENANT_ID }),
    ).toBe('private-local/cvs/x.pdf');
    expect(
      categorizeStorageKey('private-r2/job/a.tar.gz', { tenantId: TENANT_ID }),
    ).toBe('private-r2/job/a.tar.gz');
    expect(
      categorizeStorageKey('backups/job/a.tar.gz', { tenantId: TENANT_ID }),
    ).toBe('backups/job/a.tar.gz');
  });

  it('keeps the legacy key without a tenant context (system uploads)', () => {
    expect(categorizeStorageKey('abc.png', {})).toBe('abc.png');
  });

  it('categorises a tenant key into the platform scope without throwing', () => {
    // Regression: the platform branch used to read `rest` before its
    // declaration (TDZ ReferenceError) for every platform-scope call.
    expect(
      categorizeStorageKey(`t/${TENANT_ID}/products/shoe.jpg`, {
        scope: 'platform',
        category: 'products',
      }),
    ).toBe('platform/products/shoe.jpg');
    expect(
      categorizeStorageKey(`t/${TENANT_ID}/branding/logo.svg`, {
        scope: 'platform',
        category: 'branding',
      }),
    ).toBe('platform/branding/logo.svg');
  });

  it('tenant purge covers both prefixes', () => {
    expect(tenantStoragePrefixes(TENANT_ID)).toEqual([
      `tenants/${TENANT_ID}/`,
      `t/${TENANT_ID}/`,
    ]);
  });
});

describe('storageKeyFromUrl', () => {
  const r2 = {
    r2PublicUrl: 'https://cdn.example.test',
    r2Endpoint: 'https://account.r2.cloudflarestorage.com',
    r2Bucket: 'bucket',
  };

  it('parses the new stable delivery URL', () => {
    expect(
      storageKeyFromUrl(`/api/files?key=${encodeURIComponent(`tenants/${TENANT_ID}/products/a.jpg`)}`),
    ).toEqual({
      key: `tenants/${TENANT_ID}/products/a.jpg`,
      provider: 'unknown',
    });
  });

  it('parses legacy /uploads/ URLs', () => {
    expect(storageKeyFromUrl('/uploads/legacy-1.png')).toEqual({
      key: 'legacy-1.png',
      provider: 'local',
    });
    expect(storageKeyFromUrl(`/uploads/t/${TENANT_ID}/a.png`)).toEqual({
      key: `t/${TENANT_ID}/a.png`,
      provider: 'local',
    });
  });

  it('parses legacy R2 public-base URLs and presigned endpoint URLs', () => {
    expect(
      storageKeyFromUrl('https://cdn.example.test/legacy-r2.png', r2),
    ).toEqual({ key: 'legacy-r2.png', provider: 'r2' });
    expect(
      storageKeyFromUrl(
        'https://account.r2.cloudflarestorage.com/bucket/tenants/abc/a.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef',
        r2,
      ),
    ).toEqual({ key: 'tenants/abc/a.jpg', provider: 'r2' });
  });

  it('returns null for foreign and data: URLs', () => {
    expect(
      storageKeyFromUrl('https://cdn.someone-else.example/photo.png', r2),
    ).toBeNull();
    expect(storageKeyFromUrl('data:image/webp;base64,AAAA')).toBeNull();
    expect(storageKeyFromUrl('')).toBeNull();
  });

  it('buildFileUrl round-trips through storageKeyFromUrl', () => {
    const key = `tenants/${TENANT_ID}/inbox/voice/note.mp3`;
    expect(storageKeyFromUrl(buildFileUrl(key))?.key).toBe(key);
  });
});

describe('local HMAC signed URLs', () => {
  const secret = 'test-signing-secret';
  const key = `tenants/${TENANT_ID}/products/shoe.jpg`;
  const now = Date.parse('2026-12-07T00:00:00Z');

  it('signs and verifies within TTL, rejects tamper/expiry/wrong secret', () => {
    const url = signLocalMediaUrl(key, SIGNED_URL_TTL_SECONDS, secret, now);
    const parsed = new URL(url, 'http://localhost');
    expect(parsed.pathname).toBe('/api/files');
    expect(parsed.searchParams.get('key')).toBe(key);
    expect(
      verifyLocalMediaSignature(
        key,
        parsed.searchParams.get('exp')!,
        parsed.searchParams.get('sig')!,
        secret,
        now,
      ),
    ).toBe(true);
    // Tampered key.
    expect(
      verifyLocalMediaSignature(
        `tenants/${OTHER_TENANT_ID}/products/shoe.jpg`,
        parsed.searchParams.get('exp')!,
        parsed.searchParams.get('sig')!,
        secret,
        now,
      ),
    ).toBe(false);
    // Expired.
    expect(
      verifyLocalMediaSignature(
        key,
        parsed.searchParams.get('exp')!,
        parsed.searchParams.get('sig')!,
        secret,
        now + (SIGNED_URL_TTL_SECONDS + 60) * 1000,
      ),
    ).toBe(false);
    // Wrong secret.
    expect(
      verifyLocalMediaSignature(
        key,
        parsed.searchParams.get('exp')!,
        parsed.searchParams.get('sig')!,
        'another-secret',
        now,
      ),
    ).toBe(false);
  });

  it('fails closed without a secret', () => {
    expect(() => signLocalMediaUrl(key, 900, '')).toThrow(
      'signing secret is not configured',
    );
    expect(verifyLocalMediaSignature(key, '9999999999', 'abcd', '', now)).toBe(
      false,
    );
  });
});

describe('canServeMediaFile', () => {
  const productKey = `tenants/${TENANT_ID}/products/a.jpg`;
  const invoiceKey = `tenants/${TENANT_ID}/courier-settlement/abc.pdf`;
  const platformKey = 'platform/branding/system/logo.png';
  const legacyKey = 'legacy-1.png';

  it('a valid signature serves any key', () => {
    expect(
      canServeMediaFile({ key: invoiceKey, signatureValid: true }),
    ).toBe(true);
    expect(
      canServeMediaFile({ key: legacyKey, signatureValid: true }),
    ).toBe(true);
  });

  it('platform keys are public by design', () => {
    expect(
      canServeMediaFile({ key: platformKey, signatureValid: false }),
    ).toBe(true);
  });

  it('tenant media is served by capability URL; sensitive files are not', () => {
    expect(
      canServeMediaFile({ key: productKey, signatureValid: false }),
    ).toBe(true);
    expect(
      canServeMediaFile({ key: invoiceKey, signatureValid: false }),
    ).toBe(false);
    expect(
      canServeMediaFile({
        key: invoiceKey,
        signatureValid: false,
        isStaff: true,
        authedTenantId: TENANT_ID,
      }),
    ).toBe(true);
    expect(
      canServeMediaFile({
        key: invoiceKey,
        signatureValid: false,
        isStaff: true,
        authedTenantId: OTHER_TENANT_ID,
      }),
    ).toBe(false);
    expect(
      canServeMediaFile({
        key: invoiceKey,
        signatureValid: false,
        isStaff: false,
        authedTenantId: TENANT_ID,
      }),
    ).toBe(false);
  });

  it('anonymous provider fetch: inbox attachment capability serves, sensitive categories deny', () => {
    // Meta fetching a staff-sent inbox image on the central api
    // host: no auth, no tenant context — the unguessable key is the
    // capability (live 403 root cause was the TenantGuard, not
    // this decision; see media-file.controller.spec.ts).
    expect(
      canServeMediaFile({
        key: `tenants/${TENANT_ID}/inbox/images/abc.jpg`,
        signatureValid: false,
        requestTenantId: null,
      }),
    ).toBe(true);
    for (const category of ['courier-settlement', 'cvs', 'backups']) {
      expect(
        canServeMediaFile({
          key: `tenants/${TENANT_ID}/${category}/secret.pdf`,
          signatureValid: false,
          requestTenantId: null,
        }),
      ).toBe(false);
    }
  });

  it('legacy keys need the explicit migration window', () => {
    expect(
      canServeMediaFile({ key: legacyKey, signatureValid: false }),
    ).toBe(false);
    expect(
      canServeMediaFile({
        key: legacyKey,
        signatureValid: false,
        legacyPublicUploadsEnabled: true,
      }),
    ).toBe(true);
  });
});

describe('mimeTypeForKey', () => {
  it('maps extensions, defaults to octet-stream', () => {
    expect(mimeTypeForKey('a.webp')).toBe('image/webp');
    expect(mimeTypeForKey('a.mp3')).toBe('audio/mpeg');
    // Voice containers must never fall back to octet-stream: Meta
    // fetches /api/files?key=… (no extension in the path) and the
    // recipient player stops immediately on a generic type.
    expect(mimeTypeForKey('tenants/x/inbox/voice.m4a')).toBe('audio/mp4');
    expect(mimeTypeForKey('a.aac')).toBe('audio/aac');
    expect(mimeTypeForKey('a.ogg')).toBe('audio/ogg');
    expect(mimeTypeForKey('a.wav')).toBe('audio/wav');
    expect(mimeTypeForKey('a.amr')).toBe('audio/amr');
    expect(mimeTypeForKey('a.pdf')).toBe('application/pdf');
    expect(mimeTypeForKey('noext')).toBe('application/octet-stream');
  });
});
