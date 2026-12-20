import { attachSqlFake, installTenantContext, withSqlWriteFallback } from '../../testing/sql-fake';
installTenantContext();
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { StoresService } from '../stores.service';
import { DistributionService } from '../distribution/distribution.service';
import { StoreAvailabilityService } from '../distribution/store-availability.service';
import { WebhookFailuresService } from '../webhooks/webhook-failures.service';
import { StoreWebhookHealthService } from '../webhooks/store-webhook-health.service';
import { MarketingConnectionsService } from '../../marketing/marketing-connections.service';
import { MarketingFundingService } from '../../marketing/marketing-funding.service';
import { MarketingPaymentService } from '../../marketing/marketing-payment.service';
import { MarketingAttributionService } from '../../marketing/marketing-attribution.service';
import { MarketingEntitiesService } from '../../marketing/marketing-entities.service';

/**
 * Packet13f golden (stores + marketing extension, same
 * 'stores.reads' / 'marketing.reads' keys, flag OFF): +63 safe
 * pure-read sites (stores 30, marketing 33). Exact-output
 * equivalence of representative reads on both paths + SQL /
 * parameter shape + tenant isolation + secret exclusion.
 *
 * Fakes only — NOT real-DB golden proof (DEC-22). The owed
 * real-DB proof landed in packet14:
 * test/golden/packet14-13ef-stores-marketing.golden.spec.ts
 * (embedded PG, zero-diff + isolation + secret exclusion).
 * Flag-on still needs shadow/soak; flag-off is containment.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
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
  'marketing.reads': {
    owner: 'drizzle-migration',
    description: 'Marketing read closure served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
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
const enabled = (key: string) =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: key });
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
    async (
      _id: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _o?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query, calls };
}

/** Every tenant-table query is tenant-scoped; no secret column
 * is ever selected (platform registry join is the one global
 * table, reached by FK, and carries no tenant data). */
function assertSafeSql(calls: Array<{ sql: string; params: unknown[] }>) {
  for (const { sql, params } of calls) {
    expect(sql).not.toMatch(
      /accessTokenEnc|refreshTokenEnc|credentialsEnc|identityFingerprint|marketing_app_secret/,
    );
    if (sql.includes('"MarketingPlatform"')) {
      expect(sql).toContain('p.id = ANY($1::text[])');
    } else {
      expect(sql).toContain('tenant_id = $1');
      expect(params[0]).toBe(TENANT_ID);
    }
    expect(sql).not.toMatch(/INSERT|UPDATE|DELETE/);
  }
}

function normalize(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_k, v) =>
      v instanceof Prisma.Decimal ? `dec:${v.toString()}` : v,
    ),
  );
}
const expectGolden = (a: unknown, b: unknown) =>
  expect(normalize(a)).toEqual(normalize(b));

// ── Stores ─────────────────────────────────────────────────────

function storesService(prisma: any, database?: any, flags?: any) {
  return new StoresService({} as never, {} as never, undefined, undefined, undefined, undefined, undefined, undefined, withSqlWriteFallback(database, prisma) as never, flags);
}

const failureRow = {
  tenantId: TENANT_ID, id: 'fail-1', storeId: 'store-1',
  deliveryKey: 'dk-1', topic: 'orders/create', reason: 'INGEST_FAILED',
  status: 'OPEN', payload: { externalOrderId: 'ext-9', total: 500 },
  occurrences: 2, firstSeenAt: CREATED, lastSeenAt: UPDATED, resolvedAt: null,
};

