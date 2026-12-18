import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SyncOpsController } from '../sync/sync-ops.controller';

/**
 * Dual-path read tests (packet10, products pattern). Selection
 * goes through the closure-flag system only ('stores.reads');
 * these tests build a real ClosureFlagsService from env
 * objects so the matrix below is the production selection
 * logic, not a stub.
 *
 * Scope under test: the sync-ops GET cluster (26 Prisma
 * sites). Every write/read-in-write-closure (asserted via
 * resolveIssue + retryOverrides) stays on Prisma even with
 * the closure enabled, and no credential/token column is
 * ever selected.
 *
 * 'stores.reads' is NOT in the shipped registry yet — its
 * registry entry and env pass-throughs land in the packet10
 * integration packet, which this batch must not touch. Every
 * test therefore passes an injected registry containing the
 * key; there is deliberately no real-shipped-registry test.
 * Fakes only for Prisma/DatabaseService: these prove flag
 * selection, SQL/parameter shape and row shape logic — they
 * are NOT golden/equivalence proof against a real DB
 * (DEC-22); that must pass before the flag is turned on
 * anywhere.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const CREATED = new Date('2026-12-01T10:00:00.000Z');
const UPDATED = new Date('2026-12-02T11:30:00.000Z');

const rawRun = {
  tenantId: TENANT_ID,
  id: 'run-1',
  scope: 'PRODUCT',
  status: 'COMPLETED',
  triggerType: 'MANUAL',
  storeId: 'store-1',
  initiatedById: 'user-1',
  windowDays: null,
  wideningReason: null,
  createdCount: 2,
  updatedCount: 1,
  skippedCount: 0,
  failedCount: 0,
  totalCount: 3,
  correlationId: null,
  errorCategory: null,
  parentRunId: null,
  metadata: null,
  startedAt: CREATED,
  finishedAt: UPDATED,
  createdAt: CREATED,
  itemsCount: 3,
  store__id: 'store-1',
  store__kind: 'SHOPIFY',
  store__name: 'Shop One',
};

const rawItem = {
  tenantId: TENANT_ID,
  id: 'item-1',
  runId: 'run-1',
  storeId: 'store-1',
  productId: 'prod-1',
  objectType: 'PRODUCT',
  externalObjectId: 'ext-1',
  status: 'COMPLETED',
  reason: null,
  field: null,
  auditLevel: null,
  durationMs: 12,
  errorCategory: null,
  createdAt: CREATED,
  updatedAt: UPDATED,
};

const rawFieldState = {
  tenantId: TENANT_ID,
  id: 'fs-1',
  storeId: 'store-1',
  productId: 'prod-1',
  field: 'category',
  ownership: 'CONFLICT',
  baselineHash: 'base-hash',
  externalHash: 'ext-hash',
  externalValue: '77',
  ecoMateHashAtRebase: null,
  evidence: null,
  lastPushedAt: null,
  createdAt: CREATED,
  updatedAt: UPDATED,
};

const rawProduct = {
  tenantId: TENANT_ID,
  id: 'prod-1',
  name: 'Panjabi',
  slug: 'panjabi-1',
  type: 'variable',
  description: null,
  shortDesc: null,
  basePrice: '1500.50',
  salePrice: null,
  effectivePrice: '1500.50',
  sku: 'SKU-1',
  managedStockQuantity: 5,
  lowStockQty: null,
  weightGram: null,
  customizations: null,
  availabilityMode: 'MANAGED_STOCK',
  standardCost: null,
  categoryId: 'cat-1',
  tags: [],
  images: [],
  seoMeta: {},
  isFeatured: false,
  isActive: true,
  status: 'active',
  manageStock: true,
  syncManagedStock: false,
  createdAt: CREATED,
  updatedAt: UPDATED,
  brandId: 'brand-1',
  reservedStock: 0,
  warehouseId: null,
  defaultBinLocationId: null,
  sizeChartId: null,
  videoUrl: null,
  detailRows: null,
  descriptionSections: null,
};

const rawVariant = {
  tenantId: TENANT_ID,
  id: 'var-1',
  productId: 'prod-1',
  sku: 'SKU-1-L',
  sortOrder: 0,
  price: '1600.00',
  salePrice: null,
  managedStockQuantity: 5,
  standardCost: null,
  image: null,
  images: null,
  isActive: true,
  createdAt: CREATED,
  updatedAt: UPDATED,
  reservedStock: 0,
  warehouseId: null,
  binLocationId: null,
};

function makePrisma() {
  return {
    syncRun: {
      count: jest.fn().mockResolvedValue(41),
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-run' }]),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    syncRunItem: { findMany: jest.fn().mockResolvedValue([]) },
    storeSyncIssue: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({
        id: 'issue-1',
        message: 'boom',
        status: 'RESOLVED',
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    productStoreFieldState: { findMany: jest.fn().mockResolvedValue([]) },
    store: { findMany: jest.fn().mockResolvedValue([]) },
    product: { findMany: jest.fn().mockResolvedValue([]) },
    category: { findMany: jest.fn().mockResolvedValue([]) },
    brand: { findMany: jest.fn().mockResolvedValue([]) },
    storeCategoryMapping: { findMany: jest.fn().mockResolvedValue([]) },
    syncAttempt: { findMany: jest.fn().mockResolvedValue([]) },
    storeHealthCheck: { findMany: jest.fn().mockResolvedValue([]) },
    userProfile: { findMany: jest.fn().mockResolvedValue([]) },
  };
}

/** Route tx.query by SQL substring; record every call. */
function makeDatabase(routes: Array<[string, Record<string, unknown>[]]>) {
  const calls: Array<{ text: string; params: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params: params ?? [] });
    const hit = routes.find(([needle]) => text.includes(needle));
    return hit ? hit[1] : [];
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query, calls };
}

