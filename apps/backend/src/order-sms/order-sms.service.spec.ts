import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { OrderSmsService } from './order-sms.service';
import { runWithTenant } from '../tenancy/tenant-context';

const TENANT = '11111111-1111-4111-8111-111111111111';

function build(
  opts: {
    canUse?: boolean;
    setting?: unknown;
    settings?: unknown[];
    order?: unknown;
    createImpl?: jest.Mock;
  } = {},
) {
  const prisma = {
    notificationSetting: {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          opts.setting === undefined
            ? { enabled: true, config: {} }
            : opts.setting,
        ),
      findMany: jest.fn().mockImplementation(() =>
        Promise.resolve(
          opts.settings ??
            (opts.setting === null
              ? []
              : [
                  {
                    type: 'order_confirmed',
                    ...((opts.setting as object) ?? {
                      enabled: true,
                      config: {},
                    }),
                  },
                  {
                    type: 'order_status',
                    ...((opts.setting as object) ?? {
                      enabled: true,
                      config: {},
                    }),
                  },
                ]),
        ),
      ),
      upsert: jest
        .fn()
        .mockImplementation(({ create, update }) =>
          Promise.resolve({ ...create, ...update }),
        ),
    },
    orderStatus: {
      findMany: jest.fn().mockResolvedValue([{ name: 'VIP Review' }]),
    },
    order: {
      findFirst: jest.fn().mockResolvedValue(
        opts.order === undefined
          ? {
              id: 'order-1',
              displayId: '#1001',
              total: 1250,
              guestName: null,
              guestPhone: null,
              customerPhone: '01712345678',
              customerFirstName: 'Ayesha',
              customerLastName: 'Rahman',
              courierTrackingCode: null,
              trashedAt: null,
            }
          : opts.order,
      ),
    },
    systemSetting: {
      findFirst: jest.fn().mockResolvedValue({ value: 'Test Shop' }),
    },
    orderStatusTransition: {
      findFirst: jest.fn().mockResolvedValue({ id: 'transition-9' }),
    },
    orderSmsLog: {
      create:
        opts.createImpl ??
        jest
          .fn()
          .mockImplementation(({ data }) =>
            Promise.resolve({ id: 'log-1', ...data }),
          ),
      update: jest.fn().mockResolvedValue({}),
      findMany: jest.fn(),
      count: jest.fn(),
    },
  };
  const flags = { canUse: jest.fn().mockReturnValue(opts.canUse ?? true) };
  const queue = { add: jest.fn().mockResolvedValue({}) };
  const svc = new OrderSmsService(attachSqlFake(prisma as never), flags as never, queue as never, attachSqlFake(prisma as never) as never);
  return { svc, prisma, flags, queue };
}

const inTenant = (fn: () => Promise<void>) =>
  runWithTenant({ tenantId: TENANT, slug: 'test' }, fn);

