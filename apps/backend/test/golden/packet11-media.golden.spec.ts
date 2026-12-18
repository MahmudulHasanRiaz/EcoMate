import { MediaDrizzleRepository } from '../../src/media/media-drizzle.repository';
import { assertZeroDiff } from './canonical';
import {
  bootPacket10,
  expectRlsPosture,
  TENANT_A,
  TENANT_B,
  W,
  type Packet10Db,
} from './packet10-harness';

/**
 * Golden equivalence + isolation, packet11-D media reads
 * expansion ('media.reads'): getAttachments, listFolderRows,
 * operatorMediaStats, resolveDerivatives on real embedded PG.
 * New path = repository on DatabaseService.withTenant
 * (tenant_id = $1 + RLS). Old-shape = parameterized SQL with
 * the tenant GUC only, no tenant predicate — what Prisma
 * executes under RLS alone (its entity/resolver queries carry
 * no tenant filter). Zero diff required; ordering pinned
 * where the repository stabilises Prisma's unspecified order
 * (attachments createdAt/id, entities id, derivatives id).
 *
 * Seeds: two tenants, overlapping names/slugs/urls/folders,
 * Bangla text, SQL NULL vs JSON 'null' derivativeManifest,
 * attachments of every entityType incl. storefront + a
 * dangling product id, a corrupt cross-tenant attachment
 * target (A attachment -> B product: must not resolve) and a
 * corrupt cross-tenant variant->product link (product: null).
 * No Decimal column is read by this closure; products Decimal
 * exactness stays with packet9-products golden.
 */

const TABLES = [
  'Media',
  'MediaAttachment',
  'MediaFolder',
  'Product',
  'Combo',
  'Category',
  'ProductVariant',
];

let h: Packet10Db;
let repo: MediaDrizzleRepository;

const mediaRow = (
  id: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  filename: `${id}.jpg`,
  url: `/api/files?key=${id}`,
  mimeType: 'image/jpeg',
  size: 100,
  hash: null,
  alt: null,
  width: null,
  height: null,
  sourceUrl: null,
  uploadedBy: null,
  processingStatus: 'READY',
  processingError: null,
  derivativeManifest: null,
  blurUrl: null,
  folder: '',
  createdAt: W('2026-02-01'),
  updatedAt: W('2026-02-02'),
  ...extra,
});

