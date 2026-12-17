import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SOURCE_PLATFORM_SEEDS } from '../sales-channel.constants';
import { SourcePlatformsService } from '../source-platforms.service';

/**
 * Dual-path write tests (packet18-D, 'sales-channel.writes'):
 * ensureDefaults insert-only seed. Golden: packet18d (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'sales-channel.reads': { owner: 'd', description: 't', expiry: 't' },
  'sales-channel.writes': { owner: 'd', description: 't', expiry: 't' },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
function makeDatabase() {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return [];
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('sales-channel.writes closure', () => {
  it('default off: ensureDefaults stays Prisma createMany skipDuplicates', async () => {
    const prisma = {
      sourcePlatform: {
        createMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const { database, withTenant } = makeDatabase();
    const svc = new SourcePlatformsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(() => svc.ensureDefaults());
    expect(prisma.sourcePlatform.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: one INSERT ON CONFLICT DO NOTHING, all seeds, no tenant_id', async () => {
    const prisma = { sourcePlatform: { createMany: jest.fn() } };
    const { database, calls, options } = makeDatabase();
    const svc = new SourcePlatformsService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'sales-channel.writes',
      }),
    );
    await inTenant(() => svc.ensureDefaults());
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('INSERT INTO "SourcePlatform"');
    expect(calls[0].text).toContain('ON CONFLICT (slug) DO NOTHING');
    expect(calls[0].text).not.toContain('tenant_id');
    expect(calls[0].params).toHaveLength(SOURCE_PLATFORM_SEEDS.length * 5);
    expect(calls[0].params?.[0]).toBe(SOURCE_PLATFORM_SEEDS[0].slug);
    expect(prisma.sourcePlatform.createMany).not.toHaveBeenCalled();
  });
});
