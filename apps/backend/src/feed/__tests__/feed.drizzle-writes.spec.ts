import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { FeedService } from '../feed.service';

/** Packet20c 'feed.writes' (updateConfig/log/lastFetchedAt; token pinned). */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'feed.reads': { owner: 't', description: 't', expiry: 't' },
  'feed.writes': { owner: 't', description: 't', expiry: 't' },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'feed.writes' });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const rawConfig = {
  id: 'cfg-1', tenantId: TENANT_ID, platform: 'meta', secureToken: 'tok',
  isActive: true, excludeOutOfStock: false, minPriceFilter: '50.00',
  googleProductCategory: null, lastFetchedAt: null,
  createdAt: new Date(), updatedAt: new Date(),
};
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { database: { withTenant }, withTenant, calls };
}
const happy: Handler = (text) =>
  text.startsWith('SELECT platform') ? [{ platform: 'meta' }] : [rawConfig];
function makeService(prisma: unknown, database: unknown, flags: ClosureFlagsService, canUse = true) {
  return new FeedService(
    prisma as never,
    { canUse: () => canUse } as never,
    database as never,
    flags,
  );
}

describe('FeedService writes closure', () => {
  it('default off: updateConfig stays Prisma', async () => {
    const prisma = {
      productFeedConfig: {
        findFirst: jest.fn(),
        update: jest.fn().mockResolvedValue(rawConfig),
      },
    };
    const { database, withTenant } = makeDatabase(happy);
    const svc = makeService(prisma, database, makeFlags({}));
    await inTenant(() => svc.updateConfig('cfg-1', { isActive: false }));
    expect(prisma.productFeedConfig.update).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled updateConfig: tenant-scoped UPDATE, decimal text bind, shape', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeService({}, database, enabled());
    const out = (await inTenant(() =>
      svc.updateConfig('cfg-1', { minPriceFilter: 50, googleProductCategory: null }),
    )) as never as { minPriceFilter: { toString(): string }; platform: string };
    expect(out.platform).toBe('meta');
    expect(out.minPriceFilter.toString()).toBe('50');
    const upd = calls.find((c) => c.text.startsWith('UPDATE'))!;
    expect(upd.text).toContain('tenant_id = $1 AND id = $2');
    expect(upd.text).toContain('::numeric');
    expect(upd.params).toEqual([TENANT_ID, 'cfg-1', '50', null]);
    expect(upd.text).not.toContain('secureToken" =');
  });

  it('enabled activate: feature assert inside tx, forbidden surfaces, no UPDATE', async () => {
    const { database, calls } = makeDatabase(happy);
    const svc = makeService({}, database, enabled(), false);
    await expect(
      inTenant(() => svc.updateConfig('cfg-1', { isActive: true })),
    ).rejects.toThrow('not included in the current plan');
    expect(calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
  });

  it('enabled missing row: coded P2025', async () => {
    const { database } = makeDatabase(() => []);
    const svc = makeService({}, database, enabled());
    await expect(
      inTenant(() => svc.updateConfig('ghost', { isActive: false })),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('enabled but unwired: throws, no Prisma fallback', async () => {
    const svc = new FeedService({} as never, { canUse: () => true } as never, undefined, enabled());
    await expect(
      inTenant(() => svc.updateConfig('cfg-1', { isActive: false })),
    ).rejects.toThrow('not wired into FeedModule');
  });
});
