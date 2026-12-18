import { StoresDrizzleRepository } from '../../src/stores/stores-drizzle.repository';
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
 * Packet15 stores golden (same 'stores.reads' key, flag OFF):
 * +16 sites — storeListAggregates (5), ruleMatchedInputs (4),
 * importBatchMeta/importReasonRows/importSkips (7 call sites).
 * Real embedded PG, zero-diff vs old-shape SQL (tenant GUC
 * only, no tenant predicate — Prisma under RLS alone),
 * isolation negatives, secret columns seeded never returned.
 */

const TABLES = [
  'Store', 'Product', 'Category', 'ProductCategory',
  'ProductStoreAssignment', 'StoreProductMapping', 'SyncRunItem',
  'Order', 'StoreAvailabilityRule', 'SyncRun', 'StoreSyncIssue',
  'StoreProductImportSkip',
];
const TENANT_C = '33333333-3333-4333-8333-333333333333';
let h: Packet10Db;
let stores: StoresDrizzleRepository;
const old = (sql: string, params: unknown[] = []) => h.oldQuery(TENANT_A, sql, params);
const zd = (label: string, a: unknown, b: unknown) => assertZeroDiff(label, a, b);

async function seedAll() {
  await h.seed(TENANT_A, 'Store', [
    { id: 'store-1', kind: 'WOOCOMMERCE', name: 'Shop A', status: 'CONNECTED', healthState: 'HEALTHY', identityFingerprint: 'SECRET-A', settings: { k: 'SECRET-A' }, capabilities: { x: 1 }, createdAt: W('2026-12-01') },
    { id: 'store-2', kind: 'SHOPIFY', name: 'Shop A2', status: 'CONNECTED', healthState: 'HEALTHY', createdAt: W('2026-12-01') },
    { id: 'store-native', kind: 'NATIVE', name: 'Native', status: 'CONNECTED', healthState: 'HEALTHY', createdAt: W('2026-12-01') },
  ]);
  await h.seed(TENANT_B, 'Store', [
    { id: 'store-1', kind: 'SHOPIFY', name: 'Shop B', status: 'CONNECTED', healthState: 'HEALTHY', identityFingerprint: 'SECRET-B', settings: { k: 'SECRET-B' }, createdAt: W('2026-12-01') },
    { id: 'store-b-only', kind: 'CUSTOM', name: 'B only', status: 'CONNECTED', healthState: 'HEALTHY', createdAt: W('2026-12-01') },
  ]);
  await h.seed(TENANT_A, 'Order', [
    { id: 'ord-1', storeId: 'store-1', createdAt: W('2026-12-17') },
    { id: 'ord-2', storeId: 'store-1', createdAt: W('2026-12-17') },
    { id: 'ord-3', storeId: 'store-1', createdAt: W('2026-12-16') },
    { id: 'ord-4', storeId: 'store-2', createdAt: W('2026-12-17') },
  ]);
  await h.seed(TENANT_B, 'Order', [
    { id: 'ord-1', storeId: 'store-1', createdAt: W('2026-12-17') },
  ]);
  await h.seed(TENANT_A, 'ProductStoreAssignment', [
    { id: 'a-1', storeId: 'store-1', productId: 'prod-1', available: true },
    { id: 'a-2', storeId: 'store-1', productId: 'prod-2', available: true },
    { id: 'a-3', storeId: 'store-1', productId: 'prod-3', available: false },
    { id: 'a-4', storeId: 'store-2', productId: 'prod-1', available: true },
  ]);
  await h.seed(TENANT_B, 'ProductStoreAssignment', [
    { id: 'a-1', storeId: 'store-1', productId: 'prod-b', available: true },
  ]);
  await h.seed(TENANT_A, 'StoreProductMapping', [
    { id: 'm-1', storeId: 'store-1', productId: 'prod-2' },
    { id: 'm-2', storeId: 'store-1', productId: 'prod-4' },
  ]);
  await h.seed(TENANT_A, 'SyncRun', [
    { id: 'run-1', scope: 'PRODUCT', status: 'SUCCESS', triggerType: 'MANUAL', storeId: 'store-1', startedAt: W('2026-12-02'), finishedAt: W('2026-12-03'), createdAt: W('2026-12-02') },
    { id: 'run-2', scope: 'PRODUCT', status: 'FAILED', triggerType: 'MANUAL', storeId: 'store-1', startedAt: W('2026-12-02'), finishedAt: null, createdAt: W('2026-12-02') },
    { id: 'batch-1', scope: 'PRODUCT_IMPORT', status: 'SUCCESS', triggerType: 'MANUAL', storeId: 'store-1', metadata: { import: { imageJobsTotal: 5 } }, startedAt: W('2026-12-04'), createdAt: W('2026-12-04') },
    { id: 'child-1', scope: 'PRODUCT_IMPORT', status: 'SUCCESS', triggerType: 'MANUAL', storeId: 'store-1', parentRunId: 'batch-1', startedAt: W('2026-12-05'), createdAt: W('2026-12-05') },
  ]);
  await h.seed(TENANT_B, 'SyncRun', [
    { id: 'batch-1', scope: 'PRODUCT_IMPORT', status: 'FAILED', triggerType: 'MANUAL', storeId: 'store-1', metadata: { import: { imageJobsTotal: 99 } }, startedAt: W('2026-12-04'), createdAt: W('2026-12-04') },
  ]);
  await h.seed(TENANT_A, 'StoreSyncIssue', [
    { id: 'i-1', storeId: 'store-1', code: 'X', objectType: 'PRODUCT', message: 'boom', productId: null, field: null, status: 'OPEN', occurrences: 1, firstSeenAt: W('2026-12-02'), lastSeenAt: W('2026-12-03') },
    { id: 'i-2', storeId: 'store-1', code: 'Y', objectType: 'PRODUCT', message: 'done', status: 'RESOLVED', occurrences: 1, firstSeenAt: W('2026-12-02'), lastSeenAt: W('2026-12-04') },
  ]);
  await h.seed(TENANT_A, 'Category', [
    { id: 'cat-1', name: 'Root', slug: 'root', parentId: null },
    { id: 'cat-2', name: 'Child', slug: 'child', parentId: 'cat-1' },
  ]);
  await h.seed(TENANT_A, 'StoreAvailabilityRule', [
    { id: 'rule-1', storeId: 'store-1', categoryId: 'cat-1', available: true, inheritFromParent: false, createdAt: W('2026-12-01'), updatedAt: W('2026-12-01') },
  ]);
  await h.seed(TENANT_A, 'Product', [
    { id: 'prod-1', name: 'P1', slug: 'p1', categoryId: 'cat-1', isActive: true, status: 'active', createdAt: W('2026-12-01') },
    { id: 'prod-2', name: 'P2', slug: 'p2', categoryId: 'cat-2', isActive: true, status: 'active', createdAt: W('2026-12-02') },
    { id: 'prod-3', name: 'P3', slug: 'p3', categoryId: 'cat-1', isActive: true, status: 'active', createdAt: W('2026-12-03') },
    { id: 'prod-4', name: 'P4', slug: 'p4', categoryId: 'cat-1', isActive: true, status: 'draft', createdAt: W('2026-12-04') },
    { id: 'prod-5', name: 'P5', slug: 'p5', categoryId: 'cat-1', isActive: false, status: 'active', createdAt: W('2026-12-05') },
    { id: 'prod-6', name: 'P6', slug: 'p6', categoryId: 'cat-1', isActive: true, status: 'active', createdAt: W('2026-12-06') },
  ]);
  await h.seed(TENANT_B, 'Product', [
    { id: 'prod-1', name: 'PB', slug: 'pb', categoryId: 'cat-1', isActive: true, status: 'active', createdAt: W('2026-12-01') },
  ]);
  await h.seed(TENANT_A, 'ProductCategory', [
    { productId: 'prod-2', categoryId: 'cat-1' },
  ]);
  await h.seed(TENANT_A, 'SyncRunItem', [
    { id: 'it-1', runId: 'batch-1', storeId: 'store-1', objectType: 'PRODUCT', status: 'SUCCESS', reason: 'CREATED', createdAt: W('2026-12-04') },
    { id: 'it-2', runId: 'child-1', storeId: 'store-1', objectType: 'PRODUCT', status: 'SUCCESS', reason: 'CREATED', createdAt: W('2026-12-05') },
    { id: 'it-3', runId: 'batch-1', storeId: 'store-1', objectType: 'PRODUCT', status: 'SKIPPED', reason: null, createdAt: W('2026-12-04') },
    { id: 'it-4', runId: 'child-1', storeId: 'store-1', objectType: 'MEDIA', status: 'SUCCESS', reason: 'IMAGES_OK:4', createdAt: W('2026-12-05') },
    { id: 'it-5', runId: 'run-1', storeId: 'store-1', objectType: 'PRODUCT', status: 'SUCCESS', reason: 'OTHER', createdAt: W('2026-12-02') },
  ]);
  await h.seed(TENANT_B, 'SyncRunItem', [
    { id: 'it-1', runId: 'batch-1', storeId: 'store-1', objectType: 'PRODUCT', status: 'FAILED', reason: 'B-ONLY', createdAt: W('2026-12-04') },
  ]);
  await h.seed(TENANT_A, 'StoreProductImportSkip', [
    { id: 'skip-1', storeId: 'store-1', externalId: 'ext-1', note: 'skip A', skippedBy: 'user-1', skippedAt: W('2026-12-03') },
    { id: 'skip-2', storeId: 'store-1', externalId: 'ext-2', note: null, skippedBy: null, skippedAt: W('2026-12-02') },
  ]);
  await h.seed(TENANT_B, 'StoreProductImportSkip', [
    { id: 'skip-1', storeId: 'store-1', externalId: 'ext-b', note: 'skip B', skippedBy: 'user-b', skippedAt: W('2026-12-03') },
  ]);
}