describe('packet13f stores golden', () => {
  it('syncStates + storeProducts + orderSyncRows + health: zero diff', async () => {
    const prisma: any = {
      store: { findUnique: jest.fn().mockResolvedValue({ id: 'store-1' }) },
      productStoreAssignment: {
        findMany: jest.fn().mockResolvedValue([{ productId: 'prod-1' }, { productId: 'prod-2' }]),
      },
      storeProductMapping: {
        findMany: jest.fn().mockResolvedValue([{ productId: 'prod-1' }]),
      },
      syncRunItem: {
        findMany: jest.fn().mockResolvedValue([
          { productId: 'prod-2', status: 'FAILED', reason: 'boom' },
          { productId: 'prod-1', status: 'COMPLETED', reason: null },
        ]),
      },
      order: { count: jest.fn().mockResolvedValue(7) },
      syncAttempt: {
        count: jest.fn().mockResolvedValue(3),
        findMany: jest.fn().mockResolvedValue([{
          tenantId: TENANT_ID, id: 'att-1', runId: null, storeId: 'store-1',
          objectType: 'ORDER', objectKey: 'ext-1', productId: null, field: null,
          attemptNo: 1, status: 'PENDING', errorCategory: null,
          errorMessage: 'waiting', nextRetryAt: null,
          createdAt: CREATED, updatedAt: UPDATED,
        }]),
      },
      storeWebhookFailure: { findMany: jest.fn().mockResolvedValue([failureRow]) },
      storeOrderMapping: { findMany: jest.fn().mockResolvedValue([]) },
      product: {
        findMany: jest.fn().mockResolvedValue([{
          id: 'prod-1', name: 'Panjabi', sku: 'SKU-1', status: 'active',
          isActive: true, basePrice: new Prisma.Decimal('1500.50'),
          salePrice: new Prisma.Decimal('1200.00'),
        }]),
      },
      storeHealthCheck: {
        findFirst: jest.fn().mockResolvedValue({
          tenantId: TENANT_ID, id: 'hc-1', storeId: 'store-1',
          state: 'HEALTHY', reason: 'ok', reachable: true,
          authenticated: true, permissionsOk: true, mediaReachable: null,
          detail: null, checkedAt: CREATED,
        }),
      },
    };
    const off = storesService(prisma);
    const goldenStates = await off.syncStates('store-1');
    const goldenProducts = await off.storeProducts('store-1', { search: 'pan%' });
    const goldenFailed = await off.orderSyncRows('store-1', { state: 'failed' });
    const goldenPending = await off.orderSyncRows('store-1', { state: 'pending' });
    const goldenHealth = await off.health('store-1');

    const { database, calls, withTenant } = makeDb((sql) => {
      if (sql.includes('FROM "Store"')) return [{ id: 'store-1' }];
      if (sql.includes('"ProductStoreAssignment"'))
        return [{ productId: 'prod-1' }, { productId: 'prod-2' }];
      if (sql.includes('"StoreProductMapping"')) return [{ productId: 'prod-1' }];
      if (sql.includes('"SyncRunItem"'))
        return [
          { productId: 'prod-2', status: 'FAILED', reason: 'boom' },
          { productId: 'prod-1', status: 'COMPLETED', reason: null },
        ];
      if (sql.includes('FROM "Order"')) return [{ total: 7 }];
      if (sql.startsWith('SELECT count(*)') && sql.includes('"SyncAttempt"'))
        return [{ total: 3 }];
      if (sql.includes('"SyncAttempt"'))
        return [{
          tenantId: TENANT_ID, id: 'att-1', runId: null, storeId: 'store-1',
          objectType: 'ORDER', objectKey: 'ext-1', productId: null, field: null,
          attemptNo: 1, status: 'PENDING', errorCategory: null,
          errorMessage: 'waiting', nextRetryAt: null,
          createdAt: CREATED, updatedAt: UPDATED,
        }];
      if (sql.includes('"StoreWebhookFailure"')) return [failureRow];
      if (sql.includes('"StoreOrderMapping"')) return [];
      if (sql.includes('FROM "Product"'))
        return [{
          id: 'prod-1', name: 'Panjabi', sku: 'SKU-1', status: 'active',
          isActive: true, basePrice: '1500.50', salePrice: '1200.00',
        }];
      if (sql.includes('"StoreHealthCheck"'))
        return [{
          tenantId: TENANT_ID, id: 'hc-1', storeId: 'store-1',
          state: 'HEALTHY', reason: 'ok', reachable: true,
          authenticated: true, permissionsOk: true, mediaReachable: null,
          detail: null, checkedAt: CREATED,
        }];
      return [];
    });
    const on = storesService(prisma, database, enabled('stores.reads'));
    expectGolden(await inTenant(() => on.syncStates('store-1')), goldenStates);
    expectGolden(
      await inTenant(() => on.storeProducts('store-1', { search: 'pan%' })),
      goldenProducts,
    );
    expectGolden(
      await inTenant(() => on.orderSyncRows('store-1', { state: 'failed' })),
      goldenFailed,
    );
    expectGolden(
      await inTenant(() => on.orderSyncRows('store-1', { state: 'pending' })),
      goldenPending,
    );
    expectGolden(await inTenant(() => on.health('store-1')), goldenHealth);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    assertSafeSql(calls);
    // ILIKE search term is escaped, never raw-interpolated.
    const searchCall = calls.find((c) => c.sql.includes('ILIKE'));
    expect(searchCall?.params).toContain('%pan\\%%');
    // Decimal exactness: trailing zeros survive.
    const products: any = await inTenant(() =>
      on.storeProducts('store-1', {}),
    );
    expect(products.data[0].basePrice).toBeInstanceOf(Prisma.Decimal);
    expect(products.data[0].salePrice.toString()).toBe('1200');
  });

  it('health 404 + distribution + failures + webhook health: zero diff', async () => {
    const prisma: any = {
      store: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.id === 'prod-1'
            ? null
            : { id: where.id, kind: 'SHOPIFY', name: 'Shop', status: 'CONNECTED', healthState: 'HEALTHY', lastHealthCheckAt: CREATED },
        ),
        findMany: jest.fn().mockResolvedValue([
          { id: 'store-1', kind: 'SHOPIFY', name: 'Shop' },
          { id: 'store-2', kind: 'NATIVE', name: 'Native' },
        ]),
      },
      product: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'prod-1', status: 'active', isActive: true, categoryId: 'cat-1',
          productCategories: [{ categoryId: 'cat-1' }],
        }),
      },
      productStoreAssignment: {
        findMany: jest.fn().mockResolvedValue([{ storeId: 'store-1', available: true }]),
      },
      storeAvailabilityRule: {
        findMany: jest.fn().mockResolvedValue([{
          tenantId: TENANT_ID, id: 'rule-1', storeId: 'store-1',
          categoryId: 'cat-1', available: true, inheritFromParent: false,
          createdAt: CREATED, updatedAt: UPDATED,
        }]),
      },
      category: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'cat-1', name: 'Panjabi', slug: 'panjabi', parentId: null },
        ]),
      },
      storeWebhookFailure: {
        count: jest.fn(async ({ where }: any) => (where?.lastSeenAt ? 0 : 1)),
        findMany: jest.fn().mockResolvedValue([failureRow]),
      },
      storeWebhookDelivery: {
        count: jest.fn().mockResolvedValue(4),
        findFirst: jest.fn().mockResolvedValue({ firstSeenAt: CREATED, topic: 'orders/create' }),
      },
      syncRun: {
        findMany: jest.fn().mockResolvedValue([
          { createdCount: 2, updatedCount: 1, skippedCount: 0, failedCount: 0 },
        ]),
        findFirst: jest.fn().mockResolvedValue({
          id: 'run-1', status: 'COMPLETED', startedAt: CREATED,
          finishedAt: UPDATED, failedCount: 0,
        }),
      },
      storeSyncIssue: { findMany: jest.fn().mockResolvedValue([]) },
    };
    // intake helpers use prisma.storeWebhookFailure.count/findFirst
    prisma.storeWebhookFailure.findFirst = jest.fn().mockResolvedValue(null);

    const distOff = new DistributionService(new StoreAvailabilityService(), attachSqlFake(prisma) as never);
    const goldenAvail = await distOff.getAvailability('prod-1');
    const goldenRules = await distOff.listRules('store-1');
    const failOff = new WebhookFailuresService({} as never, {} as never, attachSqlFake(prisma) as never);
    const goldenFailures = await failOff.listFailures('store-1', { status: 'OPEN' });
    const healthOff = new StoreWebhookHealthService({} as never, attachSqlFake(prisma) as never);
    const goldenHealth = await healthOff.getHealth('store-1');

    const { database, calls } = makeDb((sql) => {
      if (sql.includes('FROM "Product"'))
        return [{ id: 'prod-1', status: 'active', isActive: true, categoryId: 'cat-1' }];
      if (sql.includes('"ProductCategory"')) return [{ categoryId: 'cat-1' }];
      if (sql.includes('s.kind::text AS kind FROM "Store"'))
        return [{ kind: 'SHOPIFY' }];
      if (sql.includes('"healthState"'))
        return [{
          name: 'Shop', kind: 'SHOPIFY', status: 'CONNECTED',
          healthState: 'HEALTHY', lastHealthCheckAt: CREATED,
        }];
      if (sql.includes('FROM "Store"'))
        return [
          { id: 'store-1', kind: 'SHOPIFY', name: 'Shop' },
          { id: 'store-2', kind: 'NATIVE', name: 'Native' },
        ];
      if (sql.includes('"ProductStoreAssignment"'))
        return [{ storeId: 'store-1', available: true }];
      if (sql.includes('"StoreAvailabilityRule"'))
        return [{
          tenantId: TENANT_ID, id: 'rule-1', storeId: 'store-1',
          categoryId: 'cat-1', available: true, inheritFromParent: false,
          createdAt: CREATED, updatedAt: UPDATED,
        }];
      if (sql.includes('FROM "Category"'))
        return [{ id: 'cat-1', name: 'Panjabi', slug: 'panjabi', parentId: null }];
      if (sql.startsWith('SELECT count(*)') && sql.includes('"StoreWebhookFailure"'))
        return [{ total: sql.includes("status = 'OPEN'") && sql.includes('lastSeenAt') && sql.includes('>=') ? 0 : 1 }];
      if (sql.includes('"StoreWebhookFailure"') && sql.includes('LIMIT 1'))
        return [];
      if (sql.includes('"StoreWebhookFailure"')) return [failureRow];
      if (sql.startsWith('SELECT count(*)') && sql.includes('"StoreWebhookDelivery"'))
        return [{ total: 4 }];
      if (sql.includes('"StoreWebhookDelivery"'))
        return [{ firstSeenAt: CREATED, topic: 'orders/create' }];
      if (sql.includes('"SyncRun"') && sql.includes('LIMIT 1'))
        return [{
          id: 'run-1', status: 'COMPLETED', startedAt: CREATED,
          finishedAt: UPDATED, failedCount: 0,
        }];
      if (sql.includes('"SyncRun"'))
        return [{ createdCount: 2, updatedCount: 1, skippedCount: 0, failedCount: 0 }];
      if (sql.includes('"StoreSyncIssue"')) return [];
      return [];
    });
    const distOn = new DistributionService(new StoreAvailabilityService(), withSqlWriteFallback(database, prisma) as never, enabled('stores.reads'));
    expectGolden(await inTenant(() => distOn.getAvailability('prod-1')), goldenAvail);
    expectGolden(await inTenant(() => distOn.listRules('store-1')), goldenRules);
    const failOn = new WebhookFailuresService({} as never, {} as never, withSqlWriteFallback(database, prisma) as never, enabled('stores.reads'));
    expectGolden(
      await inTenant(() => failOn.listFailures('store-1', { status: 'OPEN' })),
      goldenFailures,
    );
    const healthOn = new StoreWebhookHealthService({} as never, withSqlWriteFallback(database, prisma) as never, enabled('stores.reads'));
    expectGolden(await inTenant(() => healthOn.getHealth('store-1')), goldenHealth);
    assertSafeSql(calls);

    // 404 parity: missing store on the Drizzle path.
    const missing = makeDb(() => []);
    const svc = storesService(prisma, missing.database, enabled('stores.reads'));
    await expect(inTenant(() => svc.health('nope'))).rejects.toThrow('Store not found');
  });
});

