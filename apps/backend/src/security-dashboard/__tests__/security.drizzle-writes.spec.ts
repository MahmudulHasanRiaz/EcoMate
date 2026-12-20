import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { SecurityEventProcessor } from '../processors/security-event.processor';
import { DashboardQueryService } from '../services/dashboard-query.service';

/** Dual-path writes (packet20e, 'security.writes'). Aggregator /
 * retention cleanup stay pinned on Prisma (not exercised here). */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: {
      'security.writes': {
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
    DRIZZLE_CLOSURES: 'security.writes',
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
  const prisma: any = {
    securityEvent: {
      create: jest.fn().mockResolvedValue({}),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    securityEventHourly: { upsert: jest.fn().mockResolvedValue({}) },
    securityEventDaily: { upsert: jest.fn().mockResolvedValue({}) },
    securityBlockDaily: { upsert: jest.fn().mockResolvedValue({}) },
    securityRetentionPolicy: {
      upsert: jest.fn().mockResolvedValue({
        id: 'pol-1',
        category: 'AUTH',
        severity: 'HIGH',
        retentionDays: 90,
        criticalRetentionDays: null,
      }),
    },
  };
  prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));
  return prisma;
}
const job = {
  data: {
    id: 'evt-1',
    dedupKey: 'evt-1',
    tenantId: TENANT_ID,
    eventType: 'auto_block_created',
    severity: 'HIGH',
    category: 'BLOCK',
    source: 'security_service',
    timestamp: '2026-12-17T10:00:00.000Z',
    actorType: 'IP',
    ipAddress: '1.2.3.4',
    metadataVersion: 1,
    metadata: {},
    retentionOverride: true,
  },
} as never;

describe('security.writes selection', () => {
  it('default off: processor stays Prisma tx', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const proc = new SecurityEventProcessor(
      prisma,
      undefined,
      database as never,
      makeFlags({}),
    );
    await proc.process(job);
    expect(prisma.securityEvent.create).toHaveBeenCalledTimes(1);
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled: event + hourly + daily + block in one write tx, tenant $1', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(() => []);
    const proc = new SecurityEventProcessor(
      prisma,
      undefined,
      database as never,
      enabled(),
    );
    await proc.process(job);
    expect(prisma.securityEvent.create).not.toHaveBeenCalled();
    expect(calls.map((c) => c.text.slice(0, 40))).toEqual([
      expect.stringContaining('SELECT id FROM "SecurityEvent"'),
      expect.stringContaining('INSERT INTO "SecurityEvent"'),
      expect.stringContaining('INSERT INTO "SecurityEventHourly"'),
      expect.stringContaining('INSERT INTO "SecurityEventDaily"'),
      expect.stringContaining('INSERT INTO "SecurityBlockDaily"'),
    ]);
    expect(calls.every((c) => c.params?.[0] === TENANT_ID)).toBe(true);
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
  });

  it('enabled: deduped event is a no-op (no aggregate touch)', async () => {
    const { database, calls } = makeDatabase((t) =>
      t.startsWith('SELECT') ? [{ id: 'evt-1' }] : [],
    );
    const proc = new SecurityEventProcessor(
      makePrisma(),
      undefined,
      database as never,
      enabled(),
    );
    await proc.process(job);
    expect(calls).toHaveLength(1);
  });

  it('enabled: 23505 maps to P2002 no-op, not a retry throw', async () => {
    const { database } = makeDatabase((t) => {
      if (t.startsWith('SELECT')) return [];
      const err = new Error('dup') as Error & { code: string };
      err.code = '23505';
      throw err;
    });
    const proc = new SecurityEventProcessor(
      makePrisma(),
      undefined,
      database as never,
      enabled(),
    );
    await expect(proc.process(job)).resolves.not.toThrow();
  });

  it('enabled: retention policy upsert returns Prisma-shaped item', async () => {
    const prisma = makePrisma();
    const { database, calls } = makeDatabase(() => [
      {
        id: 'pol-1',
        category: 'AUTH',
        severity: 'HIGH',
        retentionDays: 90,
        criticalRetentionDays: null,
      },
    ]);
    const svc = new DashboardQueryService(
      prisma,
      database as never,
      enabled(),
    );
    const item = await runWithTenant({ tenantId: TENANT_ID, slug: 't' }, () =>
      svc.updateRetentionPolicy('AUTH' as never, 'HIGH' as never, {
        retentionDays: 90,
      }),
    );
    expect(item).toEqual({
      id: 'pol-1',
      category: 'AUTH',
      severity: 'HIGH',
      retentionDays: 90,
      criticalRetentionDays: null,
    });
    expect(prisma.securityRetentionPolicy.upsert).not.toHaveBeenCalled();
    expect(calls[0].text).toContain(
      'ON CONFLICT (tenant_id, category, severity)',
    );
    expect(calls[0].params?.[0]).toBe(TENANT_ID);
  });
});
