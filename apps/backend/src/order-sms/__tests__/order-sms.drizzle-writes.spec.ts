import { installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { OrderSmsService } from '../order-sms.service';

/**
 * Dual-path write tests (packet20d, 'order-sms.writes'). Real
 * ClosureFlagsService + injected registry; fakes for Prisma/
 * DatabaseService only — selection, SQL/params, merge rules,
 * error surfacing. Real-DB equivalence is the packet20d golden
 * spec (DEC-22). Scope: NotificationSetting template-settings
 * upserts ONLY; enqueue/processor OrderSmsLog writes are PINNED
 * Prisma (exactly-once send) and untouched here.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const REGISTRY = {
  'order-sms.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'order-sms.writes': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'order-sms.writes',
  });
const inTenant = <T>(fn: () => Promise<T>, t = TENANT_ID) =>
  runWithTenant({ tenantId: t, slug: 'test' }, fn);

type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const options: unknown[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never, opts?: unknown) => {
    options.push(opts);
    return (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query });
  });
  return { database: { withTenant }, withTenant, calls, options };
}
const settingRow = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_ID,
  id: 'ns-1',
  channel: 'sms',
  type: 'order_status',
  enabled: true,
  config: { template: 'Hi', statuses: ['Shipped'] },
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T11:30:00.000Z'),
  ...over,
});
function makePrisma() {
  return {
    notificationSetting: {
      findFirst: jest.fn().mockResolvedValue({
        enabled: true,
        config: { template: 'Old', perStatus: { Shipped: {} } },
      }),
      findMany: jest.fn().mockResolvedValue([]),
      upsert: jest
        .fn()
        .mockImplementation(({ create, update }) =>
          Promise.resolve({ ...create, ...update }),
        ),
    },
    orderStatus: { findMany: jest.fn().mockResolvedValue([]) },
    orderSmsLog: { create: jest.fn(), update: jest.fn() },
  };
}
function makeService(prisma: unknown, database?: unknown, flags?: ClosureFlagsService) {
  return new OrderSmsService(
    prisma as never,
    { canUse: jest.fn().mockReturnValue(true) } as never,
    { add: jest.fn() } as never,
    database as never,
    flags,
  );
}

describe('order-sms.writes closure (packet20d)', () => {
  it('flag variants all write via SQL; cohort tenant bound', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase((text) =>
      text.startsWith('SELECT config')
        ? [{ config: { template: 'Old' } }]
        : [settingRow()],
    );
    for (const flags of [
      makeFlags({}),
      makeFlags({ DRIZZLE_CLOSURES: 'order-sms.writes' }),
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'order-sms.writes',
        DRIZZLE_CLOSURE_ORDER_SMS_WRITES_TENANTS: OTHER_TENANT_ID,
      }),
    ]) {
      const svc = makeService(prisma, database, flags);
      await inTenant(() =>
        svc.updateSetting('order_status', {
          enabled: true,
          template: 'Hi {order_id}',
          statuses: ['Shipped'],
        }),
      );
    }
    expect(prisma.notificationSetting.upsert).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledTimes(3);
    const cohort = makeService(
      prisma,
      database,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'order-sms.writes',
        DRIZZLE_CLOSURE_ORDER_SMS_WRITES_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(
      () => cohort.updateSetting('order_status', { enabled: false }),
      OTHER_TENANT_ID,
    );
    expect(withTenant).toHaveBeenCalledTimes(4);
    expect(withTenant.mock.calls[3][0]).toBe(OTHER_TENANT_ID);
  });

  it('enabled updateSetting: prev-read + INSERT AS ns ON CONFLICT in one write tx, perStatus dropped, tenant_id=$1', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase((text) =>
      text.startsWith('SELECT config')
        ? [{ config: { template: 'Old', perStatus: { Shipped: {} }, keep: 1 } }]
        : [settingRow()],
    );
    const svc = makeService(prisma, database, enabled());
    const view = await inTenant(() =>
      svc.updateSetting('order_status', {
        enabled: true,
        template: 'Hi {order_id}',
        statuses: ['Shipped', 'Shipped'],
      }),
    );
    expect(view).toMatchObject({ eventType: 'order_status', enabled: true });
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(calls[0].params).toEqual([TENANT_ID, 'sms', 'order_status']);
    expect(calls[1].text).toContain('INSERT INTO "NotificationSetting" AS ns');
    expect(calls[1].text).toContain(
      'ON CONFLICT (tenant_id, channel, type) DO UPDATE',
    );
    expect(calls[1].params?.[0]).toBe(TENANT_ID);
    expect(calls[1].params?.slice(2, 5)).toEqual(['sms', 'order_status', true]);
    expect(JSON.parse(calls[1].params?.[5] as string)).toEqual({
      template: 'Hi {order_id}',
      keep: 1,
      statuses: ['Shipped'],
    });
    expect(prisma.notificationSetting.findFirst).not.toHaveBeenCalled();
    expect(prisma.notificationSetting.upsert).not.toHaveBeenCalled();
  });

  it('enabled updateStatusSettings: one write tx, both upserts, prev config preserved; trailing SQL read', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase((text) =>
      text.startsWith('SELECT config')
        ? [{ config: { keep: 'yes' } }]
        : [{ id: 'ns-1' }],
    );
    const svc = makeService(prisma, database, enabled());
    await inTenant(() =>
      svc.updateStatusSettings([
        { status: 'Confirmed', enabled: true, template: 'Confirmed {order_id}' },
        { status: 'Shipped', enabled: true, template: 'Shipped {order_id}' },
        { status: 'Cancelled', enabled: false },
      ]),
    );
    expect(options[0]).toEqual({ accessMode: 'read-write', operationClass: 'write' });
    expect(options.slice(1).every((o: any) => o.accessMode === 'read-only')).toBe(true);
    const inserts = calls.filter((c) => c.text.startsWith('INSERT'));
    expect(inserts).toHaveLength(2);
    expect(inserts[0].params?.slice(2, 5)).toEqual(['sms', 'order_status', true]);
    const statusConfig = JSON.parse(inserts[0].params?.[5] as string);
    expect(statusConfig.keep).toBe('yes');
    expect(statusConfig.statuses).toEqual(['Shipped']);
    expect(statusConfig.perStatus.Shipped).toEqual({
      enabled: true,
      template: 'Shipped {order_id}',
    });
    expect(inserts[1].params?.slice(2, 5)).toEqual([
      'sms',
      'order_confirmed',
      true,
    ]);
    expect(JSON.parse(inserts[1].params?.[5] as string)).toEqual({
      template: 'Confirmed {order_id}',
    });
    // No Prisma write; trailing getStatusSettingsInternal(true) read only.
    expect(prisma.notificationSetting.upsert).not.toHaveBeenCalled();
    expect(prisma.notificationSetting.findFirst).not.toHaveBeenCalled();
    expect(prisma.notificationSetting.findMany).not.toHaveBeenCalled();
  });

  it('enabled without Confirmed: single upsert only', async () => {
    const { database, calls } = makeDatabase((text) =>
      text.startsWith('SELECT config') ? [] : [{ id: 'ns-1' }],
    );
    const svc = makeService(makePrisma(), database, enabled());
    await inTenant(() =>
      svc.updateStatusSettings([{ status: 'Shipped', enabled: false }]),
    );
    const inserts = calls.filter((c) => c.text.startsWith('INSERT'));
    expect(inserts).toHaveLength(1);
    expect(inserts[0].params?.[4]).toBe(false);
  });

  it('validation errors fire before any DB touch on both paths', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(() => []);
    const svc = makeService(prisma, database, enabled());
    await expect(
      inTenant(() =>
        svc.updateSetting('order_status', { enabled: true, statuses: [] }),
      ),
    ).rejects.toThrow('at least one order status');
    await expect(inTenant(() => svc.updateStatusSettings([]))).rejects.toThrow(
      'at least one status',
    );
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.notificationSetting.upsert).not.toHaveBeenCalled();
  });

  it('flag on but DatabaseService unwired: throws, no silent Prisma', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma, undefined, enabled());
    await expect(
      inTenant(() => svc.updateSetting('order_confirmed', { enabled: true })),
    ).rejects.toThrow('not wired into OrderSmsModule');
    expect(prisma.notificationSetting.upsert).not.toHaveBeenCalled();
  });

  it('DB error surfaces raw (no fallback, no P-code synthesis)', async () => {
    const boom = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    const { database } = makeDatabase(() => {
      throw boom;
    });
    const prisma = makePrisma();
    const svc = makeService(prisma, database, enabled());
    await expect(
      inTenant(() => svc.updateSetting('order_confirmed', { enabled: true })),
    ).rejects.toBe(boom);
    expect(prisma.notificationSetting.upsert).not.toHaveBeenCalled();
  });
});
