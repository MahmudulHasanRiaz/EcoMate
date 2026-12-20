import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { FeedService } from '../feed.service';
import {
  mapFeedConfigRow,
  mapFeedLogRow,
  mapFeedProductRow,
} from '../feed-drizzle.repository';

/**
 * Packet13e feed dual-path reads ('feed.reads', tags pattern).
 * Fakes only — SQL/parameter/shape/selection proof, NOT real-DB
 * golden equivalence (DEC-22) before enabling anywhere.
 * validateToken + write-adjacent pre-reads stay Prisma pinned.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const REGISTERED = {
  // packet54-C gate checks this key; stays OFF in this spec.
  'feed.regenerate-token-presence': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
  'feed.reads': {
    owner: 'drizzle-migration',
    description: 'Feed read closures served by Drizzle.',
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
const enabled = () =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'feed.reads' });

const rawConfig = {
  id: 'cfg-1', tenantId: TENANT_ID, tenant_id: TENANT_ID, platform: 'meta',
  secureToken: 'tok', isActive: true, excludeOutOfStock: true,
  minPriceFilter: '100.00', googleProductCategory: null,
  lastFetchedAt: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T10:00:00.000Z'),
};
const rawProduct = {
  id: 'p-1', name: 'Panjabi', slug: 'panjabi', type: 'variable',
  description: null, shortDesc: 'short', basePrice: '1500.00',
  salePrice: '1200.00', sku: 'SKU1', images: ['/a.jpg'],
  availabilityMode: 'INVENTORY_CONTROLLED', managedStockQuantity: 0,
  reservedStock: 0, brand: { name: 'BrandX' },
  productCategories: [{ category: { name: 'Panjabi' } }],
  variants: [{
    id: 'v-1', sku: 'SKU1-M', price: '1600.00', salePrice: null,
    managedStockQuantity: 5, reservedStock: 1, image: null,
    images: [], attributeValues: [
      { attributeValue: { value: 'M', attribute: { name: 'Size' } } },
    ],
  }],
};
const rawLog = {
  id: 'log-1', tenantId: TENANT_ID, tenant_id: TENANT_ID, platform: 'meta',
  ipAddress: '1.2.3.4', userAgent: 'ua', statusCode: 200,
  durationMs: 42, fetchedAt: new Date('2026-12-03T10:00:00.000Z'),
};

function makePrisma() {
  return {
    isRestoreWriteBlocked: jest.fn().mockResolvedValue(false),
    systemSetting: { findFirst: jest.fn().mockResolvedValue({ value: 'Store' }) },
    productFeedConfig: {
      findFirst: jest.fn().mockResolvedValue({ ...rawConfig, minPriceFilter: new Prisma.Decimal('100.00') }),
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-cfg' }]),
      create: jest.fn().mockResolvedValue({ id: 'new' }),
      update: jest.fn().mockResolvedValue({ id: 'cfg-1' }),
    },
    productFeedLog: {
      findMany: jest.fn().mockResolvedValue([{ id: 'prisma-log' }]),
      create: jest.fn().mockResolvedValue({}),
    },
    product: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(7),
    },
    physicalInventory: { groupBy: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'p-1' }]),
  };
}
const featureFlags = { canUse: jest.fn().mockReturnValue(true) };

/** Router fake: canned rows by table in SQL. */
function makeDatabase() {
  const query = jest.fn(async (sql: string, _p?: unknown[]) => {
    if (sql.includes('FROM "SystemSetting"')) return [{ value: 'Store' }];
    if (sql.includes('count(*)::text AS count')) return [{ count: '7' }];
    if (sql.includes('FROM "ProductFeedConfig"')) return [rawConfig];
    if (sql.includes('FROM "ProductFeedLog"')) return [rawLog];
    if (sql.includes('GROUP BY "productId"'))
      return [{ productId: 'p-1', variantId: 'v-1', qty: '9', reserved: '2' }];
    if (sql.includes('ALWAYS_IN_STOCK')) return [{ id: 'p-1' }];
    if (sql.includes('FROM "Product" p')) return [rawProduct];
    return [];
  });
  const withTenant = jest.fn(
    async (_id: string, fn: (tx: { query: typeof query }) => Promise<unknown>, _o?: unknown) =>
      fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
function svc(prisma: any, database: any, flags?: ClosureFlagsService) {
  return new FeedService(prisma, featureFlags as never, database, flags);
}

describe('packet13e feed mappers', () => {
  it('config: exact shape, Decimal + Dates + nulls', () => {
    const m = mapFeedConfigRow({ ...rawConfig });
    expect(Object.keys(m)).toEqual([
      'id','tenantId','platform','secureToken','isActive','excludeOutOfStock',
      'minPriceFilter','googleProductCategory','lastFetchedAt','createdAt','updatedAt',
    ]);
    expect(m.minPriceFilter).toBeInstanceOf(Prisma.Decimal);
    expect(String(m.minPriceFilter)).toBe('100');
    expect(m.lastFetchedAt).toBeNull();
    expect(m.createdAt).toBeInstanceOf(Date);
  });
  it('product: Decimal prices incl variant, nested shape preserved', () => {
    const m = mapFeedProductRow({ ...rawProduct });
    expect(m.basePrice).toBeInstanceOf(Prisma.Decimal);
    expect(`${m.basePrice}`).toBe('1500');
    expect(m.variants[0].price).toBeInstanceOf(Prisma.Decimal);
    expect(m.variants[0].salePrice).toBeNull();
    expect(m.brand).toEqual({ name: 'BrandX' });
    expect(m.productCategories[0].category.name).toBe('Panjabi');
    expect(m.variants[0].attributeValues[0].attributeValue.value).toBe('M');
  });
  it('log: exact shape', () => {
    const m = mapFeedLogRow({ ...rawLog });
    expect(Object.keys(m)).toEqual([
      'id','tenantId','platform','ipAddress','userAgent','statusCode','durationMs','fetchedAt',
    ]);
  });
});

describe('packet13e feed selection', () => {
  it('flag off: listConfigs/getLogs/preview stay Prisma exact, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const s = svc(prisma, database, makeFlags({}));
    await inTenant(async () => {
      await s.listConfigs();
      await s.getLogs('meta');
      const preview = await s.previewFeed('cfg-1');
      expect(preview.totalProducts).toBe(7);
    });
    expect(prisma.productFeedConfig.findMany).toHaveBeenCalledWith({ orderBy: { platform: 'asc' } });
    expect(prisma.productFeedLog.findMany).toHaveBeenCalledWith({
      where: { platform: 'meta' }, orderBy: { fetchedAt: 'desc' }, take: 100,
    });
    expect(prisma.product.count).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on: listConfigs/getLogs via tenant SQL, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase();
    const s = svc(prisma, database, enabled());
    const configs = await inTenant(() => s.listConfigs());
    const logs = await inTenant(() => s.getLogs('meta'));
    expect(configs[0].id).toBe('cfg-1');
    expect(logs[0].id).toBe('log-1');
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only', operationClass: 'read',
    });
    const sqls = query.mock.calls.map((c) => c[0]);
    expect(sqls[0]).toContain('WHERE tenant_id = $1 ORDER BY platform ASC, id ASC');
    expect(sqls[1]).toContain('WHERE tenant_id = $1 AND platform = $2');
    expect(sqls[1]).toContain('ORDER BY "fetchedAt" DESC, id DESC LIMIT 100');
    expect(query.mock.calls[1][1]).toEqual([TENANT_ID, 'meta']);
    expect(prisma.productFeedConfig.findMany).not.toHaveBeenCalled();
    expect(prisma.productFeedLog.findMany).not.toHaveBeenCalled();
  });

  it('flag on: preview = config+store+in-stock+count+chunk+physical sums, all SQL', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase();
    const s = svc(prisma, database, enabled());
    const preview = await inTenant(() => s.previewFeed('cfg-1'));
    expect(preview.platform).toBe('meta');
    expect(preview.totalProducts).toBe(7);
    expect(preview.items).toHaveLength(1);
    expect(preview.items[0].id).toBe('SKU1-M');
    expect(preview.items[0].price).toBe(1600);
    expect(preview.items[0].availability).toBe('in stock'); // 9-2 physical
    const sqls = query.mock.calls.map((c) => c[0]).join('\n');
    expect(sqls).toContain('FROM "ProductFeedConfig"');
    expect(sqls).toContain('FROM "SystemSetting"');
    expect(sqls).toContain("p.tenant_id = $1 AND (p.\"availabilityMode\" = 'ALWAYS_IN_STOCK'");
    expect(sqls).toContain('count(*)::text AS count');
    expect(sqls).toContain('p.id = ANY($2::text[])');
    expect(sqls).toContain('p."basePrice" >= $3::numeric');
    expect(sqls).toContain('GROUP BY "productId", "variantId"');
    for (const [, params] of query.mock.calls) {
      expect((params as unknown[])[0]).toBe(TENANT_ID);
    }
    expect(prisma.product.findMany).not.toHaveBeenCalled();
    expect(prisma.product.count).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
    expect(prisma.physicalInventory.groupBy).not.toHaveBeenCalled();
  });

  it('flag on: validateToken + write pre-reads stay Prisma pinned', async () => {
    const prisma = makePrisma();
    prisma.productFeedConfig.findFirst.mockResolvedValue({
      ...rawConfig, tenantId: TENANT_ID,
    });
    const { database, withTenant } = makeDatabase();
    const s = svc(prisma, database, enabled());
    const { tenantId } = await s.validateToken('tok', 'meta');
    expect(tenantId).toBe(TENANT_ID);
    expect(prisma.productFeedConfig.findFirst).toHaveBeenCalledWith({
      where: { secureToken: 'tok', platform: 'meta', isActive: true },
    });
    await inTenant(() => s.regenerateToken('cfg-1'));
    expect(prisma.productFeedConfig.update).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('cohort mismatch / master off: Prisma', async () => {
    for (const flags of [
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'feed.reads',
        DRIZZLE_CLOSURE_FEED_READS_TENANTS: OTHER_TENANT_ID,
      }),
      makeFlags({ DRIZZLE_CLOSURES: 'feed.reads' }),
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      await inTenant(() => svc(prisma, database, flags).listConfigs());
      expect(prisma.productFeedConfig.findMany).toHaveBeenCalledTimes(1);
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('flag on but unwired: throws, no silent Prisma', async () => {
    const prisma = makePrisma();
    const s = svc(prisma, undefined, enabled());
    await expect(inTenant(() => s.listConfigs())).rejects.toThrow(/not wired into FeedModule/);
    expect(prisma.productFeedConfig.findMany).not.toHaveBeenCalled();
  });

  it('flag on: Drizzle error surfaces', async () => {
    const boom = new Error('connection refused');
    const database = { withTenant: jest.fn().mockRejectedValue(boom) };
    const s = svc(makePrisma(), database, enabled());
    await expect(inTenant(() => s.getLogs())).rejects.toBe(boom);
  });

  it('flag on, preview missing config: identical 404', async () => {
    const { database, query } = makeDatabase();
    query.mockResolvedValue([]);
    const s = svc(makePrisma(), database, enabled());
    await expect(inTenant(() => s.previewFeed('nope'))).rejects.toThrow('Feed config not found');
  });
});
