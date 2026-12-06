import {
  resolveUploadsTenantId,
  uploadsAccessDenied,
} from './uploads-access';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

describe('uploadsAccessDenied — sensitive prefixes', () => {
  it.each([
    '/uploads/courier-settlement/abc-invoice.pdf',
    '/uploads/courier-settlement',
    `/uploads/t/${TENANT_A}/courier-settlement/abc-invoice.pdf`,
    '/uploads/backups/db.sql',
    '/uploads/private-local/cvs/cv.pdf',
    '/uploads/private-r2/backup.zip',
    // Encoded traversal must not bypass the prefix check.
    `/uploads/t/${TENANT_A}/../../courier-settlement/abc.pdf`,
    '/uploads//courier-settlement/abc.pdf',
  ])('blocks %s on any host', (path) => {
    expect(uploadsAccessDenied(path, TENANT_A)).toBe(true);
    expect(uploadsAccessDenied(path, null)).toBe(true);
  });
});

describe('uploadsAccessDenied — cross-tenant t/<uuid>', () => {
  it('blocks another tenant’s media when the host resolves', () => {
    expect(
      uploadsAccessDenied(`/uploads/t/${TENANT_B}/photo.jpg`, TENANT_A),
    ).toBe(true);
  });

  it('allows the owning tenant’s media', () => {
    expect(
      uploadsAccessDenied(`/uploads/t/${TENANT_A}/photo.jpg`, TENANT_A),
    ).toBe(false);
    expect(
      uploadsAccessDenied(
        `/uploads/t/${TENANT_A.toUpperCase()}/photo.jpg`,
        TENANT_A,
      ),
    ).toBe(false);
  });

  it('preserves tenant media when the host does not resolve', () => {
    expect(uploadsAccessDenied(`/uploads/t/${TENANT_B}/photo.jpg`, null)).toBe(
      false,
    );
  });
});

describe('uploadsAccessDenied — legacy public media preserved', () => {
  it.each([
    '/uploads/photo.jpg',
    '/uploads/derivatives/media-1/thumbnail.webp',
    '/uploads/products/shoe.png',
    '/api/health',
    '/uploads',
  ])('allows %s', (path) => {
    expect(uploadsAccessDenied(path, TENANT_A)).toBe(false);
    expect(uploadsAccessDenied(path, null)).toBe(false);
  });
});

describe('resolveUploadsTenantId', () => {
  const registry: any = {
    getDomainConfig: () => ({
      primaryDomain: 'example.test',
      baseDomains: ['example.test'],
      customDomainCname: 'cname.example.test',
      allowExternalFallback: false,
      platformHosts: {
        landing: 'www.example.test',
        platformAdmin: 'console.example.test',
        platformApi: 'api.example.test',
        webhooks: 'api.example.test',
      },
    }),
    resolveBySlug: (slug: string) =>
      slug === 'acme' ? { id: TENANT_A, slug } : undefined,
    resolveByHost: (host: string) =>
      host === 'shop.acme.test' ? { id: TENANT_A } : undefined,
  };

  it('resolves tenant slug and custom hosts', () => {
    expect(resolveUploadsTenantId(registry, 'acme.example.test')).toBe(TENANT_A);
    expect(resolveUploadsTenantId(registry, 'shop.acme.test')).toBe(TENANT_A);
  });

  it('returns null for platform/unknown/missing hosts', () => {
    expect(resolveUploadsTenantId(registry, 'www.example.test')).toBeNull();
    expect(resolveUploadsTenantId(registry, 'unknown.example.test')).toBeNull();
    expect(resolveUploadsTenantId(registry, 'elsewhere.test')).toBeNull();
    expect(resolveUploadsTenantId(registry, undefined)).toBeNull();
  });
});