beforeAll(async () => {
  h = await bootPacket10('packet15-stores-schema.sql', 'packet15-stores');
  stores = new StoresDrizzleRepository(h.db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await h?.stop();
});

describe('packet15 stores golden', () => {
  it('RLS posture FORCE + policy', async () => {
    await expectRlsPosture(h, TABLES, 'Store');
  });

  it('storeListAggregates zero-diff + isolation + no secrets', async () => {
    const start = new Date('2026-12-16T18:00:00.000Z'); // Dhaka 12-17 00:00
    const agg = await stores.storeListAggregates(TENANT_A, ['store-1', 'store-2'], start);
    zd('orders', await old(
      `SELECT "storeId", count(*)::int AS "_count" FROM "Order"
       WHERE "storeId" = ANY($1::text[]) AND "createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC')
       GROUP BY "storeId" ORDER BY "storeId"`,
      [['store-1', 'store-2'], start.toISOString()],
    ), [...agg.orders].sort((a, b) => String(a.storeId).localeCompare(String(b.storeId))));
    expect(agg.orders).toContainEqual({ storeId: 'store-1', _count: 2 });
    zd('assignments', await old(
      `SELECT "storeId", "productId" FROM "ProductStoreAssignment"
       WHERE "storeId" = ANY($1::text[]) AND available = true ORDER BY id ASC LIMIT 10000`,
      [['store-1', 'store-2']],
    ), agg.assignments);
    zd('mappings', await old(
      `SELECT "storeId", "productId" FROM "StoreProductMapping"
       WHERE "storeId" = ANY($1::text[]) ORDER BY id ASC LIMIT 10000`,
      [['store-1', 'store-2']],
    ), agg.mappings);
    zd('runs', await old(
      `SELECT "storeId", status::text AS status,
       ("startedAt" AT TIME ZONE 'UTC') AS "startedAt",
       ("finishedAt" AT TIME ZONE 'UTC') AS "finishedAt" FROM "SyncRun"
       WHERE "storeId" = ANY($1::text[]) ORDER BY "startedAt" DESC, id DESC LIMIT 28`,
      [['store-1', 'store-2']],
    ), agg.runs);
    zd('issues', await old(
      `SELECT "storeId", code, message, "productId", field, status::text AS status
       FROM "StoreSyncIssue" WHERE "storeId" = ANY($1::text[]) AND status = 'OPEN'
       ORDER BY "lastSeenAt" DESC, id DESC LIMIT 500`,
      [['store-1', 'store-2']],
    ), agg.issues);
    const aggB = await stores.storeListAggregates(TENANT_B, ['store-1'], start);
    expect(aggB.orders).toEqual([{ storeId: 'store-1', _count: 1 }]);
    const aggC = await stores.storeListAggregates(TENANT_C, ['store-1'], start);
    expect(aggC).toEqual({ orders: [], assignments: [], mappings: [], runs: [], issues: [] });
    expect(JSON.stringify(agg)).not.toContain('SECRET');
  });

  it('ruleMatchedInputs zero-diff, none-assignment, fail-soft, isolation', async () => {
    const inputs = await stores.ruleMatchedInputs(TENANT_A, 'store-1', 1000);
    expect(inputs.storeKind).toBe('WOOCOMMERCE');
    expect(inputs.rules).toHaveLength(1);
    // prod-1/prod-2 assigned, prod-3 rowed (OFF), prod-4 draft,
    // prod-5 inactive -> only prod-6 is a rule candidate.
    expect(inputs.candidates).toEqual([
      { id: 'prod-6', categoryId: 'cat-1', productCategories: [] },
    ]);
    zd('categories', await old('SELECT id, "parentId" FROM "Category"'), inputs.categories);
    expect((await stores.ruleMatchedInputs(TENANT_A, 'store-native', 10)).storeKind).toBe('NATIVE');
    expect((await stores.ruleMatchedInputs(TENANT_A, 'missing', 10)).storeKind).toBeNull();
    expect((await stores.ruleMatchedInputs(TENANT_A, 'store-2', 10)).rules).toEqual([]);
    const inputsB = await stores.ruleMatchedInputs(TENANT_B, 'store-1', 10);
    expect(inputsB.storeKind).toBe('SHOPIFY');
    expect(inputsB.rules).toEqual([]); // B has no rules; A's never leak
    expect(JSON.stringify(inputs)).not.toContain('SECRET');
  });

  it('import reads zero-diff + isolation + missing', async () => {
    const meta = await stores.importBatchMeta(TENANT_A, 'batch-1');
    zd('batchMeta', (await old(
      'SELECT metadata, "storeId" FROM "SyncRun" WHERE id = $1', ['batch-1'],
    ))[0], meta);
    expect(await stores.importBatchMeta(TENANT_A, 'missing')).toBeNull();
    expect((await stores.importBatchMeta(TENANT_B, 'batch-1'))?.metadata)
      .toEqual({ import: { imageJobsTotal: 99 } });

    const rows = await stores.importReasonRows(TENANT_A, 'batch-1');
    expect(rows).toEqual([
      { reason: '', count: 1 },
      { reason: 'CREATED', count: 2 },
      { reason: 'IMAGES_OK:4', count: 1 },
    ]);
    expect(await stores.importReasonRows(TENANT_B, 'batch-1'))
      .toEqual([{ reason: 'B-ONLY', count: 1 }]);
    expect(await stores.importReasonRows(TENANT_C, 'batch-1')).toEqual([]);

    const skips = await stores.importSkips(TENANT_A, 'store-1');
    zd('skips', await old(
      `SELECT "externalId", note, "skippedBy",
       ("skippedAt" AT TIME ZONE 'UTC') AS "skippedAt"
       FROM "StoreProductImportSkip" WHERE "storeId" = $1
       ORDER BY "skippedAt" DESC, id DESC LIMIT 200`, ['store-1'],
    ), skips);
    expect((await stores.importSkips(TENANT_B, 'store-1'))[0].externalId).toBe('ext-b');
    expect(await stores.importSkips(TENANT_C, 'store-1')).toEqual([]);
  });
});
