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
 * Golden equivalence + isolation, packet10 owed golden:
 * 'stores.reads' sync-ops cluster (26 Prisma sites). Every
 * public repository method exercised on real embedded PG;
 * core list/detail reads zero-diff vs old-shape SQL (GUC only,
 * no tenant predicate — Prisma+RLS), the rest exact-shape
 * assertions from the seed. Cross-tenant same-id rows in B
 * must never surface for A (and vice versa). No credential /
 * settings column is ever selected (asserted on healthStores).
 */

const TABLES = [
  'Brand', 'Category', 'Product', 'ProductStoreFieldState',
  'ProductVariant', 'Store', 'StoreCategoryMapping',
  'StoreHealthCheck', 'StoreProductMapping', 'StoreSyncIssue',
  'SyncAttempt', 'SyncRun', 'SyncRunItem', 'User',
];

let h: Packet10Db;
let repo: StoresDrizzleRepository;

async function seedAll(): Promise<void> {
  await h.seed(TENANT_A, 'Store', [
    { id: 'store-a1', kind: 'WOOCOMMERCE', name: 'Alpha Store', status: 'CONNECTED', healthState: 'HEALTHY', lastSyncAt: W('2026-02-09'), lastHealthCheckAt: W('2026-02-09'), lastError: null, settings: { secret: 'no' }, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'store-a2', kind: 'SHOPIFY', name: 'Beta Store', status: 'ATTENTION_REQUIRED', healthState: 'ERROR', lastSyncAt: null, lastHealthCheckAt: null, lastError: 'boom', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
    { id: 'store-native', kind: 'NATIVE', name: 'Native', status: 'CONNECTED', healthState: 'HEALTHY', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'Store', [
    { id: 'store-a1', kind: 'CUSTOM', name: 'B Store', status: 'CONNECTED', healthState: 'HEALTHY', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'Product', [
    { id: 'prod-a1', name: 'পাঞ্জাবি', slug: 'panjabi', type: 'variable', basePrice: '1500.50', salePrice: '1200.00', effectivePrice: '1200.00', sku: 'SKU-1', stock: 7, availabilityMode: 'MANAGED_STOCK', standardCost: '800.25', categoryId: 'cat-a1', brandId: 'brand-a1', tags: ['eid'], images: [], isFeatured: true, isActive: true, status: 'active', manageStock: true, syncManagedStock: false, reservedStock: 1, createdAt: W('2026-01-02'), updatedAt: W('2026-01-03') },
    { id: 'prod-a2', name: 'Plain', slug: 'plain', type: 'simple', basePrice: '100.00', effectivePrice: '100.00', sku: null, stock: 0, availabilityMode: 'ALWAYS_IN_STOCK', isActive: true, status: 'active', createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
  ]);
  await h.seed(TENANT_B, 'Product', [
    { id: 'prod-a1', name: 'B Product', slug: 'b', type: 'simple', basePrice: '1.00', effectivePrice: '1.00', sku: 'B-SKU', stock: 99, availabilityMode: 'MANAGED_STOCK', isActive: true, status: 'active', createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
  ]);
  await h.seed(TENANT_A, 'ProductVariant', [
    { id: 'var-a2', productId: 'prod-a1', sku: 'SKU-1-L', sortOrder: 2, price: '1600.00', stock: 3, isActive: true, reservedStock: 0, createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
    { id: 'var-a1', productId: 'prod-a1', sku: 'SKU-1-M', sortOrder: 1, price: '1500.50', salePrice: '1200.00', stock: 4, standardCost: '800.25', isActive: true, reservedStock: 1, createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
  ]);
  await h.seed(TENANT_B, 'ProductVariant', [
    { id: 'var-b1', productId: 'prod-a1', sku: 'B-VAR', sortOrder: 0, price: '2.00', stock: 5, isActive: true, createdAt: W('2026-01-02'), updatedAt: W('2026-01-02') },
  ]);
  await h.seed(TENANT_A, 'Category', [
    { id: 'cat-a1', name: 'Panjabi', slug: 'panjabi', sortOrder: 1, isActive: true, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'Brand', [
    { id: 'brand-a1', name: 'ZAMMAM', slug: 'zammam', isActive: true, createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_A, 'StoreCategoryMapping', [
    { id: 'scm-a1', storeId: 'store-a1', categoryId: 'cat-a1', externalTermId: '42', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  const run = (id: string, storeId: string, scope: string, status: string, started: string, extra: Record<string, unknown> = {}) => ({
    id, scope, status, triggerType: 'MANUAL', storeId, initiatedById: 'user-a1',
    windowDays: 7, createdCount: 1, updatedCount: 2, skippedCount: 0, failedCount: 0,
    totalCount: 3, correlationId: `corr-${id}`, metadata: { k: 1 },
    startedAt: W(started), finishedAt: W(started), createdAt: W(started), ...extra,
  });
  await h.seed(TENANT_A, 'SyncRun', [
    run('run-a1', 'store-a1', 'PRODUCT', 'SUCCESS', '2026-02-01'),
    run('run-a2', 'store-a1', 'STOCK', 'RUNNING', '2026-02-05', { finishedAt: null }),
    run('run-a3', 'store-a2', 'PRODUCT', 'FAILED', '2026-02-05'),
    run('run-maint', 'store-a1', 'MAINTENANCE', 'SUCCESS', '2026-02-08'),
    run('run-maint-old', 'store-a1', 'MAINTENANCE', 'SUCCESS', '2026-01-08'),
  ]);
  await h.seed(TENANT_B, 'SyncRun', [
    run('run-a1', 'store-a1', 'PRODUCT', 'SUCCESS', '2026-02-02'),
  ]);
  const item = (id: string, runId: string, created: string, extra: Record<string, unknown> = {}) => ({
    id, runId, storeId: 'store-a1', productId: 'prod-a1', objectType: 'PRODUCT',
    externalObjectId: 'ext-1', status: 'SUCCESS', reason: 'sync', field: 'price',
    auditLevel: 'full', durationMs: 12, createdAt: W(created), updatedAt: W(created), ...extra,
  });
  await h.seed(TENANT_A, 'SyncRunItem', [
    item('item-a1', 'run-a1', '2026-02-01'),
    item('item-a2', 'run-a1', '2026-02-01', { status: 'FAILED', reason: 'override:price' }),
    item('item-a3', 'run-a2', '2026-02-05', { objectType: 'VARIANT', reason: 'override:stock', storeId: 'store-a2' }),
  ]);
  await h.seed(TENANT_B, 'SyncRunItem', [item('item-b1', 'run-a1', '2026-02-02')]);
  await h.seed(TENANT_A, 'StoreSyncIssue', [
    { id: 'issue-a1', storeId: 'store-a1', code: 'PRICE_DRIFT', objectType: 'PRODUCT', objectKey: 'ext-1', productId: 'prod-a1', field: 'price', message: 'drift', status: 'OPEN', occurrences: 3, firstSeenAt: W('2026-02-01'), lastSeenAt: W('2026-02-06') },
    { id: 'issue-a2', storeId: 'store-a1', code: 'IMG', objectType: 'MEDIA', objectKey: 'ext-2', productId: null, field: null, message: 'missing', status: 'RESOLVED', occurrences: 1, firstSeenAt: W('2026-02-01'), lastSeenAt: W('2026-02-02'), resolvedAt: W('2026-02-03'), resolveNote: 'fixed' },
    { id: 'issue-a3', storeId: 'store-a2', code: 'PRICE_DRIFT', objectType: 'PRODUCT', objectKey: 'ext-9', productId: 'prod-a2', field: 'price', message: 'drift2', status: 'OPEN', occurrences: 1, firstSeenAt: W('2026-02-04'), lastSeenAt: W('2026-02-04') },
  ]);
  await h.seed(TENANT_A, 'ProductStoreFieldState', [
    { id: 'fs-a1', storeId: 'store-a1', productId: 'prod-a1', field: 'price', ownership: 'EXTERNAL', baselineHash: 'h1', externalHash: 'h2', externalValue: { price: 999 }, evidence: 'PLUGIN', lastPushedAt: W('2026-02-01'), createdAt: W('2026-01-05'), updatedAt: W('2026-02-06') },
    { id: 'fs-a2', storeId: 'store-a1', productId: 'prod-a1', field: 'stock', ownership: 'CONFLICT', evidence: 'INFERRED', createdAt: W('2026-01-05'), updatedAt: W('2026-02-07') },
    { id: 'fs-a3', storeId: 'store-a1', productId: 'prod-a1', field: 'name', ownership: 'ECOMATE', evidence: 'PLUGIN', createdAt: W('2026-01-05'), updatedAt: W('2026-02-08') },
  ]);
  await h.seed(TENANT_B, 'ProductStoreFieldState', [
    { id: 'fs-b1', storeId: 'store-a1', productId: 'prod-a1', field: 'price', ownership: 'EXTERNAL', evidence: 'PLUGIN', createdAt: W('2026-01-05'), updatedAt: W('2026-02-09') },
  ]);
  await h.seed(TENANT_A, 'StoreProductMapping', [
    { id: 'map-a1', storeId: 'store-a1', productId: 'prod-a1', externalId: 'ext-1', externalUrl: 'https://x/1', origin: 'PUSH', lastEvaluatedVersion: 'v3', createdAt: W('2026-01-05'), updatedAt: W('2026-02-01') },
  ]);
  await h.seed(TENANT_A, 'SyncAttempt', [
    { id: 'att-a1', runId: 'run-a1', storeId: 'store-a1', objectType: 'PRODUCT', objectKey: 'ext-1', productId: 'prod-a1', field: 'price', attemptNo: 1, status: 'SUCCESS', createdAt: W('2026-02-01') },
    { id: 'att-a2', runId: 'run-a2', storeId: 'store-a1', objectType: 'PRODUCT', objectKey: 'ext-1', productId: 'prod-a1', field: 'price', attemptNo: 2, status: 'FAILED', errorCategory: 'NET', errorMessage: 'timeout', nextRetryAt: W('2026-02-10'), createdAt: W('2026-02-09') },
    { id: 'att-old', runId: 'run-a1', storeId: 'store-a1', objectType: 'PRODUCT', objectKey: 'ext-1', attemptNo: 1, status: 'SUCCESS', createdAt: W('2025-01-01') },
  ]);
  await h.seed(TENANT_A, 'StoreHealthCheck', [
    { id: 'hc-a1', storeId: 'store-a1', state: 'ERROR', reason: 'old', reachable: false, authenticated: false, permissionsOk: false, mediaReachable: false, detail: {}, checkedAt: W('2026-02-01') },
    { id: 'hc-a2', storeId: 'store-a1', state: 'HEALTHY', reason: null, reachable: true, authenticated: true, permissionsOk: true, mediaReachable: true, detail: { ms: 5 }, checkedAt: W('2026-02-09') },
    { id: 'hc-a3', storeId: 'store-a2', state: 'ERROR', reason: 'auth', reachable: true, authenticated: false, permissionsOk: false, mediaReachable: true, detail: {}, checkedAt: W('2026-02-09') },
  ]);
  await h.seed(TENANT_A, 'User', [
    { id: 'user-a1', firstName: 'Arif', lastName: 'Hossain', email: 'arif@x.test', betterAuthUserId: 'ba-a1', status: 'active', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
  await h.seed(TENANT_B, 'User', [
    { id: 'user-a1', firstName: 'B', lastName: 'User', email: 'b@x.test', betterAuthUserId: 'ba-a1', status: 'active', createdAt: W('2026-01-01'), updatedAt: W('2026-01-01') },
  ]);
}

beforeAll(async () => {
  h = await bootPacket10('packet10-stores-schema.sql', 'packet10-stores');
  repo = new StoresDrizzleRepository(h.db);
  await seedAll();
}, 120_000);

afterAll(async () => {
  await h?.stop();
}, 60_000);

describe('stores.reads golden', () => {
  it('names lookups: own rows only, same-id B rows invisible', async () => {
    expect(await repo.storeNames(TENANT_A, ['store-a1', 'store-a2', 'nope']))
      .toEqual(expect.arrayContaining([
        { id: 'store-a1', name: 'Alpha Store', kind: 'WOOCOMMERCE' },
        { id: 'store-a2', name: 'Beta Store', kind: 'SHOPIFY' },
      ]));
    expect(await repo.storeNames(TENANT_B, ['store-a1']))
      .toEqual([{ id: 'store-a1', name: 'B Store', kind: 'CUSTOM' }]);
    expect(await repo.productNames(TENANT_A, ['prod-a1', 'prod-a2']))
      .toEqual(expect.arrayContaining([
        { id: 'prod-a1', name: 'পাঞ্জাবি', sku: 'SKU-1' },
        { id: 'prod-a2', name: 'Plain', sku: null },
      ]));
    expect(await repo.categoryNames(TENANT_A, ['cat-a1']))
      .toEqual([{ id: 'cat-a1', name: 'Panjabi' }]);
    expect(await repo.brandNames(TENANT_A, ['brand-a1']))
      .toEqual([{ id: 'brand-a1', name: 'ZAMMAM' }]);
    expect(await repo.categoryNames(TENANT_B, ['cat-a1'])).toEqual([]);
    expect(await repo.categoryMappingsForStores(TENANT_A, ['store-a1']))
      .toEqual([{ storeId: 'store-a1', categoryId: 'cat-a1', externalTermId: '42' }]);
    expect(await repo.categoryMappingsForStores(TENANT_B, ['store-a1'])).toEqual([]);
  });

  it('runsCount/runsList filters + zero-diff vs old-shape', async () => {
    expect(await repo.runsCount(TENANT_A, {})).toBe(5);
    expect(await repo.runsCount(TENANT_A, { storeId: 'store-a1' })).toBe(4);
    expect(await repo.runsCount(TENANT_A, { scope: 'MAINTENANCE' })).toBe(2);
    expect(await repo.runsCount(TENANT_A, { status: 'RUNNING' })).toBe(1);
    expect(await repo.runsCount(TENANT_A, { provider: 'SHOPIFY' })).toBe(1);
    expect(await repo.runsCount(TENANT_A, { provider: 'CUSTOM' })).toBe(0);
    expect(await repo.runsCount(TENANT_A, {
      from: new Date('2026-02-05T10:00:00.000Z'),
      to: new Date('2026-02-05T10:00:00.000Z'),
    })).toBe(2);
    expect(await repo.runsCount(TENANT_B, {})).toBe(1);

    const page = await repo.runsList(TENANT_A, {}, 0, 2);
    expect(page.map((r) => r.id)).toEqual(['run-maint', 'run-a3']);
    const all = await repo.runsList(TENANT_A, { storeId: 'store-a1' }, undefined, 10);
    expect(all.map((r) => r.id)).toEqual(['run-maint', 'run-a2', 'run-a1', 'run-maint-old']);
    const a1 = all.find((r) => r.id === 'run-a1')!;
    expect(a1._count).toEqual({ items: 2 });
    expect(a1.store).toEqual({ id: 'store-a1', kind: 'WOOCOMMERCE', name: 'Alpha Store' });
    expect(a1.metadata).toEqual({ k: 1 });
    expect((a1.startedAt as Date).toISOString()).toBe('2026-02-01T10:00:00.000Z');
    const old = await h.oldQuery(
      TENANT_A,
      `SELECT tenant_id AS "tenantId", id, scope::text AS scope, status::text AS status,
       "triggerType"::text AS "triggerType", "storeId", "initiatedById", "windowDays",
       "wideningReason", "createdCount", "updatedCount", "skippedCount", "failedCount",
       "totalCount", "correlationId", "errorCategory", "parentRunId", metadata,
       ("startedAt" AT TIME ZONE 'UTC') AS "startedAt",
       ("finishedAt" AT TIME ZONE 'UTC') AS "finishedAt",
       ("createdAt" AT TIME ZONE 'UTC') AS "createdAt"
       FROM "SyncRun" WHERE id = $1`,
      ['run-a1'],
    );
    const { _count, store, ...scalars } = a1;
    assertZeroDiff('runsList run-a1 scalars', old[0], scalars);
  });

  it('runDetail/runItems + cross-tenant null/empty', async () => {
    const detail = await repo.runDetail(TENANT_A, 'run-a1');
    expect(detail?.items).toHaveLength(2);
    expect((detail!.items as Record<string, unknown>[]).map((i) => i.id))
      .toEqual(['item-a2', 'item-a1']);
    expect(detail?.store).toEqual({ id: 'store-a1', kind: 'WOOCOMMERCE', name: 'Alpha Store' });
    expect(await repo.runDetail(TENANT_A, 'nope')).toBeNull();
    const bDetail = await repo.runDetail(TENANT_B, 'run-a1');
    expect((bDetail!.items as Record<string, unknown>[]).map((i) => i.id)).toEqual(['item-b1']);
    expect(bDetail?.store).toEqual({ id: 'store-a1', kind: 'CUSTOM', name: 'B Store' });

    expect((await repo.runItems(TENANT_A, 'run-a1')).map((i) => i.id))
      .toEqual(['item-a2', 'item-a1']);
    expect((await repo.runItems(TENANT_A, 'run-a1', 'PRODUCT', 'FAILED')).map((i) => i.id))
      .toEqual(['item-a2']);
    expect(await repo.runItems(TENANT_A, 'run-a1', 'VARIANT')).toEqual([]);
  });

  it('issues filters + ordering + isolation', async () => {
    expect((await repo.issues(TENANT_A)).map((i) => i.id))
      .toEqual(['issue-a1', 'issue-a3', 'issue-a2']);
    expect((await repo.issues(TENANT_A, 'store-a1', 'OPEN')).map((i) => i.id))
      .toEqual(['issue-a1']);
    expect(await repo.issues(TENANT_B)).toEqual([]);
    const [first] = await repo.issues(TENANT_A, 'store-a1', 'OPEN');
    expect(first.occurrences).toBe(3);
    expect((first.lastSeenAt as Date).toISOString()).toBe('2026-02-06T10:00:00.000Z');
  });

  it('productHistory states/items/mapping', async () => {
    const hist = await repo.productHistory(TENANT_A, 'store-a1', 'prod-a1');
    expect(hist.states.map((s) => s.field)).toEqual(['name', 'price', 'stock']);
    expect(hist.items.map((i) => i.id)).toEqual(['item-a2', 'item-a1']);
    expect(hist.mapping?.externalId).toBe('ext-1');
    expect(hist.mapping?.origin).toBe('PUSH');
    const bHist = await repo.productHistory(TENANT_B, 'store-a1', 'prod-a1');
    expect(bHist.states.map((s) => s.id)).toEqual(['fs-b1']);
    expect(bHist.mapping).toBeNull();
  });

  it('overrideFieldStates EXTERNAL/CONFLICT only, newest first', async () => {
    expect((await repo.overrideFieldStates(TENANT_A, undefined, 10)).map((s) => s.id))
      .toEqual(['fs-a2', 'fs-a1']);
    expect((await repo.overrideFieldStates(TENANT_A, 'store-a2', 10))).toEqual([]);
    expect((await repo.overrideFieldStates(TENANT_A, undefined, 1)).map((s) => s.id))
      .toEqual(['fs-a2']);
  });

  it('productsWithVariants Decimal exact, variant order, B variant excluded', async () => {
    const [p] = await repo.productsWithVariants(TENANT_A, ['prod-a1']);
    expect(p.name).toBe('পাঞ্জাবি');
    expect(String(p.basePrice)).toBe('1500.5');
    expect(String(p.standardCost)).toBe('800.25');
    expect(p.managedStockQuantity).toBe(7);
    const variants = p.variants as Record<string, unknown>[];
    expect(variants.map((v) => v.id)).toEqual(['var-a1', 'var-a2']);
    expect(String(variants[0].price)).toBe('1500.5');
    expect(await repo.productsWithVariants(TENANT_A, ['nope'])).toEqual([]);
    const [bp] = await repo.productsWithVariants(TENANT_B, ['prod-a1']);
    expect(bp.name).toBe('B Product');
    expect((bp.variants as Record<string, unknown>[]).map((v) => v.id)).toEqual(['var-b1']);
  });

  it('attempts window + filters', async () => {
    const since = new Date('2026-01-01T00:00:00.000Z');
    expect((await repo.attempts(TENANT_A, {}, since, 10)).map((a) => a.id))
      .toEqual(['att-a2', 'att-a1']);
    expect((await repo.attempts(TENANT_A, { status: 'FAILED' }, since, 10)).map((a) => a.id))
      .toEqual(['att-a2']);
    expect(await repo.attempts(TENANT_B, {}, since, 10)).toEqual([]);
  });

  it('health grid: stores/latest checks/open issues/running/latest runs', async () => {
    const stores = await repo.healthStores(TENANT_A);
    expect(stores.map((s) => s.id)).toEqual(['store-a1', 'store-a2']);
    expect(stores[0]).toEqual({
      id: 'store-a1', kind: 'WOOCOMMERCE', name: 'Alpha Store',
      status: 'CONNECTED', healthState: 'HEALTHY',
      lastSyncAt: new Date('2026-02-09T10:00:00.000Z'),
      lastHealthCheckAt: new Date('2026-02-09T10:00:00.000Z'),
      lastError: null,
    });
    expect(JSON.stringify(stores)).not.toContain('secret');
    expect((await repo.healthStores(TENANT_A, 'NATIVE')).map((s) => s.id))
      .toEqual(['store-native']);

    const checks = await repo.latestHealthChecks(TENANT_A, ['store-a1', 'store-a2']);
    expect(checks.map((c) => c.id)).toEqual(['hc-a2', 'hc-a3']);
    expect(checks[0].state).toBe('HEALTHY');

    expect(await repo.openIssueRows(TENANT_A, ['store-a1', 'store-a2']))
      .toEqual(expect.arrayContaining([
        { storeId: 'store-a1', code: 'PRICE_DRIFT', message: 'drift', productId: 'prod-a1', field: 'price', status: 'OPEN' },
        { storeId: 'store-a2', code: 'PRICE_DRIFT', message: 'drift2', productId: 'prod-a2', field: 'price', status: 'OPEN' },
      ]));
    expect(await repo.runningRunGroups(TENANT_A, ['store-a1', 'store-a2']))
      .toEqual([{ storeId: 'store-a1', _count: { _all: 1 } }]);
    const latest = await repo.latestRuns(TENANT_A, ['store-a1', 'store-a2']);
    expect(latest).toEqual([
      { storeId: 'store-a1', startedAt: new Date('2026-02-08T10:00:00.000Z'), finishedAt: new Date('2026-02-08T10:00:00.000Z') },
      { storeId: 'store-a2', startedAt: new Date('2026-02-05T10:00:00.000Z'), finishedAt: new Date('2026-02-05T10:00:00.000Z') },
    ]);
    expect(await repo.latestHealthChecks(TENANT_B, ['store-a1'])).toEqual([]);
  });

  it('overrideHistoryItems/actorProfiles/retentionLastPurge', async () => {
    expect((await repo.overrideHistoryItems(TENANT_A, undefined, 10)).map((i) => i.id))
      .toEqual(['item-a3', 'item-a2']);
    expect((await repo.overrideHistoryItems(TENANT_A, 'store-a1', 10)).map((i) => i.id))
      .toEqual(['item-a2']);
    expect(await repo.actorProfiles(TENANT_A, ['ba-a1'])).toEqual([
      { id: 'user-a1', betterAuthUserId: 'ba-a1', firstName: 'Arif', lastName: 'Hossain', email: 'arif@x.test' },
    ]);
    expect(await repo.actorProfiles(TENANT_A, ['user-a1'])).toHaveLength(1);
    const purge = await repo.retentionLastPurge(TENANT_A);
    expect(purge?.id).toBe('run-maint');
    expect(await repo.retentionLastPurge(TENANT_B)).toBeNull();
  });

  it('catalog RLS posture + no-GUC sees 0', async () => {
    await expectRlsPosture(h, TABLES, 'Store');
  });
});