describe('OrderSmsService.enqueueForTransition', () => {
  it('queues a confirm SMS with rendered template, segments and dedupe key', async () => {
    const { svc, prisma, queue } = build();
    await inTenant(() =>
      svc.enqueueForTransition({
        orderId: 'order-1',
        fromStatus: 'Pending',
        toStatus: 'Confirmed',
        transitionId: 'transition-1',
      }),
    );
    const data = prisma.orderSmsLog.create.mock.calls[0][0].data;
    expect(data.status).toBe('queued');
    expect(data.eventType).toBe('order_confirmed');
    expect(data.recipient).toBe('+8801712345678');
    expect(data.message).toContain('#1001');
    expect(data.message).toContain('Test Shop');
    expect(data.dedupeKey).toBe('transition:transition-1:order_confirmed');
    expect(data.costUnits).toBe(data.segments);
    expect(data.id).toBeTruthy();
    expect(queue.add).toHaveBeenCalledWith(
      'send',
      expect.objectContaining({ logId: data.id, tenantId: TENANT }),
      expect.objectContaining({ jobId: data.id }),
    );
  });

  it('is opt-in: no setting row means no log and no job', async () => {
    const { svc, prisma, queue } = build({ setting: null });
    await inTenant(() =>
      svc.enqueueForTransition({
        orderId: 'order-1',
        fromStatus: 'Pending',
        toStatus: 'Confirmed',
        transitionId: 't1',
      }),
    );
    expect(prisma.orderSmsLog.create).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('respects the feature gate', async () => {
    const { svc, prisma } = build({ canUse: false });
    await inTenant(() =>
      svc.enqueueForTransition({
        orderId: 'order-1',
        fromStatus: 'Pending',
        toStatus: 'Confirmed',
        transitionId: 't1',
      }),
    );
    expect(prisma.notificationSetting.findFirst).not.toHaveBeenCalled();
  });

  it('order_status fires only for configured statuses', async () => {
    const { svc, prisma } = build();
    await inTenant(() =>
      svc.enqueueForTransition({
        orderId: 'order-1',
        fromStatus: 'Confirmed',
        toStatus: 'Packed',
        transitionId: 't2',
      }),
    );
    expect(prisma.orderSmsLog.create).not.toHaveBeenCalled();
  });

  it('dedupes on unique violation without throwing or queueing', async () => {
    const dup = Object.assign(new Error('unique'), { code: 'P2002' });
    const { svc, queue } = build({
      createImpl: jest.fn().mockRejectedValue(dup),
    });
    await expect(
      inTenant(() =>
        svc.enqueueForTransition({
          orderId: 'order-1',
          fromStatus: 'Pending',
          toStatus: 'Confirmed',
          transitionId: 't1',
        }),
      ),
    ).resolves.toBeUndefined();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('logs an honest failed row for an invalid recipient', async () => {
    const { svc, prisma, queue } = build({
      orderStatus: {
        findMany: jest.fn().mockResolvedValue([{ name: 'VIP Review' }]),
      },
      order: {
        id: 'order-1',
        displayId: '#1001',
        total: 10,
        guestName: 'X',
        guestPhone: '123',
        customerPhone: null,
        customerFirstName: null,
        customerLastName: null,
        courierTrackingCode: null,
        trashedAt: null,
      },
    });
    await inTenant(() =>
      svc.enqueueForTransition({
        orderId: 'order-1',
        fromStatus: 'Pending',
        toStatus: 'Confirmed',
        transitionId: 't1',
      }),
    );
    const data = prisma.orderSmsLog.create.mock.calls[0][0].data;
    expect(data.status).toBe('failed');
    expect(data.error).toMatch(/invalid_recipient/);
    expect(data.costUnits).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('rejects Confirmed inside order_status statuses and bad templates', async () => {
    const { svc } = build();
    await expect(
      svc.updateSetting('order_status', {
        enabled: true,
        statuses: ['Confirmed'],
      }),
    ).rejects.toThrow(/order_confirmed/);
    await expect(
      svc.updateSetting('order_confirmed', {
        enabled: true,
        template: 'Hi {{nope}}',
      }),
    ).rejects.toThrow(/unknown/);
  });
});

describe('OrderSmsService per-status settings', () => {
  it('lists every canonical status with a ready template + custom statuses', async () => {
    const { svc } = build({ settings: [] });
    const rows = await svc.getStatusSettings();
    expect(rows.map((r) => r.status)).toContain('Payment Verifying');
    expect(rows.map((r) => r.status)).toContain('Damaged');
    expect(rows.map((r) => r.status)).toContain('VIP Review');
    expect(rows).toHaveLength(17);
    for (const row of rows) {
      expect(row.template.length).toBeGreaterThan(10);
      expect(row.isDefaultTemplate).toBe(true);
    }
    // Recommended pre-selected, internal statuses off, before first save.
    expect(rows.find((r) => r.status === 'Shipping')?.enabled).toBe(true);
    expect(rows.find((r) => r.status === 'Recall')?.enabled).toBe(false);
  });

  it('per-status map wins: custom Packed template fires, Shipping off stays silent', async () => {
    const settings = [
      {
        type: 'order_status',
        enabled: true,
        config: {
          perStatus: {
            Packed: { enabled: true, template: 'Packed! {{order_id}}' },
            Shipping: { enabled: false, template: 'Shipped {{order_id}}' },
          },
        },
      },
    ];
    const a = build({ settings });
    await inTenant(() =>
      a.svc.enqueueForTransition({
        orderId: 'order-1',
        fromStatus: 'Confirmed',
        toStatus: 'Packed',
        transitionId: 'tp',
      }),
    );
    expect(a.prisma.orderSmsLog.create.mock.calls[0][0].data.message).toBe(
      'Packed! #1001',
    );
    const b = build({ settings });
    await inTenant(() =>
      b.svc.enqueueForTransition({
        orderId: 'order-1',
        fromStatus: 'Packed',
        toStatus: 'Shipping',
        transitionId: 'ts',
      }),
    );
    expect(b.prisma.orderSmsLog.create).not.toHaveBeenCalled();
  });

  it('saving per-status settings mirrors legacy rows and validates templates', async () => {
    const { svc, prisma } = build({ settings: [] });
    await svc.updateStatusSettings([
      { status: 'Confirmed', enabled: true, template: 'C {{order_id}}' },
      { status: 'Shipping', enabled: true },
      { status: 'Delivered', enabled: false },
    ]);
    const upserts = prisma.notificationSetting.upsert.mock.calls.map(
      (c: any[]) => c[0],
    );
    const statusUpsert = upserts.find(
      (u: any) => u.create.type === 'order_status',
    );
    expect(statusUpsert.create.config.perStatus.Shipping.enabled).toBe(true);
    expect(statusUpsert.create.config.statuses).toEqual(['Shipping']);
    const confirmedUpsert = upserts.find(
      (u: any) => u.create.type === 'order_confirmed',
    );
    expect(confirmedUpsert.create).toMatchObject({
      enabled: true,
      config: { template: 'C {{order_id}}' },
    });
    await expect(
      svc.updateStatusSettings([
        { status: 'Shipping', enabled: true, template: 'Hi {{nope}}' },
      ]),
    ).rejects.toThrow(/Shipping: unknown/);
  });
});

describe('OrderSmsService balance + logs', () => {
  const origFetch = global.fetch;
  const origEnv = { ...process.env };
  afterEach(() => {
    global.fetch = origFetch;
    process.env = { ...origEnv };
  });

  it('proxies the platform sms-balance for the current tenant', async () => {
    const { svc } = build();
    process.env.PLATFORM_API_URL = 'http://platform.test';
    process.env.INTERNAL_SERVICE_SECRET = 'test-secret';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ balance: 42, lowBalance: false, threshold: 50 }),
    }) as never;
    const result = await runWithTenant({ tenantId: TENANT, slug: 'test' }, () =>
      svc.getBalance(),
    );
    expect(result).toMatchObject({ balance: 42 });
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(
      `http://platform.test/internal/sms-balance?tenantId=${TENANT}`,
    );
  });

  it('listLogs filters by eventType and recipient search', async () => {
    const { svc, prisma } = build();
    prisma.orderSmsLog.findMany.mockResolvedValue([]);
    prisma.orderSmsLog.count.mockResolvedValue(0);
    await svc.listLogs(1, 20, 'sent', undefined, 'order_status', '01712');
    const where = prisma.orderSmsLog.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ status: 'sent', eventType: 'order_status' });
    const calls = (prisma as any).__sqlCalls;
    expect(calls.some((c: any) => c.params.some((v: any) => typeof v === 'string' && v.includes('01712')))).toBe(true);
  });
});