async function seedAll(): Promise<void> {
  await h.seed(TENANT_A, 'Product', [
    { id: 'prod-a1', name: 'পাঞ্জাবি', slug: 'panjabi' },
    { id: 'prod-a2', name: 'Plain', slug: 'plain' },
  ]);
  await h.seed(TENANT_B, 'Product', [
    { id: 'prod-b1', name: 'B পাঞ্জাবি', slug: 'panjabi' },
  ]);
  await h.seed(TENANT_A, 'Combo', [{ id: 'combo-a1', name: 'Eid Set' }]);
  await h.seed(TENANT_B, 'Combo', [{ id: 'combo-b1', name: 'Eid Set' }]);
  await h.seed(TENANT_A, 'Category', [{ id: 'cat-a1', name: 'Footwear' }]);
  await h.seed(TENANT_A, 'ProductVariant', [
    { id: 'var-a1', productId: 'prod-a1', sku: 'SKU-M' },
    // Corrupt cross-tenant link: variant in A, product in B.
    { id: 'var-a2', productId: 'prod-b1', sku: 'SKU-CORRUPT' },
  ]);
  await h.seed(TENANT_A, 'Media', [
    mediaRow('m-a1', {
      folder: 'products/summer',
      derivativeManifest: JSON.stringify({ small: '/d/a1.webp' }),
      blurUrl: '/d/a1-blur',
    }),
    mediaRow('m-a2', {
      folder: 'products',
      mimeType: 'video/mp4',
      size: 250,
      // JSON 'null' (not SQL NULL): both paths surface JS null.
      derivativeManifest: 'null',
    }),
    mediaRow('m-a3', { folder: '', mimeType: 'application/pdf', size: 7 }),
    mediaRow('m-a4', {
      folder: 'custom/nested',
      url: '/api/files?key=shared',
      derivativeManifest: JSON.stringify({ small: '/d/shared-a.webp' }),
    }),
  ]);
  await h.seed(TENANT_B, 'Media', [
    mediaRow('m-b1', {
      folder: 'products/summer',
      url: '/api/files?key=shared',
      derivativeManifest: JSON.stringify({ small: '/d/shared-b.webp' }),
      size: 999,
    }),
  ]);
  const att = (
    id: string,
    entityType: string,
    entityId: string,
    day: string,
  ) => ({
    id,
    mediaId: 'm-a1',
    entityType,
    entityId,
    createdAt: W(day),
  });
  await h.seed(TENANT_A, 'MediaAttachment', [
    att('att-2', 'combo', 'combo-a1', '2026-02-02'),
    att('att-1', 'product', 'prod-a1', '2026-02-01'),
    att('att-3', 'category', 'cat-a1', '2026-02-03'),
    att('att-4', 'variant', 'var-a1', '2026-02-04'),
    att('att-5', 'variant', 'var-a2', '2026-02-05'),
    att('att-6', 'storefront', 'hero', '2026-02-06'),
    att('att-7', 'product', 'prod-gone', '2026-02-07'),
    // Corrupt cross-tenant target: must never resolve to B's row.
    att('att-8', 'product', 'prod-b1', '2026-02-08'),
  ]);
  await h.seed(TENANT_B, 'MediaAttachment', [
    {
      id: 'att-b1',
      mediaId: 'm-b1',
      entityType: 'product',
      entityId: 'prod-b1',
      createdAt: W('2026-02-01'),
    },
  ]);
  await h.seed(TENANT_A, 'MediaFolder', [
    { id: 'f-a1', path: 'custom/nested', createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
    { id: 'f-a2', path: 'empty-folder', createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
  ]);
  await h.seed(TENANT_B, 'MediaFolder', [
    { id: 'f-b1', path: 'b-only', createdAt: W('2026-02-01'), updatedAt: W('2026-02-01') },
  ]);
}

beforeAll(async () => {
  h = await bootPacket10('packet11-media-schema.sql', 'packet11-media');
  repo = new MediaDrizzleRepository(h.db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await h?.stop();
});

describe('packet11-D media reads golden', () => {
  it('RLS posture: FORCE + policy on all tables, no-GUC read sees 0', async () => {
    await expectRlsPosture(h, TABLES, 'Media');
  });

  it('getAttachments zero-diff vs old-shape (RLS only), corrupt targets unresolved', async () => {
    const bundle = await repo.getAttachments(TENANT_A, 'm-a1');
    expect(bundle).not.toBeNull();

    const oldAttachments = await h.oldQuery(
      TENANT_A,
      `SELECT tenant_id AS "tenantId", id, "mediaId", "entityType", "entityId",
              ("createdAt" AT TIME ZONE 'UTC') AS "createdAt"
       FROM "MediaAttachment" WHERE "mediaId" = $1
       ORDER BY "createdAt" ASC, id ASC`,
      ['m-a1'],
    );
    assertZeroDiff('attachments', oldAttachments, bundle!.attachments);

    const oldProducts = await h.oldQuery(
      TENANT_A,
      `SELECT id, name, slug FROM "Product"
       WHERE id = ANY($1::text[]) ORDER BY id ASC`,
      [['prod-a1', 'prod-gone', 'prod-b1']],
    );
    assertZeroDiff('attachment products', oldProducts, bundle!.products);
    // Cross-tenant + dangling targets absent on the new path.
    expect(bundle!.products.map((p) => p.id)).toEqual(['prod-a1']);

    const oldCombos = await h.oldQuery(
      TENANT_A,
      `SELECT id, name FROM "Combo" WHERE id = ANY($1::text[]) ORDER BY id ASC`,
      [['combo-a1']],
    );
    assertZeroDiff('attachment combos', oldCombos, bundle!.combos);

    const oldCategories = await h.oldQuery(
      TENANT_A,
      `SELECT id, name FROM "Category" WHERE id = ANY($1::text[]) ORDER BY id ASC`,
      [['cat-a1']],
    );
    assertZeroDiff('attachment categories', oldCategories, bundle!.categories);

    const oldVariants = await h.oldQuery(
      TENANT_A,
      `SELECT v.id, v.sku, p.name AS "productName"
       FROM "ProductVariant" v
       LEFT JOIN "Product" p ON p.id = v."productId"
       WHERE v.id = ANY($1::text[]) ORDER BY v.id ASC`,
      [['var-a1', 'var-a2']],
    );
    assertZeroDiff(
      'attachment variants',
      oldVariants.map((r) => ({
        id: r.id,
        sku: r.sku,
        product: r.productName == null ? null : { name: r.productName },
      })),
      bundle!.variants,
    );
    // Corrupt cross-tenant variant->product reads product: null.
    expect(bundle!.variants).toEqual([
      { id: 'var-a1', sku: 'SKU-M', product: { name: 'পাঞ্জাবি' } },
      { id: 'var-a2', sku: 'SKU-CORRUPT', product: null },
    ]);
  });

  it('getAttachments isolation: B media invisible to A and vice versa', async () => {
    await expect(repo.getAttachments(TENANT_A, 'm-b1')).resolves.toBeNull();
    await expect(repo.getAttachments(TENANT_B, 'm-a1')).resolves.toBeNull();
    const b = await repo.getAttachments(TENANT_B, 'm-b1');
    expect(b!.products).toEqual([
      { id: 'prod-b1', name: 'B পাঞ্জাবি', slug: 'panjabi' },
    ]);
  });

  it('listFolderRows zero-diff (as sets) + isolation', async () => {
    const rows = await repo.listFolderRows(TENANT_A);
    const oldFolders = await h.oldQuery(
      TENANT_A,
      'SELECT path FROM "MediaFolder"',
      [],
    );
    const oldMedia = await h.oldQuery(TENANT_A, 'SELECT folder FROM "Media"', []);
    assertZeroDiff(
      'folder paths',
      oldFolders.map((r) => r.path).sort(),
      [...rows.folderPaths].sort(),
    );
    assertZeroDiff(
      'media folders',
      oldMedia.map((r) => r.folder).sort(),
      [...rows.mediaFolders].sort(),
    );
    expect(rows.folderPaths).not.toContain('b-only');

    const b = await repo.listFolderRows(TENANT_B);
    expect(b.folderPaths).toEqual(['b-only']);
    expect(b.mediaFolders).toEqual(['products/summer']);
  });

  it('operatorMediaStats zero-diff (as multiset) + isolation', async () => {
    const stats = await repo.operatorMediaStats(TENANT_A);
    const old = await h.oldQuery(
      TENANT_A,
      'SELECT "mimeType", size FROM "Media"',
      [],
    );
    const key = (r: { mimeType: unknown; size: unknown }) =>
      `${r.mimeType}:${r.size}`;
    assertZeroDiff(
      'operator stats',
      old.map(key).sort(),
      stats.map(key).sort(),
    );
    expect(stats.reduce((sum, r) => sum + r.size, 0)).toBe(457);

    const b = await repo.operatorMediaStats(TENANT_B);
    expect(b).toEqual([{ mimeType: 'image/jpeg', size: 999 }]);
  });

  it('resolveDerivatives zero-diff, JSON null, shared-url isolation', async () => {
    const urls = [
      '/api/files?key=m-a1',
      '/api/files?key=m-a2',
      '/api/files?key=shared',
      '/api/files?key=missing',
    ];
    const rows = await repo.resolveDerivatives(TENANT_A, urls);
    const old = await h.oldQuery(
      TENANT_A,
      `SELECT url, "derivativeManifest", "blurUrl",
              ("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"
       FROM "Media" WHERE url = ANY($1::text[]) ORDER BY id ASC`,
      [urls],
    );
    assertZeroDiff('derivatives', old, rows);
    // Shared url resolves to A's manifest, never B's.
    const shared = rows.find((r) => r.url === '/api/files?key=shared');
    expect(shared!.derivativeManifest).toEqual({ small: '/d/shared-a.webp' });
    // JSON 'null' manifest surfaces as JS null.
    const jsonNull = rows.find((r) => r.url === '/api/files?key=m-a2');
    expect(jsonNull!.derivativeManifest).toBeNull();

    const b = await repo.resolveDerivatives(TENANT_B, [
      '/api/files?key=shared',
      '/api/files?key=m-a1',
    ]);
    expect(b).toHaveLength(1);
    expect(b[0].derivativeManifest).toEqual({ small: '/d/shared-b.webp' });

    await expect(repo.resolveDerivatives(TENANT_A, [])).resolves.toEqual([]);
  });
});
