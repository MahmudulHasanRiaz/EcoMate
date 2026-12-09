import {
  categoryForFolder,
  findDestinationCollisions,
  planRekeyRow,
  planRekeyValue,
} from './rekey-plan';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

const row = (over: Partial<Parameters<typeof planRekeyRow>[0]> = {}) => ({
  id: 'media-1',
  tenantId: TENANT,
  url: `/uploads/t/${TENANT}/photo.jpg`,
  blurUrl: null,
  derivativeManifest: null,
  folder: '',
  ...over,
});

describe('planRekeyValue', () => {
  const opts = { tenantId: TENANT, category: 'media' as const };

  it('rekeys a legacy tenant-prefixed key into the categorized scheme', () => {
    const plan = planRekeyValue('url', `/uploads/t/${TENANT}/photo.jpg`, opts);
    expect(plan.action).toBe('rekey');
    expect(plan.newKey).toBe(`tenants/${TENANT}/media/photo.jpg`);
    expect(plan.newValue).toBe(
      `/api/files?key=${encodeURIComponent(`tenants/${TENANT}/media/photo.jpg`)}`,
    );
  });

  it('rekeys a flat key using the row tenant and folder category', () => {
    const plan = planRekeyValue('url', '/uploads/photo.jpg', {
      tenantId: TENANT,
      category: 'products',
    });
    expect(plan.newKey).toBe(`tenants/${TENANT}/products/photo.jpg`);
  });

  it('preserves a leading known-category segment instead of doubling it', () => {
    const plan = planRekeyValue(
      'url',
      `/uploads/t/${TENANT}/products/photo.jpg`,
      opts,
    );
    expect(plan.newKey).toBe(`tenants/${TENANT}/products/photo.jpg`);
  });

  it('skips new-scheme keys for the same tenant and platform keys', () => {
    expect(
      planRekeyValue(
        'url',
        `/api/files?key=${encodeURIComponent(`tenants/${TENANT}/media/photo.jpg`)}`,
        opts,
      ).action,
    ).toBe('skip-new');
    expect(
      planRekeyValue('url', '/api/files?key=platform%2Fbranding%2Flogo.png', opts)
        .action,
    ).toBe('skip-new');
  });

  it('exceptions a new-scheme key naming another tenant', () => {
    const plan = planRekeyValue(
      'url',
      `/api/files?key=${encodeURIComponent(`tenants/${OTHER}/media/photo.jpg`)}`,
      opts,
    );
    expect(plan.action).toBe('exception');
    expect(plan.detail).toContain('cross-tenant');
  });

  it('exceptions a legacy key naming another tenant', () => {
    const plan = planRekeyValue('url', `/uploads/t/${OTHER}/photo.jpg`, opts);
    expect(plan.action).toBe('exception');
  });

  it('never rekeys private/backup namespaces', () => {
    for (const url of [
      '/uploads/private-local/job/a.tar.gz',
      '/uploads/private-r2/job/a.tar.gz',
      '/uploads/backups/a.tar.gz',
    ]) {
      expect(planRekeyValue('url', url, opts).action).toBe('skip-private');
    }
  });

  it('exceptions foreign URLs and skips inline data placeholders', () => {
    expect(
      planRekeyValue('url', 'https://images.unsplash.com/x.jpg', opts).action,
    ).toBe('exception');
    expect(
      planRekeyValue('blurUrl', 'data:image/webp;base64,AAAA', opts).action,
    ).toBe('skip-inline');
  });

  it('resolves legacy R2 public-base URLs only with config context', () => {
    const url = `https://cdn.example.test/t/${TENANT}/photo.jpg`;
    expect(planRekeyValue('url', url, opts).action).toBe('exception');
    const plan = planRekeyValue('url', url, {
      ...opts,
      r2PublicUrl: 'https://cdn.example.test',
    });
    expect(plan.action).toBe('rekey');
    expect(plan.oldKey).toBe(`t/${TENANT}/photo.jpg`);
  });
});

describe('planRekeyRow', () => {
  it('rekeys derivative manifest entries in the same row plan', () => {
    const plan = planRekeyRow(
      row({
        derivativeManifest: {
          small: '/uploads/derivatives/media-1/small.webp',
          small_avif: '/uploads/derivatives/media-1/small.avif',
        },
        blurUrl: 'data:image/webp;base64,AAAA',
      }),
    );
    expect(plan.action).toBe('rekey');
    expect(plan.newManifest).toEqual({
      small: `/api/files?key=${encodeURIComponent(`tenants/${TENANT}/derivatives/media-1/small.webp`)}`,
      small_avif: `/api/files?key=${encodeURIComponent(`tenants/${TENANT}/derivatives/media-1/small.avif`)}`,
    });
    expect(plan.newBlurUrl).toBe('data:image/webp;base64,AAAA');
  });

  it('row action is exception when any field exceptions, even if url is fine', () => {
    const plan = planRekeyRow(
      row({
        url: `/api/files?key=${encodeURIComponent(`tenants/${TENANT}/media/photo.jpg`)}`,
        derivativeManifest: { small: 'https://foreign.example/small.webp' },
      }),
    );
    expect(plan.action).toBe('exception');
  });

  it('is idempotent: planning an already-rekeyed row yields skip-new', () => {
    const first = planRekeyRow(
      row({
        derivativeManifest: {
          small: '/uploads/derivatives/media-1/small.webp',
        },
      }),
    );
    const second = planRekeyRow(
      row({ url: first.newUrl, derivativeManifest: first.newManifest }),
    );
    expect(second.action).toBe('skip-new');
    expect(second.fields.every((f) => f.action === 'skip-new')).toBe(true);
  });

  it('exceptions non-string manifest entries', () => {
    const plan = planRekeyRow(row({ derivativeManifest: { small: 42 } }));
    expect(plan.action).toBe('exception');
  });
});

describe('categoryForFolder', () => {
  it('passes through known categories, defaults custom folders to media', () => {
    expect(categoryForFolder('products/summer-sale')).toBe('products');
    expect(categoryForFolder('my-custom-folder')).toBe('media');
    expect(categoryForFolder('')).toBe('media');
    expect(categoryForFolder(null)).toBe('media');
  });
});

describe('findDestinationCollisions', () => {
  it('flags two different legacy objects landing on one new key', () => {
    const a = planRekeyRow(row({ id: 'a', url: '/uploads/photo.jpg' }));
    const b = planRekeyRow(
      row({ id: 'b', url: `/uploads/t/${TENANT}/media/photo.jpg` }),
    );
    const collisions = findDestinationCollisions([a, b]);
    expect(collisions.size).toBe(1);
    expect(
      collisions.get(`tenants/${TENANT}/media/photo.jpg`)?.collidingOldKey,
    ).toBe(`t/${TENANT}/media/photo.jpg`);
  });

  it('allows the same legacy object planned twice (shared reference)', () => {
    const a = planRekeyRow(row({ id: 'a' }));
    const b = planRekeyRow(row({ id: 'b' }));
    expect(findDestinationCollisions([a, b]).size).toBe(0);
  });
});