// ── Marketing ──────────────────────────────────────────────────

const platformRow = {
  id: 'plat-1', name: 'Meta', slug: 'facebook', status: 'active',
  createdAt: CREATED,
};
const connectionRow = {
  tenantId: TENANT_ID, id: 'conn-1', platformId: 'plat-1',
  providerUserId: 'pu-1', providerBusinessId: null, tokenType: 'system-user',
  tokenExpiry: null, status: 'connected', lastSyncAt: CREATED,
  lastError: null, createdAt: CREATED, updatedAt: UPDATED,
};
const adAccountRow = {
  tenantId: TENANT_ID, id: 'acc-1', connectionId: 'conn-1', businessId: null,
  providerAccountId: 'act_1', name: 'Main', currency: 'USD', timezone: null,
  status: 'ACTIVE', isActive: true, defaultPaymentAccountId: null,
  lastSyncAt: null, lastError: null, createdAt: CREATED, updatedAt: UPDATED,
};
const campaignRow = {
  tenantId: TENANT_ID, id: 'camp-1', adAccountId: 'acc-1',
  providerCampaignId: 'pc-1', name: 'Eid Sale', objective: null,
  buyingType: null, status: 'ACTIVE', effectiveStatus: 'ACTIVE',
  dailyBudget: '100.00', lifetimeBudget: null, createdTime: null,
  updatedTime: null, startTime: null, stopTime: null, isArchived: false,
  deletedFromProvider: false, lastSyncedAt: null,
  createdAt: CREATED, updatedAt: UPDATED,
};
const prismaCampaign = {
  ...campaignRow,
  dailyBudget: new Prisma.Decimal('100.00'),
};

