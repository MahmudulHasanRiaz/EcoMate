import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ActivityLogsService } from '../activity-logs.service';

/** Dual-path writes (packet20e, 'activity-logs.writes'). */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: {
      'activity-logs.writes': {
        owner: 'drizzle-migration',
        description: 'test',
        expiry: 'test',
      },
    } as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'activity-logs.writes',
  });
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      opts?: unknown,
    ) => {
      options.push(opts);
      return fn({ query });
    },
  );
  return { database: { withTenant }, withTenant, calls, options };
}
function makePrisma() {
  return {
    adminActivityLog: {
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const input = {
  actorName: 'Boss',
  action: 'orders.patch',
  category: 'Orders',
  summary: 'Updated orders',
  metadata: { password: '[redacted]' },
};

describe('activity-logs.writes selection', () => {
  it('default off: flush stays Prisma createMany', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = new ActivityLogsService(
      prisma as never,
      database as never,
      makeFlags({}),
    );
    await inTenant(async () => {
      await svc.record(input);
      await svc.flush();
    });
    expect(prisma.adminActivityLog.createMany).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
    await svc.onModuleDestroy();
  });

  it('enabled: flush INSERT tenant_id=$1, metadata ::jsonb, write opts', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(() => []);
    const svc = new ActivityLogsService(
      prisma as never,
      database as never,
      enabled(),
    );
    await inTenant(async () => {
      await svc.record(input);
      await svc.flush();
    });
    expect(prisma.adminActivityLog.createMany).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('INSERT INTO "AdminActivityLog"');
    expect(calls[0].text).toContain('::jsonb');
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    await svc.onModuleDestroy();
  });

  it('enabled: prune DELETE tenant-scoped; session dedupe via SQL', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase((t) =>
      t.includes('DELETE') ? [{ count: '3' }] : [{ id: 'log-1' }],
    );
    const svc = new ActivityLogsService(
      prisma as never,
      database as never,
      enabled(),
    );
    await inTenant(async () => {
      await svc.prune();
      const res = await svc.recordSession({
        userId: 'u-1',
        name: 'Boss',
        sessionId: 'sess-1',
      });
      expect(res).toEqual({ recorded: false });
    });
    expect(prisma.adminActivityLog.deleteMany).not.toHaveBeenCalled();
    expect(prisma.adminActivityLog.findFirst).not.toHaveBeenCalled();
    expect(calls[0].text).toContain('tenant_id = $1');
    expect(calls[1].text).toContain("metadata->>'sessionId' = $5");
    await svc.onModuleDestroy();
  });
});
