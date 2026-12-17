import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { OrderSmsService } from '../order-sms.service';
import {
  mapNotificationSettingRow,
  mapOrderSmsLogRow,
} from '../order-sms-drizzle.repository';

/**
 * Packet14 worker D order-sms dual-path pure reads ('order-sms.reads',
 * feed pattern). Fakes only — SQL/parameter/shape/selection proof,
 * NOT real-DB golden equivalence (DEC-22) before enabling anywhere.
 * Write-adjacent/enqueue/processor reads stay Prisma pinned.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';

const REGISTERED = {
  'order-sms.reads': {
    owner: 'drizzle-migration',
    description: 'Order-SMS pure read closures served by Drizzle.',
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
  makeFlags({ DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'order-sms.reads' });

const settingRows = [
  {
    tenantId: TENANT_ID, id: 's1', channel: 'sms', type: 'order_confirmed',
    enabled: true, config: { template: 'Hi {customer_name}' },
    createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
  },
  {
    tenantId: TENANT_ID, id: 's2', channel: 'sms', type: 'order_status',
    enabled: true, config: { statuses: ['Shipped'] },
    createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z',
  },
];
const logRow = {
  tenantId: TENANT_ID, id: 'log-1', orderId: 'o1', displayId: '#1',
  eventType: 'order_confirmed', fromStatus: null, toStatus: 'Confirmed',
  transitionId: 't1', recipient: '+8801712345678', message: 'hi',
  status: 'sent', segments: 1, costUnits: 1, attempts: 1,
  providerMessageId: 'p1', providerResponse: { ok: true },
  remainingBalanceAfter: 42, error: null, dedupeKey: 'transition:t1',
  createdAt: '2026-12-02T10:00:00.000Z', updatedAt: '2026-12-02T10:00:00.000Z',
  sentAt: '2026-12-02T10:01:00.000Z', failedAt: null,
};

function makePrisma() {
  return {
    notificationSetting: {
      findMany: jest.fn().mockResolvedValue(
        settingRows.map((r) => ({
          ...r, createdAt: new Date(r.createdAt), updatedAt: new Date(r.updatedAt),
        })),
      ),
      findFirst: jest.fn(), upsert: jest.fn(),
    },
    orderStatus: { findMany: jest.fn().mockResolvedValue([{ name: 'VIP Review' }]) },
    orderSmsLog: {
      findMany: jest.fn().mockResolvedValue([{
        ...logRow, createdAt: new Date(logRow.createdAt),
        updatedAt: new Date(logRow.updatedAt), sentAt: new Date(logRow.sentAt),
      }]),
      count: jest.fn().mockResolvedValue(1),
    },
  };
}

function makeDatabase() {
  const query = jest.fn(async (sql: string) => {
    if (sql.includes('FROM "NotificationSetting"')) return settingRows;
    if (sql.includes('FROM "OrderStatus"')) return [{ name: 'VIP Review' }];
    if (sql.includes('count(*)')) return [{ count: '1' }];
    if (sql.includes('FROM "OrderSmsLog"')) return [logRow];
    throw new Error(`unexpected SQL: ${sql}`);
  });
  const withTenant = jest.fn(
    async (_id: string, fn: (tx: { query: typeof query }) => Promise<unknown>, _o?: unknown) =>
      fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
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
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('packet14 order-sms drizzle reads', () => {
  it('mappers: exact shape/key order/Date/Json passthrough', () => {
    const s = mapNotificationSettingRow(settingRows[0]);
    expect(Object.keys(s)).toEqual([
      'tenantId', 'id', 'channel', 'type', 'enabled', 'config', 'createdAt', 'updatedAt',
    ]);
    expect(s.createdAt).toBeInstanceOf(Date);
    const l = mapOrderSmsLogRow(logRow);
    expect(l.providerResponse).toEqual({ ok: true });
    expect(l.sentAt).toBeInstanceOf(Date);
    expect(l.failedAt).toBeNull();
  });

  it('flag off: Prisma exact args, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const svc = makeService(prisma, database, makeFlags({}));
    const settings = await inTenant(() => svc.getSettings());
    expect(prisma.notificationSetting.findMany).toHaveBeenCalledWith({
      where: { channel: 'sms' },
    });
    expect(withTenant).not.toHaveBeenCalled();
    expect(settings[0].enabled).toBe(true);
    const logs = await inTenant(() => svc.listLogs(1, 20, 'sent'));
    expect(logs.meta.total).toBe(1);
    expect(prisma.orderSmsLog.count).toHaveBeenCalledWith({ where: { status: 'sent' } });
  });

  it('flag on: getSettings/getStatusSettings/listLogs via tenant SQL, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase();
    const svc = makeService(prisma, database, enabled());

    const settings = await inTenant(() => svc.getSettings());
    expect(settings).toEqual([
      expect.objectContaining({ eventType: 'order_confirmed', enabled: true, template: 'Hi {customer_name}' }),
      expect.objectContaining({ eventType: 'order_status', enabled: true, statuses: ['Shipped'] }),
    ]);
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only', operationClass: 'read',
    });
    expect(query.mock.calls[0][0]).toContain(
      'FROM "NotificationSetting" WHERE tenant_id = $1 AND channel = $2',
    );
    expect(query.mock.calls[0][1]).toEqual([TENANT_ID, 'sms']);

    const statuses = await inTenant(() => svc.getStatusSettings());
    expect(statuses.some((s) => s.status === 'VIP Review')).toBe(true);

    const logs = await inTenant(() => svc.listLogs(2, 10, 'sent', 'o1', undefined, '1712%_'));
    expect(logs.meta).toEqual({ total: 1, page: 2, perPage: 10, totalPages: 1 });
    expect(logs.data[0].recipient).toBe('+8801712345678');
    const logCalls = query.mock.calls.filter((c) => String(c[0]).includes('"OrderSmsLog"'));
    expect(logCalls).toHaveLength(2);
    // Case-sensitive LIKE (Prisma contains, no insensitive), escaped.
    expect(logCalls[0][0]).toContain("recipient LIKE $4 ESCAPE '\\'");
    expect(logCalls[0][0]).not.toContain('ILIKE');
    expect(logCalls[0][1]).toEqual([TENANT_ID, 'sent', 'o1', '%1712\\%\\_%']);
    expect(logCalls[1][1]).toEqual([TENANT_ID, 'sent', 'o1', '%1712\\%\\_%', 10, 10]);

    expect(prisma.notificationSetting.findMany).not.toHaveBeenCalled();
    expect(prisma.orderStatus.findMany).not.toHaveBeenCalled();
    expect(prisma.orderSmsLog.findMany).not.toHaveBeenCalled();
    expect(prisma.orderSmsLog.count).not.toHaveBeenCalled();
  });

  it('cohort mismatch + master off: Prisma path', async () => {
    for (const flags of [
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'order-sms.reads',
        DRIZZLE_CLOSURE_ORDER_SMS_READS_TENANTS: OTHER_TENANT_ID,
      }),
      makeFlags({ DRIZZLE_CLOSURES: 'order-sms.reads' }),
    ]) {
      const prisma = makePrisma();
      const { database, withTenant } = makeDatabase();
      const svc = makeService(prisma, database, flags);
      await inTenant(() => svc.getSettings());
      expect(prisma.notificationSetting.findMany).toHaveBeenCalledTimes(1);
      expect(withTenant).not.toHaveBeenCalled();
    }
  });

  it('flag on but DatabaseService unwired: throws, no silent Prisma', async () => {
    const prisma = makePrisma();
    const svc = makeService(prisma, undefined, enabled());
    await expect(inTenant(() => svc.getSettings())).rejects.toThrow(
      'not wired into OrderSmsModule',
    );
    expect(prisma.notificationSetting.findMany).not.toHaveBeenCalled();
  });

  it('flag on + statusNames failure: [] custom parity, settings still served', async () => {
    const prisma = makePrisma();
    const { database, query } = makeDatabase();
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM "OrderStatus"')) throw new Error('no table');
      return settingRows;
    });
    const svc = makeService(prisma, database, enabled());
    const statuses = await inTenant(() => svc.getStatusSettings());
    expect(statuses.some((s) => s.status === 'VIP Review')).toBe(false);
    expect(statuses.length).toBeGreaterThan(0);
  });
});
