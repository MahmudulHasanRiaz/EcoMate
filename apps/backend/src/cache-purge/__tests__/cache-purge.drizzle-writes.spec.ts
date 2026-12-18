import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CachePurgeService } from '../cache-purge.service';

/**
 * Packet21-D dual-path tests for the cache_version bump closure
 * ('cache-purge.writes'). Selection goes through the real
 * closure-flag system; fakes only for Prisma/Cache/Database.
 * These prove flag selection + SQL/parameter shape — NOT golden
 * equivalence (DEC-22), which is the embedded-PG golden run
 * recorded in the packet report.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTRY = {
  'cache-purge.writes': {
    owner: 'drizzle-migration',
    description: 'test registry entry',
    expiry: 'test',
  },
};

function makeFlags(env: Record<string, string>): ClosureFlagsService {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY,
    auditLog: () => {},
    warnLog: () => {},
  });
}

function enabledFlags(): ClosureFlagsService {
  return makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'cache-purge.writes',
  });
}

function makePrisma() {
  return {
    systemSetting: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.key === 'cache_version' ? { value: '1000' } : null,
      ),
      upsert: jest.fn().mockResolvedValue({ value: '1001' }),
    },
  };
}

function makeCache() {
  return {
    clearAll: jest
      .fn()
      .mockResolvedValue({ memoryCleared: 0, redisAvailable: false }),
  };
}

/** Fake DatabaseService: SELECT returns stored, INSERT echoes next. */
function makeDatabase(stored: string | null = '1000') {
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    if (text.startsWith('SELECT')) {
      return stored === null ? [] : [{ value: stored }];
    }
    return [{ value: params?.[2] }];
  });
  const withTenant = jest.fn(
    async (
      _tenantId: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _options?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

function inTenant<T>(fn: () => Promise<T>): Promise<T> {
  return runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
}

describe('CachePurgeService cache_version bump selection (packet21-D)', () => {
  const OLD_ENV = { ...process.env };
  beforeEach(() => {
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ZONE_ID;
    delete process.env.REVALIDATION_SECRET;
    delete process.env.DEFAULT_TENANT_ID;
  });
  afterAll(() => {
    process.env = OLD_ENV;
  });

  it('default off: bump stays on Prisma, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new CachePurgeService(
      prisma as never,
      makeCache() as never,
      database as never,
      makeFlags({}),
    );
    const result = await inTenant(() => service.purgeAll());
    expect(result.layers.versionBump.status).toBe('purged');
    expect(prisma.systemSetting.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: pure-SQL bump in read-write withTenant, Prisma upsert untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase('1000');
    const service = new CachePurgeService(
      prisma as never,
      makeCache() as never,
      database as never,
      enabledFlags(),
    );
    const result = await inTenant(() => service.purgeAll());
    expect(result.layers.versionBump.status).toBe('purged');
    expect(Number(result.version)).toBeGreaterThan(1000);
    expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(TENANT_ID);
    expect(withTenant.mock.calls[0][2]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
    const [selectSql, selectParams] = query.mock.calls[0];
    expect(selectSql).toContain('FROM "SystemSetting" AS ss');
    expect(selectSql).toContain('ss.tenant_id = $1');
    expect(selectSql).toContain('FOR UPDATE');
    expect(selectParams).toEqual([TENANT_ID, 'cache_version']);
    const [insertSql, insertParams] = query.mock.calls[1];
    expect(insertSql).toContain('INSERT INTO "SystemSetting" AS ss');
    expect(insertSql).toContain('ON CONFLICT (tenant_id, key) DO UPDATE');
    expect(insertSql).toContain('WHERE ss.tenant_id = $1');
    expect(insertParams?.[0]).toBe(TENANT_ID);
    expect(insertParams?.[1]).toBe('cache_version');
    expect(insertParams?.[2]).toBe(result.version);
  });

  it('enabled but no tenant context: fails to Prisma', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const service = new CachePurgeService(
      prisma as never,
      makeCache() as never,
      database as never,
      enabledFlags(),
    );
    const result = await service.purgeAll();
    expect(result.layers.versionBump.status).toBe('purged');
    expect(prisma.systemSetting.upsert).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but DatabaseService unwired: failed layer, no silent Prisma', async () => {
    const prisma = makePrisma();
    const service = new CachePurgeService(
      prisma as never,
      makeCache() as never,
      undefined,
      enabledFlags(),
    );
    const result = await inTenant(() => service.purgeAll());
    expect(result.layers.versionBump.status).toBe('failed');
    expect(result.layers.versionBump.detail).toContain('cache-purge.writes');
    expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();
  });
});