const REGISTERED = {
  'stores.reads': {
    owner: 'drizzle-migration',
    description:
      'Stores sync-ops read closures served by Drizzle instead of Prisma.',
    expiry: 'Remove with the stores Prisma read path at L3.',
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

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'stores.reads',
  });
}

function makeController(
  prisma: ReturnType<typeof makePrisma>,
  database?: unknown,
  flags?: ClosureFlagsService,
): SyncOpsController {
  return new SyncOpsController(
    prisma as never,
    { recordAttempt: jest.fn().mockResolvedValue(undefined) } as never,
    {} as never,
    {} as never,
    { importSummary: jest.fn().mockResolvedValue(undefined) } as never,
    database as never,
    flags,
  );
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('Flag selection (fail-to-Prisma matrix)', () => {
  it('flag off: runsList serves Prisma, database never touched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const ctl = makeController(prisma, database, makeFlags({}));
    const result: any = await inTenant(() =>
      ctl.runsList(undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, '1', '25'),
    );
    expect(prisma.syncRun.count).toHaveBeenCalledTimes(1);
    expect(prisma.syncRun.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
    expect(result.meta).toEqual({
      page: 1, perPage: 25, total: 41, totalPages: 2,
    });
  });

  it('master off: closure listed but Prisma serves', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const ctl = makeController(
      prisma, database, makeFlags({ DRIZZLE_CLOSURES: 'stores.reads' }),
    );
    await inTenant(() => ctl.retentionStatus());
    expect(prisma.syncRun.findFirst).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort mismatch: Prisma serves; cohort match: Drizzle serves read-only', async () => {
    const prisma = makePrisma();
    const db1 = makeDatabase([]);
    const ctl = makeController(
      prisma,
      db1.database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'stores.reads',
        DRIZZLE_CLOSURE_STORES_READS_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(() => ctl.retentionStatus());
    expect(prisma.syncRun.findFirst).toHaveBeenCalledTimes(1);
    expect(db1.withTenant).not.toHaveBeenCalled();

    const prisma2 = makePrisma();
    const db2 = makeDatabase([['MAINTENANCE', [{ ...rawRun }]]]);
    const ctl2 = makeController(prisma2, db2.database, enabledFlags());
    const result: any = await inTenant(() => ctl2.retentionStatus());
    expect(prisma2.syncRun.findFirst).not.toHaveBeenCalled();
    expect(db2.withTenant.mock.calls[0][0]).toBe(TENANT_ID);
    expect(db2.withTenant.mock.calls[0][2]).toEqual({
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(result.lastPurgeRun.id).toBe('run-1');
    expect(result.lastPurgeRun).not.toHaveProperty('itemsCount');
    expect(result.policy.openIssues).toBe('kept-compact-never-purged');
  });

  it('enabled but DatabaseService unwired: throws, never silent Prisma', async () => {
    const prisma = makePrisma();
    const ctl = makeController(prisma, undefined, enabledFlags());
    await expect(inTenant(() => ctl.retentionStatus())).rejects.toThrow(
      /not wired into StoresModule/,
    );
    expect(prisma.syncRun.findFirst).not.toHaveBeenCalled();
  });

  it('write exclusion: resolveIssue + retryOverrides stay Prisma reads-flag-on (writes flag off; packet19a)', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const ctl = makeController(prisma, database, enabledFlags());
    const resolved: any = await inTenant(() =>
      ctl.resolveIssue('issue-1', { note: 'done' } as never),
    );
    expect(resolved.closedCount).toBe(1);
    expect(prisma.storeSyncIssue.findUnique).toHaveBeenCalledTimes(1);
    expect(prisma.storeSyncIssue.update).toHaveBeenCalledTimes(1);

    const retried: any = await inTenant(() =>
      ctl.retryOverrides({ overrideIds: ['fs-1'] } as never),
    );
    expect(retried).toEqual({ requeued: 0, resolved: 0 });
    expect(prisma.productStoreFieldState.findMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });
});

describe('Sync-ops GET cluster Drizzle path', () => {
  it('runsList: meta, _count/store shape, provider EXISTS, tenant predicate', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase([
      ['count(*)::int AS total', [{ total: 41 }]],
      ['FROM "SyncRun" r', [{ ...rawRun }]],
    ]);
    const ctl = makeController(prisma, database, enabledFlags());
    const result: any = await inTenant(() =>
      ctl.runsList('store-1', 'PRODUCT', 'COMPLETED', 'MANUAL',
        '2026-12-01T00:00:00.000Z', '2026-12-03T00:00:00.000Z',
        undefined, 'SHOPIFY', 'user-1', '2', '10'),
    );
    expect(prisma.syncRun.findMany).not.toHaveBeenCalled();
    expect(result.meta).toEqual({
      page: 2, perPage: 10, total: 41, totalPages: 5,
    });
    expect(result.data[0]._count).toEqual({ items: 3 });
    expect(result.data[0].store).toEqual({
      id: 'store-1', kind: 'SHOPIFY', name: 'Shop One',
    });
    expect(result.data[0].storeName).toBe('Shop One');
    expect(result.data[0].provider).toBe('SHOPIFY');
    expect(result.data[0].widenedWindow).toBeNull();
    expect(result.data[0].startedAt).toEqual(CREATED);
    expect(Object.keys(result.data[0]).slice(0, 3)).toEqual([
      'tenantId', 'id', 'scope',
    ]);
    const listCall = calls.find((c) => c.text.includes('LIMIT'));
    expect(listCall!.text).toContain('r.tenant_id = $1');
    expect(listCall!.text).toContain('EXISTS (SELECT 1 FROM "Store" s');
    expect(listCall!.text).toContain('s.tenant_id = $1');
    expect(listCall!.params[0]).toBe(TENANT_ID);
    expect(listCall!.params).toContain('SHOPIFY');
    expect(listCall!.params.slice(-2)).toEqual([10, 10]);
  });

  it('runDetail: items + store attach; absent run returns null (no 404)', async () => {
    const prisma = makePrisma();
    const { database } = makeDatabase([
      ['FROM "SyncRun" r', [{ ...rawRun }]],
      ['FROM "SyncRunItem" i', [{ ...rawItem }]],
    ]);
    const ctl = makeController(prisma, database, enabledFlags());
    const detail: any = await inTenant(() => ctl.runDetail('run-1'));
    expect(detail.items).toHaveLength(1);
    expect(detail.items[0].id).toBe('item-1');
    expect(detail.store.name).toBe('Shop One');
    expect(detail.provider).toBe('SHOPIFY');

    const db2 = makeDatabase([['FROM "SyncRun" r', []]]);
    const ctl2 = makeController(makePrisma(), db2.database, enabledFlags());
    await expect(inTenant(() => ctl2.runDetail('nope'))).resolves.toBeNull();
  });

  it('runItems + issues: filters bound, namesFor enrichment via Drizzle', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase([
      ['FROM "SyncRunItem" i', [{ ...rawItem }]],
      ['FROM "StoreSyncIssue" x', [{
        tenantId: TENANT_ID, id: 'issue-1', storeId: 'store-1',
        code: 'MISSING_SKU', objectType: 'PRODUCT', objectKey: 'k1',
        productId: 'prod-1', field: null, message: 'Missing SKU',
        status: 'OPEN', occurrences: 2, firstSeenAt: CREATED,
        lastSeenAt: UPDATED, resolvedAt: null, resolveNote: null,
      }]],
      ['FROM "Store" s', [{ id: 'store-1', name: 'Shop One', kind: 'SHOPIFY' }]],
      ['FROM "Product" p', [{ id: 'prod-1', name: 'Panjabi', sku: 'SKU-1' }]],
    ]);
    const ctl = makeController(prisma, database, enabledFlags());
    const items: any = await inTenant(() =>
      ctl.runItems('run-1', 'PRODUCT', 'COMPLETED'),
    );
    expect(items[0].id).toBe('item-1');
    const issues: any = await inTenant(() => ctl.issues('store-1', 'OPEN'));
    expect(issues[0]).toMatchObject({
      id: 'issue-1', storeName: 'Shop One', storeKind: 'SHOPIFY',
      productName: 'Panjabi', productSku: 'SKU-1',
    });
    expect(prisma.storeSyncIssue.findMany).not.toHaveBeenCalled();
    expect(prisma.store.findMany).not.toHaveBeenCalled();
    for (const call of calls) {
      expect(call.text).toContain('tenant_id = $1');
      expect(call.params[0]).toBe(TENANT_ID);
    }
  });

  it('productHistory: states/items/mapping, hashes stripped by controller', async () => {
    const { database } = makeDatabase([
      ['FROM "ProductStoreFieldState" f', [{ ...rawFieldState }]],
      ['FROM "SyncRunItem" i', [{ ...rawItem }]],
      ['FROM "StoreProductMapping" m', [{
        tenantId: TENANT_ID, id: 'map-1', storeId: 'store-1',
        productId: 'prod-1', externalId: 'ext-1', externalUrl: null,
        origin: 'PUSH', lastEvaluatedVersion: null,
        createdAt: CREATED, updatedAt: UPDATED,
      }]],
    ]);
    const ctl = makeController(makePrisma(), database, enabledFlags());
    const result: any = await inTenant(() =>
      ctl.productHistory('store-1', 'prod-1'),
    );
    expect(result.mapping.id).toBe('map-1');
    expect(result.items[0].id).toBe('item-1');
    expect(result.states[0]).not.toHaveProperty('baselineHash');
    expect(result.states[0].externalValue).toBe('77');
  });

  it('overrides queue: Decimal exact, category/brand/mapping names, no secrets in SQL', async () => {
    const { database, calls } = makeDatabase([
      ['FROM "ProductStoreFieldState" f', [{ ...rawFieldState }]],
      ['FROM "Store" s', [{ id: 'store-1', name: 'Shop One', kind: 'SHOPIFY' }]],
      // namesFor product lookup (select id/name/sku) vs full product:
      ['SELECT p.id, p.name, p.sku', [{ id: 'prod-1', name: 'Panjabi', sku: 'SKU-1' }]],
      ['FROM "Product" p', [{ ...rawProduct }]],
      ['FROM "ProductVariant" v', [{ ...rawVariant }]],
      ['FROM "Category" c', [
        { id: 'cat-1', name: 'Panjabi Cat' },
        { id: 'cat-2', name: 'External Cat' },
      ]],
      ['FROM "Brand" b', [{ id: 'brand-1', name: 'Brand One' }]],
      ['FROM "StoreCategoryMapping" m', [{
        storeId: 'store-1', categoryId: 'cat-2', externalTermId: '77',
      }]],
    ]);
    const ctl = makeController(makePrisma(), database, enabledFlags());
    const rows: any = await inTenant(() => ctl.overridesQueue('store-1'));
    expect(rows).toHaveLength(1);
    expect(rows[0].ecoMateValue).toBe('Panjabi Cat');
    expect(rows[0].externalValue).toBe('External Cat');
    expect(rows[0]).not.toHaveProperty('baselineHash');
    const allSql = calls.map((c) => c.text).join('\n');
    expect(allSql).not.toMatch(/credentialsEnc|StoreCredential|settings|token/i);
    expect(allSql).toContain('"basePrice"::text');
    // Decimal mapping itself: products mapper via queue product read.
    const { StoresDrizzleRepository } = await import(
      '../stores-drizzle.repository'
    );
    const repo = new StoresDrizzleRepository(database as never);
    const products: any = await repo.productsWithVariants(TENANT_ID, ['prod-1']);
    expect(products[0].basePrice).toBeInstanceOf(Prisma.Decimal);
    expect(JSON.stringify(products[0].basePrice)).toBe('"1500.5"');
    expect(products[0].variants[0].price).toBeInstanceOf(Prisma.Decimal);
    expect(products[0].variants[0].salePrice).toBeNull();
  });

  it('attempts: 90-day window bound as ISO, names enriched', async () => {
    const { database, calls } = makeDatabase([
      ['FROM "SyncAttempt" a', [{
        tenantId: TENANT_ID, id: 'att-1', runId: null, storeId: 'store-1',
        objectType: 'PRODUCT', objectKey: 'k', productId: 'prod-1',
        field: null, attemptNo: 1, status: 'PENDING',
        errorCategory: null, errorMessage: 'x', nextRetryAt: null,
        createdAt: CREATED,
      }]],
      ['FROM "Store" s', [{ id: 'store-1', name: 'Shop One', kind: 'SHOPIFY' }]],
      ['FROM "Product" p', [{ id: 'prod-1', name: 'Panjabi', sku: 'SKU-1' }]],
    ]);
    const ctl = makeController(makePrisma(), database, enabledFlags());
    const rows: any = await inTenant(() =>
      ctl.attempts('store-1', '50', 'PENDING', 'PRODUCT'),
    );
    expect(rows[0]).toMatchObject({ id: 'att-1', storeName: 'Shop One' });
    const attemptCall = calls.find((c) => c.text.includes('SyncAttempt'));
    expect(attemptCall!.text).toContain('::timestamptz AT TIME ZONE');
    expect(attemptCall!.params.at(-1)).toBe(50);
  });

  it('health grid: distinct latest, groupBy shape, open-issue escalation', async () => {
    const { database, calls } = makeDatabase([
      ['FROM "Store" s', [{
        id: 'store-1', kind: 'SHOPIFY', name: 'Shop One', status: 'CONNECTED',
        healthState: 'HEALTHY', lastSyncAt: CREATED,
        lastHealthCheckAt: CREATED, lastError: null,
      }]],
      ['FROM "StoreHealthCheck" h', [{
        tenantId: TENANT_ID, id: 'hc-1', storeId: 'store-1', state: 'HEALTHY',
        reason: 'ok', reachable: true, authenticated: true,
        permissionsOk: true, mediaReachable: null, detail: null,
        checkedAt: UPDATED,
      }]],
      ['FROM "StoreSyncIssue" x', [{
        storeId: 'store-1', code: 'X', message: 'boom', productId: null,
        field: null, status: 'OPEN',
      }]],
      ['GROUP BY', [{ storeId: 'store-1', total: 2 }]],
      ['DISTINCT ON (r."storeId")', [{
        storeId: 'store-1', startedAt: CREATED, finishedAt: UPDATED,
      }]],
    ]);
    const ctl = makeController(makePrisma(), database, enabledFlags());
    const rows: any = await inTenant(() => ctl.healthGrid(undefined));
    expect(rows[0]).toMatchObject({
      storeId: 'store-1', openIssues: 1, activeRuns: 2,
      healthState: 'ATTENTION_REQUIRED',
    });
    expect(rows[0].latestCheck.id).toBe('hc-1');
    expect(rows[0].lastHealthCheckAt).toEqual(UPDATED);
    const storeCall = calls.find((c) => c.text.includes('FROM "Store" s'));
    expect(storeCall!.text).toContain(`s.kind <> 'NATIVE'`);
    expect(storeCall!.text).not.toMatch(/settings|credentials/i);
  });

  it('overrides history: actor profile from "User", humanised reason', async () => {
    const { database, calls } = makeDatabase([
      ['FROM "SyncRunItem" i', [{
        ...rawItem, reason: 'override:keep actor=user-1 prevExternal=x',
      }]],
      ['FROM "User" u', [{
        id: 'user-1', betterAuthUserId: null, firstName: 'A',
        lastName: 'B', email: 'a@example.com',
      }]],
      ['FROM "Store" s', [{ id: 'store-1', name: 'Shop One', kind: 'SHOPIFY' }]],
      ['FROM "Product" p', [{ id: 'prod-1', name: 'Panjabi', sku: 'SKU-1' }]],
    ]);
    const ctl = makeController(makePrisma(), database, enabledFlags());
    const rows: any = await inTenant(() =>
      ctl.overridesHistory('store-1', '100'),
    );
    expect(rows[0].reason).toBe('External value kept by A B');
    expect(rows[0].occurrences).toBe(1);
    expect(calls.some((c) => c.text.includes('FROM "User" u'))).toBe(true);
    expect(calls.some((c) => c.text.includes('"UserProfile"'))).toBe(false);
  });

  it('overrides history fallback: field states when no audit items', async () => {
    const { database } = makeDatabase([
      ['FROM "SyncRunItem" i', []],
      ['FROM "ProductStoreFieldState" f', [{ ...rawFieldState }]],
      ['FROM "Store" s', [{ id: 'store-1', name: 'Shop One', kind: 'SHOPIFY' }]],
      ['FROM "Product" p', [{ id: 'prod-1', name: 'Panjabi', sku: 'SKU-1' }]],
    ]);
    const ctl = makeController(makePrisma(), database, enabledFlags());
    const rows: any = await inTenant(() =>
      ctl.overridesHistory(undefined, undefined),
    );
    expect(rows[0]).toMatchObject({
      status: 'CONFLICT', objectType: 'PRODUCT',
      reason: 'Override detected — awaiting review',
    });
    expect(rows[0].createdAt).toEqual(UPDATED);
  });
});
