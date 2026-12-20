import { installTenantContext, attachSqlFake, withSqlWriteFallback } from '../../testing/sql-fake';
installTenantContext();
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { StoresService } from '../stores.service';
import { DistributionService } from '../distribution/distribution.service';
import { StoreAvailabilityService } from '../distribution/store-availability.service';
import { StoreProductImportService } from '../sync/store-product-import.service';

/**
 * Packet15 stores extension (same 'stores.reads' key, flag OFF):
 * +16 safe pure-read sites — withAggregates (5),
 * ruleMatchedProductIds (4), import reasonCounts/imageStatus/
 * importSummary/listSkips (7). Exact-output equivalence on both
 * paths + SQL/parameter shape + secret exclusion. Fakes only;
 * real-DB proof: test/golden/packet15-stores.golden.spec.ts.
 * External-stores module: zero Prisma sites (cache + platform
 * HTTP), nothing to convert.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');
const UPDATED = new Date('2026-12-02T11:30:00.000Z');

const REGISTERED = {
  'stores.reads': {
    owner: 'drizzle-migration',
    description: 'Stores read closure served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
  // Packet19a: registered here (disabled) so write-selection
  // checks resolve; enabling it is covered by
  // stores.drizzle-writes.spec.ts.
  'stores.writes': {
    owner: 'drizzle-migration',
    description: 'Stores safe write closures served by Drizzle.',
    expiry: 'Remove with the stores Prisma write path at L3.',
  },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'stores.reads' });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

type Handler = (sql: string, params: unknown[]) => Record<string, unknown>[];
function makeDb(handler: Handler) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = jest.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params: params ?? [] });
    return handler(sql, params ?? []);
  });
  const withTenant = jest.fn(
    async (_id: string, fn: (tx: { query: typeof query }) => Promise<unknown>, _o?: unknown) =>
      fn({ query }),
  );
  return { database: { withTenant }, calls };
}

function assertSafeSql(calls: Array<{ sql: string; params: unknown[] }>) {
  for (const { sql, params } of calls) {
    expect(sql).toContain('tenant_id = $1');
    expect(params[0]).toBe(TENANT_ID);
    expect(sql).not.toMatch(
      /credentialsEnc|identityFingerprint|settings|capabilities|INSERT|UPDATE|DELETE/,
    );
  }
}

const storeRow = {
  tenantId: TENANT_ID,
  id: 'store-1', kind: 'WOOCOMMERCE', status: 'DISCONNECTED',
  healthState: 'HEALTHY', autoSyncEnabled: true, pluginVersion: null,
  lastSyncAt: CREATED, createdAt: CREATED, updatedAt: UPDATED, name: 'Shop One',
};

function storesPrisma() {
  return {
    store: { findUnique: jest.fn().mockResolvedValue({ ...storeRow }) },
    order: {
      groupBy: jest.fn().mockResolvedValue([{ storeId: 'store-1', _count: 4 }]),
    },
    productStoreAssignment: {
      findMany: jest.fn().mockResolvedValue([
        { storeId: 'store-1', productId: 'prod-1' },
        { storeId: 'store-1', productId: 'prod-2' },
      ]),
    },
    storeProductMapping: {
      findMany: jest.fn().mockResolvedValue([
        { storeId: 'store-1', productId: 'prod-2' },
        { storeId: 'store-1', productId: 'prod-3' },
      ]),
    },
    syncRun: {
      findMany: jest.fn().mockResolvedValue([
        { storeId: 'store-1', status: 'SUCCESS', startedAt: CREATED, finishedAt: UPDATED },
        { storeId: 'store-1', status: 'FAILED', startedAt: CREATED, finishedAt: null },
      ]),
    },
    storeSyncIssue: {
      findMany: jest.fn().mockResolvedValue([
        { storeId: 'store-1', code: 'X', message: 'boom', productId: null, field: null, status: 'OPEN' },
      ]),
    },
  } as any;
}

function aggregatesDb() {
  return makeDb((sql) => {
    if (sql.includes('FROM "Order"')) return [{ storeId: 'store-1', _count: 4 }];
    if (sql.includes('"ProductStoreAssignment"'))
      return [
        { storeId: 'store-1', productId: 'prod-1' },
        { storeId: 'store-1', productId: 'prod-2' },
      ];
    if (sql.includes('"StoreProductMapping"'))
      return [
        { storeId: 'store-1', productId: 'prod-2' },
        { storeId: 'store-1', productId: 'prod-3' },
      ];
    if (sql.includes('FROM "SyncRun"'))
      return [
        { storeId: 'store-1', status: 'SUCCESS', startedAt: CREATED, finishedAt: UPDATED },
        { storeId: 'store-1', status: 'FAILED', startedAt: CREATED, finishedAt: null },
      ];
    if (sql.includes('"StoreSyncIssue"'))
      return [{ storeId: 'store-1', code: 'X', message: 'boom', productId: null, field: null, status: 'OPEN' }];
    if (sql.includes('FROM "Store"')) return [{ ...storeRow, tenantId: TENANT_ID }];
    throw new Error(`unexpected SQL: ${sql}`);
  });
}

describe('packet15 stores drizzle reads', () => {
  it('withAggregates via detail: zero diff, aggregates only on Drizzle', async () => {
    const off = new StoresService({} as never, {} as never, undefined, undefined, undefined, undefined, undefined, undefined, attachSqlFake(storesPrisma()) as never, undefined);
    const prisma = storesPrisma();
    const db = aggregatesDb();
    const on = new StoresService({} as never, {} as never,
      undefined, undefined, undefined, undefined, undefined, undefined,
      db.database as never, enabled(),
    );
    const expected = await inTenant(() => off.detail('store-1'));
    const actual = await inTenant(() => on.detail('store-1'));
    expect(actual).toEqual(expected);
    expect(actual.ordersToday).toBe(4);
    expect(actual.productsCount).toBe(3);
    expect(prisma.order.groupBy).not.toHaveBeenCalled();
    const aggregateCalls = db.calls.filter(
      (c) => !c.sql.includes('FROM "Store"'),
    );
    assertSafeSql(aggregateCalls);
    expect(aggregateCalls).toHaveLength(5);
  });

  it('ruleMatchedProductIds: zero diff + fail-soft shapes', async () => {
    const rules = [
      { tenantId: TENANT_ID, id: 'rule-1', storeId: 'store-1', categoryId: 'cat-1', available: true, inheritFromParent: false, createdAt: CREATED, updatedAt: UPDATED },
    ];
    const candidates = [
      { id: 'prod-1', categoryId: 'cat-1', productCategories: [] },
      { id: 'prod-2', categoryId: 'cat-2', productCategories: [{ categoryId: 'cat-1' }] },
      { id: 'prod-3', categoryId: 'cat-9', productCategories: [] },
    ];
    const prisma: any = {
      store: { findUnique: jest.fn().mockResolvedValue({ id: 'store-1', kind: 'WOOCOMMERCE' }) },
      storeAvailabilityRule: { findMany: jest.fn().mockResolvedValue(rules) },
      category: { findMany: jest.fn().mockResolvedValue([{ id: 'cat-1', parentId: null }, { id: 'cat-2', parentId: null }]) },
      product: { findMany: jest.fn().mockResolvedValue(candidates) },
      productCategory: {
        findMany: jest.fn().mockResolvedValue([{ productId: 'prod-2', categoryId: 'cat-1' }]),
      },
    };
    const db = makeDb((sql) => {
      if (sql.includes('FROM "Store"')) return [{ kind: 'WOOCOMMERCE' }];
      if (sql.includes('"StoreAvailabilityRule"')) return rules;
      if (sql.includes('FROM "Category"'))
        return [{ id: 'cat-1', parentId: null }, { id: 'cat-2', parentId: null }];
      if (sql.includes('"ProductCategory"'))
        return [{ productId: 'prod-2', categoryId: 'cat-1' }];
      if (sql.includes('FROM "Product"'))
        return candidates.map(({ id, categoryId }) => ({ id, categoryId }));
      throw new Error(`unexpected SQL: ${sql}`);
    });
    const off = new DistributionService(new StoreAvailabilityService(), attachSqlFake(prisma) as never);
    const on = new DistributionService(new StoreAvailabilityService(), db.database as never, enabled(),
    );
    const expected = await inTenant(() => off.ruleMatchedProductIds('store-1', 10));
    const actual = await inTenant(() => on.ruleMatchedProductIds('store-1', 10));
    expect(actual).toEqual(expected);
    expect(actual).toEqual(['prod-1', 'prod-2']);
    assertSafeSql(db.calls);
    // Candidate SQL carries the none-assignment NOT EXISTS + tenant scope.
    const candSql = db.calls.find((c) => c.sql.includes('FROM "Product"'))!.sql;
    expect(candSql).toContain('NOT EXISTS');
    expect(candSql).toContain('a.tenant_id = $1');
  });

  it('ruleMatchedProductIds fail-soft: missing/NATIVE/no-rules on Drizzle', async () => {
    const mk = (handler: Handler) => {
      const db = makeDb(handler);
      return new DistributionService(new StoreAvailabilityService(), db.database as never, enabled());
    };
    await expect(
      inTenant(() => mk(() => []).ruleMatchedProductIds('nope', 5)),
    ).resolves.toEqual([]);
    await expect(
      inTenant(() => mk(() => [{ kind: 'NATIVE' }]).ruleMatchedProductIds('s', 5)),
    ).resolves.toEqual([]);
    await expect(
      inTenant(() =>
        mk((sql) => (sql.includes('FROM "Store"') ? [{ kind: 'SHOPIFY' }] : []))
          .ruleMatchedProductIds('s', 5),
      ),
    ).resolves.toEqual([]);
  });

  it('import reasonCounts/imageStatus/importSummary/listSkips: zero diff', async () => {
    const meta = {
      import: {
        imageJobsTotal: 5,
        summary: { variantsImported: 3, categoriesCreated: 1, categoriesReused: 2 },
      },
    };
    const reasonRows = [
      { reason: '', count: 1 },
      { reason: 'CREATED', count: 2 },
      { reason: 'IMAGES_OK:4', count: 1 },
      { reason: 'IMAGES_PARTIAL:2/1', count: 1 },
      { reason: 'IMAGES_FAILED:3', count: 1 },
    ];
    const skips = [
      { externalId: 'ext-1', note: 'skip me', skippedBy: 'user-1', skippedAt: UPDATED },
      { externalId: 'ext-2', note: null, skippedBy: null, skippedAt: CREATED },
    ];
    const runs: any = {
      childRuns: jest.fn().mockResolvedValue([{ id: 'child-1' }]),
      countItemsByReason: jest.fn().mockResolvedValue(reasonRows),
    };
    const prisma: any = {
      syncRun: {
        findUnique: jest.fn().mockResolvedValue({ metadata: meta, storeId: 'store-1' }),
        findMany: jest.fn().mockResolvedValue([{ id: 'child-1', parentRunId: 'batch-1' }]),
      },
      syncRunItem: { groupBy: jest.fn().mockResolvedValue(reasonRows) },
      storeProductImportSkip: { findMany: jest.fn().mockResolvedValue(skips) },
    };
    const stores: any = { detail: jest.fn().mockResolvedValue({ id: 'store-1' }) };
    const mk = (database?: any, flags?: any) =>
      new StoreProductImportService(stores, {} as never, runs, {} as never, {} as never, {} as never, {} as never, withSqlWriteFallback(database, prisma) as never, flags);
    const db = makeDb((sql) => {
      if (sql.includes('"StoreProductImportSkip"')) return skips;
      if (sql.includes('"SyncRunItem"')) return reasonRows;
      if (sql.includes('"parentRunId"')) return [{ id: 'child-1' }];
      if (sql.includes('FROM "SyncRun"')) return [{ metadata: meta, storeId: 'store-1' }];
      throw new Error(`unexpected SQL: ${sql}`);
    });
    const off = mk();
    const on = mk(db.database, enabled());
    for (const call of [
      (s: StoreProductImportService) => s.reasonCounts('batch-1'),
      (s: StoreProductImportService) => s.imageStatus('batch-1', 'store-1'),
      (s: StoreProductImportService) => s.importSummary('batch-1', 'store-1'),
      (s: StoreProductImportService) => s.listSkips('store-1'),
    ]) {
      expect(await inTenant(() => call(on))).toEqual(await inTenant(() => call(off)));
    }
    assertSafeSql(db.calls);
  });

  it('import reads: missing batch / wrong store errors identical on Drizzle', async () => {
    const stores: any = { detail: jest.fn().mockResolvedValue({ id: 'store-1' }) };
    const mk = (handler: Handler) => {
      const db = makeDb(handler);
      return new StoreProductImportService(stores, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, db.database as never, enabled());
    };
    await expect(
      inTenant(() => mk(() => []).imageStatus('batch-x')),
    ).rejects.toThrow('No run batch-x.');
    await expect(
      inTenant(() =>
        mk(() => [{ metadata: null, storeId: 'other' }]).importSummary('batch-1', 'store-1'),
      ),
    ).rejects.toThrow('does not belong to this store');
  });
});