function connectionsService(prisma: any, database?: any, flags?: any) {
  const db = database ?? (flags ? undefined : attachSqlFake(prisma));
  return new MarketingConnectionsService(prisma, {} as never, {} as never, {} as never, undefined, undefined, (db ? withSqlWriteFallback(db, prisma) : undefined) as never, flags);
}

describe('packet13f marketing golden', () => {
  it('connections list/findOne/adAccounts/campaigns/insights/audit: zero diff, no tokens', async () => {
    const prisma: any = {
      marketingConnection: {
        findMany: jest.fn().mockResolvedValue([{
          ...connectionRow, accessTokenEnc: 'SECRET', refreshTokenEnc: 'SECRET2',
          platform: platformRow, _count: { adAccounts: 1 }, adAccountsCount: 1,
        }]),
        findFirst: jest.fn().mockResolvedValue({
          ...connectionRow, accessTokenEnc: 'SECRET', refreshTokenEnc: null,
          platform: platformRow, adAccounts: [adAccountRow],
        }),
      },
      marketingPlatform: { findMany: jest.fn().mockResolvedValue([platformRow]) },
      adAccount: {
        findMany: jest.fn().mockResolvedValue([{
          ...adAccountRow,
          connection: {
            id: 'conn-1', status: 'connected', providerUserId: 'pu-1',
            createdAt: CREATED, platform: platformRow,
          },
          _count: { campaigns: 1, fundingEntries: 0, payments: 0 },
          campaignsCount: 1, fundingCount: 0, paymentsCount: 0,
          syncStatus: null,
        }]),
        count: jest.fn().mockResolvedValue(1),
        findFirst: jest.fn().mockResolvedValue({
          ...adAccountRow,
          connection: {
            id: 'conn-1', status: 'connected', providerUserId: 'pu-1',
            createdAt: CREATED, platform: platformRow,
          },
          syncStatus: null, campaigns: [prismaCampaign],
        }),
      },
      marketingCampaign: {
        findMany: jest.fn().mockResolvedValue([{
          ...prismaCampaign,
          adAccount: { id: 'acc-1', name: 'Main', providerAccountId: 'act_1' },
          _count: { adSets: 0, orderAttributions: 2 },
          adSetsCount: 0, attributionsCount: 2,
        }]),
        count: jest.fn().mockResolvedValue(1),
        findFirst: jest.fn().mockResolvedValue({
          ...prismaCampaign,
          adAccount: {
            ...adAccountRow,
            connection: {
              id: 'conn-1', status: 'connected', providerUserId: 'pu-1',
              createdAt: CREATED, platform: platformRow,
            },
          },
          adSets: [],
        }),
      },
      marketingProductAssignment: { findMany: jest.fn().mockResolvedValue([]) },
      product: { findMany: jest.fn().mockResolvedValue([]) },
      marketingCampaignInsight: {
        findMany: jest.fn().mockResolvedValue([{
          tenantId: TENANT_ID, id: 'ins-1', campaignId: 'camp-1',
          date: new Date('2026-12-01T00:00:00.000Z'), impressions: 10,
          reach: 8, clicks: 2, cpc: new Prisma.Decimal('1.5000'), cpm: null,
          ctr: null, spend: new Prisma.Decimal('3.0000'), purchases: 1,
          purchaseValue: new Prisma.Decimal('50.0000'), roas: null,
          frequency: null, syncedAt: CREATED,
          campaign: { id: 'camp-1', name: 'Eid Sale' },
        }]),
        count: jest.fn().mockResolvedValue(1),
        groupBy: jest.fn().mockResolvedValue([{
          campaignId: 'camp-1',
          _sum: {
            spend: new Prisma.Decimal('3.0000'), impressions: 10,
            clicks: 2, purchases: 1,
          },
        }]),
      },
      marketingAuditLog: {
        findMany: jest.fn().mockResolvedValue([{
          tenantId: TENANT_ID, id: 'aud-1', action: 'connection.create',
          entityType: 'connection', entityId: 'conn-1', actorId: null,
          actorEmail: null, metadata: {}, createdAt: CREATED,
        }]),
        count: jest.fn().mockResolvedValue(1),
      },
    };
    const off = connectionsService(prisma);
    const goldenList = await off.list();
    const goldenOne = await off.findOne('conn-1');
    const goldenAccounts = await off.listAdAccountsPaginated(1, 20);
    const goldenAccount = await off.getAdAccount('acc-1');
    const goldenCampaigns = await off.listCampaigns(1, 20, undefined, undefined, undefined, '2026-12-01', '2026-12-02');
    const goldenCampaign = await off.getCampaign('camp-1');
    const goldenInsights = await off.listInsights();
    const goldenAudit = await off.listAudit(1, 20);

    const { database, calls } = makeDb((sql) => {
      if (sql.includes('"MarketingPlatform"')) return [platformRow];
      if (sql.startsWith('SELECT count(*)') && sql.includes('"MarketingCampaignInsight"'))
        return [{ total: 1 }];
      if (sql.includes('GROUP BY')) return [{
        entityId: 'camp-1', spend: '3.0000', impressions: '10',
        clicks: '2', purchases: '1',
      }];
      if (sql.includes('"MarketingCampaignInsight"'))
        return [{
          tenantId: TENANT_ID, id: 'ins-1', campaignId: 'camp-1',
          date: '2026-12-01', impressions: 10, reach: 8, clicks: 2,
          cpc: '1.5000', cpm: null, ctr: null, spend: '3.0000', purchases: 1,
          purchaseValue: '50.0000', roas: null, frequency: null,
          syncedAt: CREATED, campaign__id: 'camp-1', campaign__name: 'Eid Sale',
        }];
      if (sql.includes('"MarketingAuditLog"') && sql.startsWith('SELECT count(*)'))
        return [{ total: 1 }];
      if (sql.includes('"MarketingAuditLog"'))
        return [{
          tenantId: TENANT_ID, id: 'aud-1', action: 'connection.create',
          entityType: 'connection', entityId: 'conn-1', actorId: null,
          actorEmail: null, metadata: {}, createdAt: CREATED,
        }];
      if (sql.includes('"MarketingProductAssignment"')) return [];
      if (sql.includes('FROM "Product"')) return [];
      if (sql.includes('"MarketingConnection"') && sql.includes('adAccountsCount'))
        return [{ ...connectionRow, adAccountsCount: 1 }];
      if (sql.includes('"MarketingConnection"') && sql.includes('platformId') && sql.includes('ANY'))
        return [{
          id: 'conn-1', status: 'connected', providerUserId: 'pu-1',
          createdAt: CREATED, platformId: 'plat-1',
        }];
      if (sql.includes('"MarketingConnection"')) return [connectionRow];
      if (sql.includes('"AdAccount"') && sql.includes('campaignsCount'))
        return [{
          ...adAccountRow, campaignsCount: 1, fundingCount: 0, paymentsCount: 0,
        }];
      if (sql.startsWith('SELECT count(*)') && sql.includes('"AdAccount"') && sql.includes('FROM "AdAccount" a WHERE'))
        return [{ total: 1 }];
      if (sql.startsWith('SELECT count(*)') && sql.includes('"MarketingCampaign"'))
        return [{ total: 1 }];
      if (sql.includes('"MarketingCampaign"') && sql.includes('adSetsCount'))
        return [{
          ...campaignRow, adAccount__id: 'acc-1', adAccount__name: 'Main',
          adAccount__providerAccountId: 'act_1', adSetsCount: 0,
          attributionsCount: 2,
        }];
      if (sql.includes('"MarketingCampaign"')) return [campaignRow];
      if (sql.includes('"MarketingAdSet"')) return [];
      if (sql.includes('"MarketingSyncStatus"')) return [];
      if (sql.startsWith('SELECT count(*)') && sql.includes('"AdAccount"'))
        return [{ total: 1 }];
      if (sql.includes('"AdAccount"')) return [adAccountRow];
      return [];
    });
    const on = connectionsService(prisma, database, enabled('marketing.reads'));
    expectGolden(await inTenant(() => on.list()), goldenList);
    expectGolden(await inTenant(() => on.findOne('conn-1')), goldenOne);
    expectGolden(await inTenant(() => on.listAdAccountsPaginated(1, 20)), goldenAccounts);
    expectGolden(await inTenant(() => on.getAdAccount('acc-1')), goldenAccount);
    expectGolden(
      await inTenant(() => on.listCampaigns(1, 20, undefined, undefined, undefined, '2026-12-01', '2026-12-02')),
      goldenCampaigns,
    );
    expectGolden(await inTenant(() => on.getCampaign('camp-1')), goldenCampaign);
    expectGolden(await inTenant(() => on.listInsights()), goldenInsights);
    expectGolden(await inTenant(() => on.listAudit(1, 20)), goldenAudit);
    assertSafeSql(calls);
    const list: any = await inTenant(() => on.list());
    expect(list[0]).not.toHaveProperty('accessTokenEnc');
    expect(list[0]).not.toHaveProperty('refreshTokenEnc');
  });

  it('funding list + payment list/getById/creditDue: zero diff, Decimal exact', async () => {
    const fundingEntry = {
      tenantId: TENANT_ID, id: 'fund-1', platform: 'facebook',
      adAccountId: 'acc-1', paymentId: null, fundingType: 'paid',
      fundingSource: 'BANK', fundingDate: CREATED, currency: 'USD',
      currencyAmount: '100.0000', baseCurrency: 'BDT', baseAmount: '12000.00',
      effectiveRate: '120.0000', feeAmount: null, taxAmount: null,
      reference: null, remarks: null, journalEntryId: null, status: 'posted',
      createdBy: null, postedAt: CREATED, createdAt: CREATED, updatedAt: UPDATED,
    };
    const ledger = {
      tenantId: TENANT_ID, id: 'led-1', fundingEntryId: 'fund-1',
      adAccountId: 'acc-1', fundingType: 'paid', receivedAmount: '100.0000',
      remainingAmount: '40.0000', effectiveRate: '120.0000',
      consumedAmount: '60.0000', status: 'confirmed',
      createdAt: CREATED, updatedAt: UPDATED,
    };
    const payment = {
      tenantId: TENANT_ID, id: 'pay-1', adAccountId: 'acc-1',
      providerPaymentId: null, platformAmount: '50.0000',
      platformCurrency: 'USD', actualCost: '6000.00', baseCurrency: 'BDT',
      effectiveRate: '120.0000', feeAmount: null, taxAmount: null,
      processingFee: null, sourceAccountId: null, paymentDate: CREATED,
      status: 'reconciled', notes: null, journalEntryId: null,
      reconciledAt: CREATED, createdAt: CREATED, updatedAt: UPDATED,
    };
    const dec = (o: any, fields: string[]) => ({
      ...o,
      ...Object.fromEntries(fields.map((f) => [f, o[f] == null ? null : new Prisma.Decimal(o[f])])),
    });
    const prisma: any = {
      marketingFundingEntry: {
        findMany: jest.fn().mockResolvedValue([{
          ...dec(fundingEntry, ['currencyAmount', 'baseAmount', 'effectiveRate', 'feeAmount', 'taxAmount']),
          adAccount: adAccountRow,
          ledger: [dec(ledger, ['receivedAmount', 'remainingAmount', 'effectiveRate', 'consumedAmount'])],
        }]),
        count: jest.fn().mockResolvedValue(1),
      },
      marketingFundingLedger: {
        findMany: jest.fn().mockResolvedValue([
          dec(ledger, ['receivedAmount', 'remainingAmount', 'effectiveRate', 'consumedAmount']),
        ]),
      },
      marketingPayment: {
        findMany: jest.fn(async (args: any) =>
          args?.select
            ? [{ adAccountId: 'acc-1', actualCost: new Prisma.Decimal('6000.00') }]
            : [{
                ...dec(payment, ['platformAmount', 'actualCost', 'effectiveRate', 'feeAmount', 'taxAmount', 'processingFee']),
                adAccount: adAccountRow, sourceAccount: null, journalEntry: null,
              }],
        ),
        count: jest.fn().mockResolvedValue(1),
        findFirst: jest.fn().mockResolvedValue({
          ...dec(payment, ['platformAmount', 'actualCost', 'effectiveRate', 'feeAmount', 'taxAmount', 'processingFee']),
          adAccount: adAccountRow, sourceAccount: null, journalEntry: null,
        }),
      },
      adAccount: {
        findMany: jest.fn().mockResolvedValue([{
          ...adAccountRow,
          fundingLedger: [dec(ledger, ['receivedAmount', 'remainingAmount', 'effectiveRate', 'consumedAmount'])],
          payments: [],
        }]),
      },
      marketingCampaign: {
        findMany: jest.fn().mockResolvedValue([{ id: 'camp-1', adAccountId: 'acc-1' }]),
      },
      account: { findFirst: jest.fn().mockResolvedValue({ id: 'acct-payable' }) },
      journalEntryLine: {
        findMany: jest.fn().mockResolvedValue([{
          credit: new Prisma.Decimal('7000.00'),
          entry: { description: 'Marketing threshold (unfunded) — campaign 11111111-2222-4333-8444-555555555555' },
        }]),
      },
    };
    // campaign id in description must map: use camp uuid instead
    prisma.marketingCampaign.findMany.mockResolvedValue([
      { id: '11111111-2222-4333-8444-555555555555', adAccountId: 'acc-1' },
    ]);

    const fundingOff = new MarketingFundingService(attachSqlFake(prisma), {} as never, attachSqlFake(prisma) as never);
    const goldenFunding = await fundingOff.list(1, 20);
    const paymentOff = new MarketingPaymentService(attachSqlFake(prisma), {} as never, attachSqlFake(prisma) as never);
    const goldenPayments = await paymentOff.list(1, 20);
    const goldenPayment = await paymentOff.getById('pay-1');
    const goldenCredit = await paymentOff.creditDuePosition();

    const { database, calls } = makeDb((sql) => {
      if (sql.startsWith('SELECT count(*)') && sql.includes('"MarketingFundingEntry"'))
        return [{ total: 1 }];
      if (sql.includes('"MarketingFundingEntry"')) return [fundingEntry];
      if (sql.includes('"MarketingFundingLedger"')) return [ledger];
      if (sql.startsWith('SELECT count(*)') && sql.includes('"MarketingPayment"'))
        return [{ total: 1 }];
      if (sql.includes('"MarketingPayment"') && sql.includes("'reconciled'"))
        return [{ adAccountId: 'acc-1', actualCost: '6000.00' }];
      if (sql.includes('"MarketingPayment"')) return [payment];
      if (sql.includes('"MarketingCampaign"'))
        return [{ id: '11111111-2222-4333-8444-555555555555', adAccountId: 'acc-1' }];
      if (sql.includes('"JournalEntryLine"'))
        return [{
          credit: '7000.00',
          description: 'Marketing threshold (unfunded) — campaign 11111111-2222-4333-8444-555555555555',
        }];
      if (sql.includes('FROM "Account"')) return [{ id: 'acct-payable' }];
      if (sql.includes('"AdAccount"')) return [adAccountRow];
      return [];
    });
    const fundingOn = new MarketingFundingService(prisma, {} as never, withSqlWriteFallback(database, prisma) as never, enabled('marketing.reads'));
    expectGolden(await inTenant(() => fundingOn.list(1, 20)), goldenFunding);
    const paymentOn = new MarketingPaymentService(prisma, {} as never, withSqlWriteFallback(database, prisma) as never, enabled('marketing.reads'));
    expectGolden(await inTenant(() => paymentOn.list(1, 20)), goldenPayments);
    expectGolden(await inTenant(() => paymentOn.getById('pay-1')), goldenPayment);
    expectGolden(await inTenant(() => paymentOn.creditDuePosition()), goldenCredit);
    assertSafeSql(calls);
  });

  it('aliases key-pinned + entities list/suggest secret-free: zero diff', async () => {
    const assignment = {
      tenantId: TENANT_ID, id: 'asg-1', level: 'campaign',
      campaignId: 'camp-1', adSetId: null, adId: null, productId: 'prod-1',
      source: 'manual', confidence: null, createdBy: null,
      createdAt: CREATED, updatedAt: UPDATED,
    };
    const prisma: any = {
      systemSetting: {
        findFirst: jest.fn().mockResolvedValue({
          value: JSON.stringify({ eid: 'camp-1' }),
        }),
      },
      marketingCampaign: {
        findMany: jest.fn().mockResolvedValue([{ id: 'camp-1', name: 'Eid Sale' }]),
        findFirst: jest.fn().mockResolvedValue({
          id: 'camp-1', name: 'Eid Sale', providerCampaignId: 'pc-1',
          status: 'ACTIVE', isArchived: false, deletedFromProvider: false,
          adAccount: {
            providerAccountId: 'act_1',
            connection: {
              accessTokenEnc: 'SECRET',
              platform: { slug: 'facebook' },
            },
          },
        }),
      },
      marketingProductAssignment: {
        findMany: jest.fn().mockResolvedValue([assignment]),
      },
      product: {
        findMany: jest.fn(async (args: any) =>
          args?.where
            ? [{ id: 'prod-1', name: 'Panjabi', slug: 'panjabi' }]
            : [{ id: 'prod-2', name: 'Kurti', slug: 'kurti' }],
        ),
      },
      orderAttribution: { findMany: jest.fn().mockResolvedValue([]) },
      orderItem: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const attrOff = new MarketingAttributionService(attachSqlFake(prisma), attachSqlFake(prisma) as never);
    const goldenAliases = await attrOff.listCampaignAliases();
    const entOff = new MarketingEntitiesService(attachSqlFake(prisma), {} as never, {} as never, attachSqlFake(prisma) as never);
    const goldenAssignments = await entOff.listAssignments('campaign', 'camp-1');
    const goldenSuggest = await entOff.suggestProducts('campaign', 'camp-1');

    const { database, calls } = makeDb((sql, params) => {
      if (sql.includes('"SystemSetting"')) {
        expect(params).toEqual([TENANT_ID, 'marketing_campaign_aliases']);
        return [{ value: JSON.stringify({ eid: 'camp-1' }) }];
      }
      if (sql.includes('"MarketingCampaign"') && sql.includes('e.name'))
        return [{ name: 'Eid Sale' }];
      if (sql.includes('"MarketingCampaign"'))
        return [{ id: 'camp-1', name: 'Eid Sale' }];
      if (sql.includes('"MarketingProductAssignment"')) return [assignment];
      if (sql.includes('FROM "Product"') && sql.includes('ANY'))
        return [{ id: 'prod-1', name: 'Panjabi', slug: 'panjabi' }];
      if (sql.includes('FROM "Product"'))
        return [{ id: 'prod-2', name: 'Kurti', slug: 'kurti' }];
      if (sql.includes('"OrderAttribution"')) return [];
      return [];
    });
    const attrOn = new MarketingAttributionService(prisma, withSqlWriteFallback(database, prisma) as never, enabled('marketing.reads'));
    expectGolden(await inTenant(() => attrOn.listCampaignAliases()), goldenAliases);
    const entOn = new MarketingEntitiesService(prisma, {} as never, {} as never, withSqlWriteFallback(database, prisma) as never, enabled('marketing.reads'));
    expectGolden(
      await inTenant(() => entOn.listAssignments('campaign', 'camp-1')),
      goldenAssignments,
    );
    expectGolden(
      await inTenant(() => entOn.suggestProducts('campaign', 'camp-1')),
      goldenSuggest,
    );
    assertSafeSql(calls);
    // Secret-free entity load: connection table never touched.
    expect(calls.some((c) => c.sql.includes('"MarketingConnection"'))).toBe(false);
  });

  it('flag matrix: off / master-off / cohort mismatch still pinned SQL; on without DB throws', async () => {
    const prisma: any = {
      marketingConnection: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const { database, withTenant } = makeDb(() => []);
    for (const flags of [
      makeFlags({}),
      makeFlags({ DRIZZLE_CLOSURES: 'marketing.reads' }),
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'marketing.reads',
        DRIZZLE_CLOSURE_MARKETING_READS_TENANTS: OTHER_TENANT_ID,
      }),
    ]) {
      const svc = connectionsService(prisma, database, flags);
      await inTenant(() => svc.list());
    }
    expect(withTenant).toHaveBeenCalledTimes(3);

    const noDb = connectionsService(prisma, undefined, enabled('marketing.reads'));
    await expect(inTenant(() => noDb.list())).rejects.toThrow(
      'refusing to silently fall back to Prisma',
    );
  });
});
