import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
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








});
