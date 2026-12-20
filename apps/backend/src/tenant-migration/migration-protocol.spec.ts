import {
  buildRedirectMap,
  defaultReconnectChecklist,
  extendExpiry,
  issueLinkToken,
  linkExpiresAt,
  linkSecretMatches,
  missingChunks,
  parseLinkToken,
  planChunks,
  signChunkRequest,
  verifyChunkRequest,
} from './migration-protocol';
import {
  generateSigningKeyPair,
  packMigrationPackage,
  unpackMigrationPackage,
} from './migration-package';

describe('migration link token', () => {
  it('issues a parseable token and only the hash verifies', () => {
    const { token, secretHash } = issueLinkToken();
    const parsed = parseLinkToken(token);
    expect(token.startsWith('ecomig_')).toBe(true);
    expect(linkSecretMatches(parsed!.secret, secretHash)).toBe(true);
    expect(linkSecretMatches('wrong-secret', secretHash)).toBe(false);
    expect(token).not.toContain(secretHash);
  });

  it('rejects malformed tokens', () => {
    expect(parseLinkToken('nope')).toBeNull();
    expect(parseLinkToken('ecomig_short')).toBeNull();
    expect(parseLinkToken('emig1.a.b')).toBeNull();
  });

  it('validity is selectable 1/6/12/24/72h and extend only moves forward', () => {
    const now = new Date('2026-12-21T00:00:00Z');
    expect(linkExpiresAt(now, 1).toISOString()).toBe('2026-12-21T01:00:00.000Z');
    expect(linkExpiresAt(now, 12).toISOString()).toBe('2026-12-21T12:00:00.000Z');
    expect(() => linkExpiresAt(now, 2)).toThrow();
    const current = linkExpiresAt(now, 12);
    expect(extendExpiry(current, now, 1)).toEqual(current);
    expect(extendExpiry(current, now, 24).getTime()).toBeGreaterThan(
      current.getTime(),
    );
  });
});

describe('chunk plan (resumable)', () => {
  it('plans deterministic chunks and reports missing for resume', () => {
    expect(planChunks(25, 10)).toEqual([
      { index: 0, offset: 0, bytes: 10 },
      { index: 1, offset: 10, bytes: 10 },
      { index: 2, offset: 20, bytes: 5 },
    ]);
    expect(planChunks(0, 10)).toEqual([]);
    expect(missingChunks(25, new Set([0, 2]), 10)).toEqual([
      { index: 1, offset: 10, bytes: 10 },
    ]);
  });
});

describe('redirect map + reconnect checklist', () => {
  it('builds 301s, drops same-path, rejects conflicts and loops', () => {
    expect(
      buildRedirectMap([
        { from: 'products/a/', to: '/p/a' },
        { from: '/same', to: '/same' },
      ]),
    ).toEqual([{ from: '/products/a', to: '/p/a', status: 301 }]);
    expect(() =>
      buildRedirectMap([
        { from: '/a', to: '/b' },
        { from: '/a', to: '/c' },
      ]),
    ).toThrow(/Conflicting/);
    expect(() =>
      buildRedirectMap([
        { from: '/a', to: '/b' },
        { from: '/b', to: '/a' },
      ]),
    ).toThrow(/loop/);
  });

  it('checklist covers domain, Meta, WhatsApp, webhooks, SMTP, stores', () => {
    const keys = defaultReconnectChecklist().map((i) => i.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'custom_domain_dns',
        'meta_pages',
        'whatsapp',
        'payment_webhooks',
        'courier_webhooks',
        'smtp_dns',
        'external_stores',
      ]),
    );
  });
});

describe('.ecomate package (encrypted + signed)', () => {
  const manifest = {
    protocolVersion: 1,
    packageId: 'pkg-1',
    createdAt: '2026-12-21T00:00:00.000Z',
    source: {
      kind: 'multi' as const,
      storeRef: 'tenant-1',
      schemaFingerprint: 'fp-1',
    },
    mode: 'replace' as const,
    watermark: '2026-12-21T00:00:00.000Z',
    tables: [
      {
        name: 'PaymentGateway',
        rows: 1,
        bytes: 10,
        sha256: 'x',
        containsSecrets: true,
      },
    ],
    files: [],
    redirects: [],
    reconnectChecklist: defaultReconnectChecklist(),
  };

  it('round-trips and never contains the plaintext secret', () => {
    const key = generateSigningKeyPair();
    const payload = Buffer.from('gateway-secret-value + password-hash');
    const pkg = packMigrationPackage({
      payload,
      manifest,
      passphrase: 'correct horse battery',
      signingKey: key,
    });
    expect(pkg.toString('utf8')).not.toContain('gateway-secret-value');
    const out = unpackMigrationPackage(pkg, 'correct horse battery');
    expect(out.payload.equals(payload)).toBe(true);
    expect(out.manifest.tables[0].containsSecrets).toBe(true);
  });

  it('rejects wrong passphrase and tampered ciphertext', () => {
    const key = generateSigningKeyPair();
    const pkg = packMigrationPackage({
      payload: Buffer.from('data'),
      manifest,
      passphrase: 'correct horse battery',
      signingKey: key,
    });
    expect(() => unpackMigrationPackage(pkg, 'wrong passphrase!')).toThrow();
    const tampered = Buffer.from(pkg);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() =>
      unpackMigrationPackage(tampered, 'correct horse battery'),
    ).toThrow(/checksum|signature/);
  });
});

describe('chunk request signing', () => {
  it('verifies HMAC and rejects tampering', () => {
    const sig = signChunkRequest('session-secret', 'chunk:3:abc');
    expect(verifyChunkRequest('session-secret', 'chunk:3:abc', sig)).toBe(true);
    expect(verifyChunkRequest('session-secret', 'chunk:4:abc', sig)).toBe(false);
  });
});
