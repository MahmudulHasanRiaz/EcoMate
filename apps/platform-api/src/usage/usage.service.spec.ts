import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { UsageService } from './usage.service';
import { dhakaDateOnly } from './usage.limits';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const ORIGINAL_ENV = { ...process.env };
const originalFetch = global.fetch;

function makeTenant(overrides: any = {}) {
  const planVersion = {
    limits: { products: 100, staff_users: 5 },
    plan: { name: 'Growth' },
  };
  return {
    id: TENANT_ID,
    slug: 'acme',
    name: 'Acme',
    status: 'ACTIVE',
    planVersion,
    subscription: { planVersion },
    limitOverrides: [
      {
        key: 'products',
        value: 250,
        note: 'negotiated',
        updatedAt: new Date('2026-11-15T10:00:00.000Z'),
      },
    ],
    ...overrides,
  };
}

function makeService() {
  const prisma: any = {
    tenant: {
      findUnique: jest.fn().mockResolvedValue(makeTenant()),
      findMany: jest.fn().mockResolvedValue([makeTenant()]),
    },
    usageDaily: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'usage-1', ...data })),
      upsert: jest.fn().mockImplementation(async ({ create }: any) => ({ id: 'usage-1', ...create })),
    },
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn().mockResolvedValue([]),
    tenantLimitOverride: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'override-1', tenantId: TENANT_ID, key: 'products', value: 250, note: 'negotiated', updatedAt: new Date('2026-11-15T10:00:00.000Z') },
      ]),
      findUnique: jest.fn().mockResolvedValue(null),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      upsert: jest.fn().mockImplementation(async ({ create }: any) => ({
        id: 'override-1',
        ...create,
      })),
      delete: jest.fn().mockResolvedValue({}),
    },
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const emailBalance = {
    countSendsInWindow: jest.fn().mockResolvedValue(42),
  };
  const raw = new UsageService(audit as any, emailBalance as any, attachSqlFake(prisma, audit) as any);
  return {
    prisma,
    audit,
    emailBalance,
    raw,
    service: withActor(raw),
  };
}

function storedRow(metric: string, value: number, date = new Date()) {
  return {
    tenantId: TENANT_ID,
    metric,
    value,
    date: dhakaDateOnly(date),
    updatedAt: new Date(),
  };
}

/**
 * Rows written by the single-statement snapshot upsert, parsed back from
 * the bound parameters (tenantId, date, metric, value per row).
 */
function writtenRows(prisma: any) {
  const calls = prisma.__sqlCalls.filter((c: any) => c.sql.includes('INSERT INTO "UsageDaily"'));
  expect(calls).toHaveLength(1);
  expect(calls[0].sql).toContain('ON CONFLICT ("tenantId", date, metric)');
  const values = calls[0].params;
  const rows: Array<{ tenantId: string; date: Date; metric: string; value: number }> = [];
  for (let i = 0; i < values.length; i += 6) {
    rows.push({
      tenantId: values[i + 1],
      date: new Date(`${String(values[i + 2]).slice(0, 10)}T00:00:00.000Z`),
      metric: values[i + 3],
      value: Number(values[i + 4]),
    });
  }
  return rows;
}

beforeEach(() => {
  process.env = { ...ORIGINAL_ENV };
  process.env.TENANT_BACKEND_URL = 'http://tenant.test/api';
  process.env.INTERNAL_SERVICE_SECRET = 'service-secret';
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  global.fetch = originalFetch;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('UsageService.refreshTenant', () => {
  it('pulls the tenant counters with the service token and snapshots every metric for the Dhaka day', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-16T18:30:00.000Z'));
    const { service, prisma } = makeService();
    const payload = {
      capturedAt: '2026-11-16T18:30:00.000Z',
      limits: [
        { key: 'products', used: 4 },
        { key: 'staff_users', used: 2 },
        { key: 'orders_per_month', used: 10 },
        { key: 'storage_mb', used: 45 },
      ],
    };
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => payload,
    });
    global.fetch = fetchMock as any;

    prisma.usageDaily.findMany.mockResolvedValue([
      storedRow('products', 4),
      storedRow('staff_users', 2),
      storedRow('orders_per_month', 10),
      storedRow('storage_mb', 45),
    ]);

    const result = await service.refreshTenant(TENANT_ID);

    expect(fetchMock).toHaveBeenCalledWith(
      `http://tenant.test/api/internal/usage?tenantId=${TENANT_ID}&slug=acme`,
      expect.objectContaining({
        headers: { 'x-platform-service-token': 'service-secret' },
      }),
    );
    // One statement for all 5 rows (4 limits + email meter), same Dhaka day.
    const written = writtenRows(prisma);
    expect(written).toHaveLength(5);
    expect(written).toContainEqual({
      tenantId: TENANT_ID,
      date: new Date('2026-11-17T00:00:00.000Z'),
      metric: 'products',
      value: 4,
    });

    expect(result.metrics[0]).toMatchObject({
      key: 'products',
      planLimit: 100,
      override: 250,
      limit: 250,
      used: 4,
      percent: 2,
      over: false,
    });
    expect(result.planName).toBe('Growth');
  });

  it('snapshots the D4 sync meter and the D3 order split from the same payload', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-16T18:30:00.000Z'));
    const { service, prisma } = makeService();
    const payload = {
      capturedAt: '2026-11-16T18:30:00.000Z',
      limits: [
        { key: 'products', used: 4 },
        { key: 'orders_per_month', used: 12 },
      ],
      ordersBreakdown: { total: 12, storefront: 7, imported: 3, other: 2 },
      meters: [
        {
          key: 'sync_operations',
          label: 'Sync operations',
          used: 9,
          note: 'Defined and counted — not yet priced.',
        },
      ],
    };
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => payload,
    }) as any;

    await service.refreshTenant(TENANT_ID);

    // 2 limit rows + 1 sync meter + 3 order-split rows + 1 email meter,
    // same Dhaka day.
    const upserted = writtenRows(prisma);
    expect(upserted).toHaveLength(7);
    expect(upserted).toContainEqual(
      expect.objectContaining({ metric: 'sync_operations', value: 9 }),
    );
    expect(upserted).toContainEqual(
      expect.objectContaining({ metric: 'orders_storefront', value: 7 }),
    );
    expect(upserted).toContainEqual(
      expect.objectContaining({ metric: 'orders_imported', value: 3 }),
    );
    expect(upserted).toContainEqual(
      expect.objectContaining({ metric: 'orders_other', value: 2 }),
    );
    // The D3 split is disclosure, not a limit: it never lands in the
    // limit rows, and the sync meter never lands in a priced meter.
    expect(upserted.map((row: any) => row.metric)).not.toContain(
      'ordersBreakdown',
    );
  });

  it('snapshots the phase-2 meters as floats and the email meter from the ledger', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-16T18:30:00.000Z'));
    const { service, prisma, emailBalance } = makeService();
    const payload = {
      limits: [{ key: 'products', used: 4 }],
      meters: [
        { key: 'swu', used: 123.5 },
        { key: 'tracked_events', used: 880 },
        { key: 'storage_gb_months', used: 2.75 },
        { key: 'unknown_meter', used: 1 },
      ],
    };
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => payload,
    }) as any;

    await service.refreshTenant(TENANT_ID);

    // 1 limit + 3 meters + 1 email meter; the unknown meter is ignored.
    const upserted = writtenRows(prisma);
    expect(upserted).toHaveLength(5);
    // Floats are stored, NEVER floored: 2.75 GB-months is real usage.
    expect(upserted).toContainEqual(
      expect.objectContaining({ metric: 'swu', value: 123.5 }),
    );
    expect(upserted).toContainEqual(
      expect.objectContaining({ metric: 'tracked_events', value: 880 }),
    );
    expect(upserted).toContainEqual(
      expect.objectContaining({ metric: 'storage_gb_months', value: 2.75 }),
    );
    expect(upserted).toContainEqual(
      expect.objectContaining({ metric: 'emails_sent', value: 42 }),
    );
    expect(upserted.map((row: any) => row.metric)).not.toContain(
      'unknown_meter',
    );
    // The email count covers the current Dhaka month (Nov 2026).
    expect(emailBalance.countSendsInWindow).toHaveBeenCalledWith(
      TENANT_ID,
      new Date('2026-10-31T18:00:00.000Z'),
      expect.any(Date),
    );
  });

  it('still refreshes the rest when the email count fails (ledger stays authoritative)', async () => {
    const { service, prisma, emailBalance } = makeService();
    (emailBalance.countSendsInWindow as jest.Mock).mockRejectedValue(
      new Error('ledger down'),
    );
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ limits: [{ key: 'products', used: 4 }] }),
    }) as any;

    await service.refreshTenant(TENANT_ID);

    // Only the limit row: the failed email count stores no row.
    const written = writtenRows(prisma);
    expect(written).toHaveLength(1);
    expect(written[0].metric).toBe('products');
  });

  it('still refreshes when an older backend sends no meters or breakdown', async () => {
    const { service, prisma } = makeService();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        limits: [{ key: 'products', used: 4 }],
      }),
    }) as any;

    await service.refreshTenant(TENANT_ID);

    // 1 limit row + the platform-side email meter (the backend sends none).
    expect(writtenRows(prisma)).toHaveLength(2);
  });

  it('does not snapshot keys the tenant did not report', async () => {
    const { service, prisma } = makeService();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ limits: [{ key: 'products', used: 1 }] }),
    }) as any;

    await service.refreshTenant(TENANT_ID);

    // 1 limit row + the platform-side email meter; nothing else.
    const written = writtenRows(prisma);
    expect(written).toHaveLength(2);
    expect(written[0].metric).toBe('products');
  });

  it('fails truthfully and writes nothing when the tenant backend is down', async () => {
    const { service, prisma } = makeService();
    global.fetch = jest
      .fn()
      .mockRejectedValue(new Error('connect ECONNREFUSED')) as any;

    await expect(service.refreshTenant(TENANT_ID)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('INSERT INTO "UsageDaily"'))).toBe(false);
  });

  it('fails truthfully on a non-2xx tenant response', async () => {
    const { service, prisma } = makeService();
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      text: async () => 'unavailable',
    }) as any;

    await expect(service.refreshTenant(TENANT_ID)).rejects.toThrow(
      /HTTP 503/,
    );
    expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('INSERT INTO "UsageDaily"'))).toBe(false);
  });

  it('fails truthfully when the payload has no usage rows', async () => {
    const { service } = makeService();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ limits: [] }),
    }) as any;

    await expect(service.refreshTenant(TENANT_ID)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('refuses to run without the service secret instead of sending an unauthenticated call', async () => {
    const { service } = makeService();
    delete process.env.INTERNAL_SERVICE_SECRET;
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;

    await expect(service.refreshTenant(TENANT_ID)).rejects.toBeInstanceOf(
      BadGatewayException,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('UsageService.getTenantUsage', () => {
  it('keeps the latest snapshot per metric and exposes history', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-16T10:00:00.000Z'));
    const { prisma, service } = makeService();
    prisma.usageDaily.findMany.mockResolvedValue([
      storedRow('products', 3, new Date('2026-11-14T10:00:00.000Z')),
      storedRow('products', 4, new Date('2026-11-15T10:00:00.000Z')),
      storedRow('orders_per_month', 12, new Date('2026-11-15T10:00:00.000Z')),
    ]);

    const result = await service.getTenantUsage(TENANT_ID, 30);

    const products = result.metrics.find((row) => row.key === 'products')!;
    expect(products).toMatchObject({
      used: 4,
      limit: 250,
      percent: 2,
      warning: false,
      over: false,
    });
    expect(result.history.products).toEqual([
      { date: '2026-11-14', value: 3 },
      { date: '2026-11-15', value: 4 },
    ]);
    expect(
      result.metrics.find((row) => row.key === 'staff_users')?.used,
    ).toBeNull();
  });

  it('flags over-limit and warning metrics against the effective limit', async () => {
    const { prisma, service } = makeService();
    prisma.tenant.findUnique.mockResolvedValue(
      makeTenant({
        limitOverrides: [
          {
            key: 'products',
            value: 3,
            note: null,
            updatedAt: new Date('2026-11-15T10:00:00.000Z'),
          },
        ],
      }),
    );
    prisma.tenantLimitOverride.findMany.mockResolvedValue([
      { id: 'override-1', tenantId: TENANT_ID, key: 'products', value: 3, note: null, updatedAt: new Date() },
    ]);
    prisma.usageDaily.findMany.mockResolvedValue([storedRow('products', 4)]);

    const result = await service.getTenantUsage(TENANT_ID, 30);
    const products = result.metrics.find((row) => row.key === 'products')!;
    expect(products).toMatchObject({
      limit: 3,
      used: 4,
      percent: 133,
      over: true,
      warning: true,
    });
  });

  it('returns a 404 for an unknown tenant', async () => {
    const { prisma, service } = makeService();
    prisma.tenant.findUnique.mockResolvedValue(null);
    prisma.tenant.findMany.mockResolvedValue([]);

    await expect(service.getTenantUsage(TENANT_ID, 30)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('exposes the D3 order split and the D4 sync meter from stored snapshots', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-16T10:00:00.000Z'));
    const { prisma, service } = makeService();
    const day = new Date('2026-11-15T10:00:00.000Z');
    prisma.usageDaily.findMany.mockResolvedValue([
      storedRow('orders_per_month', 12, day),
      storedRow('orders_storefront', 7, day),
      storedRow('orders_imported', 3, day),
      storedRow('orders_other', 2, day),
      storedRow('sync_operations', 9, day),
    ]);

    const result = await service.getTenantUsage(TENANT_ID, 30);

    // The split sums to the billed U1 count — disclosure, not a second meter.
    expect(result.ordersBreakdown).toEqual({
      total: 12,
      storefront: 7,
      imported: 3,
      other: 2,
      capturedAt: '2026-11-15',
    });
    expect(
      result.metrics.find((row) => row.key === 'orders_per_month')?.used,
    ).toBe(12);
    expect(result.syncOperations).toEqual({
      used: 9,
      capturedAt: '2026-11-15',
    });
    expect(result.history.sync_operations).toEqual([
      { date: '2026-11-15', value: 9 },
    ]);
  });

  it('reports nulls for the split and the sync meter before any such snapshot exists', async () => {
    const { prisma, service } = makeService();
    prisma.usageDaily.findMany.mockResolvedValue([
      storedRow('orders_per_month', 12),
    ]);

    const result = await service.getTenantUsage(TENANT_ID, 30);

    expect(result.ordersBreakdown).toBeNull();
    expect(result.syncOperations).toEqual({ used: null, capturedAt: null });
  });
});

describe('UsageService.overview', () => {
  it('reports tracked, missing, warning and over-limit tenants from stored snapshots', async () => {
    const { prisma, service } = makeService();
    const second = makeTenant({
      id: '22222222-2222-4222-8222-222222222222',
      slug: 'beta',
      name: 'Beta',
      limitOverrides: [],
    });
    prisma.tenant.findMany.mockResolvedValue([makeTenant(), second]);
    const collectedAt = new Date();
    prisma.usageDaily.findMany.mockResolvedValue([
      { ...storedRow('products', 260), lastCollectedAt: collectedAt },
      { ...storedRow('staff_users', 4), lastCollectedAt: collectedAt },
      { ...storedRow('orders_per_month', 8), lastCollectedAt: collectedAt },
    ]);

    const result = await service.overview(30);

    expect(result.totals).toEqual({
      tenants: 2,
      tracked: 1,
      missing: 1,
      overLimitMetrics: 1,
      warningMetrics: 1,
    });
    expect(result.tenants[0]).toMatchObject({
      slug: 'acme',
      over: true,
      lastCollectedAt: expect.any(String),
    });
    expect(result.tenants[0].metrics[0]).toMatchObject({
      key: 'products',
      used: 260,
      limit: 250,
      over: true,
    });
    expect(result.tenants[1].metrics[0].used).toBeNull();
  });

  it('uses the newest snapshot when several days are stored', async () => {
    const { prisma, service } = makeService();
    // DISTINCT ON returns only the newest row per metric; the SQL shape
    // itself is parity-proven against Postgres (opt-next benchmark).
    prisma.usageDaily.findMany.mockResolvedValue([
      { ...storedRow('products', 9, new Date()), lastCollectedAt: new Date() },
    ]);

    const result = await service.overview(30);

    expect(result.tenants[0].metrics[0].used).toBe(9);
    const call = prisma.__sqlCalls.find((c: any) => c.sql.includes('UsageDaily'));
    expect(call.sql).toContain('DISTINCT ON');
    expect(call.sql).toContain('ORDER BY');
  });
});

describe('UsageService limit overrides', () => {
  it('rejects an unknown limit key', async () => {
    const { service, prisma } = makeService();

    await expect(
      service.setOverride(TENANT_ID, 'seats', { value: 3 }, 'admin-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.tenantLimitOverride.upsert).not.toHaveBeenCalled();
  });

  it('rejects a negative or non-numeric override value', async () => {
    const { service, prisma } = makeService();

    await expect(
      service.setOverride(TENANT_ID, 'products', { value: -1 }, 'admin-1'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.tenantLimitOverride.upsert).not.toHaveBeenCalled();
  });

  it('upserts the override, audits it and pushes a registry refresh', async () => {
    const { service, prisma, audit } = makeService();
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ refreshed: true }),
    });
    global.fetch = fetchMock as any;

    const result = await service.setOverride(
      TENANT_ID,
      'products',
      { value: 500, note: 'negotiated' },
      'admin-1',
    );

    expect(prisma.tenantLimitOverride.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          tenantId: TENANT_ID,
          key: 'products',
          value: 500,
          note: 'negotiated',
        }),
        update: expect.objectContaining({ value: 500 }),
      }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.limit_override.set',
        tenantId: TENANT_ID,
        after: expect.objectContaining({ key: 'products', value: 500 }),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'http://tenant.test/api/entitlements/refresh',
      expect.objectContaining({
        method: 'POST',
        headers: { 'x-platform-service-token': 'service-secret' },
      }),
    );
    expect(result.refresh).toMatchObject({ ok: true });
  });

  it('keeps the override when the tenant refresh push fails, and discloses it', async () => {
    const { service, prisma } = makeService();
    global.fetch = jest
      .fn()
      .mockRejectedValue(new Error('connect ECONNREFUSED')) as any;

    const result = await service.setOverride(
      TENANT_ID,
      'products',
      { value: 500 },
      'admin-1',
    );

    expect(prisma.tenantLimitOverride.upsert).toHaveBeenCalled();
    expect(result.refresh).toMatchObject({
      ok: false,
      error: expect.stringContaining('ECONNREFUSED'),
    });
  });

  it('clears an existing override and restores the plan value', async () => {
    const { service, prisma, audit } = makeService();
    prisma.tenantLimitOverride.findUnique.mockResolvedValue({
      id: 'override-1',
      tenantId: TENANT_ID,
      key: 'products',
      value: 500,
      note: 'negotiated',
    });
    prisma.tenantLimitOverride.findMany.mockResolvedValue([
      { id: 'override-1', tenantId: TENANT_ID, key: 'products', value: 500, note: 'negotiated' },
    ]);
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ refreshed: true }),
    }) as any;

    const result = await service.clearOverride(
      TENANT_ID,
      'products',
      'admin-1',
    );

    expect(
      prisma.tenantLimitOverride.delete.mock.calls.length +
        prisma.tenantLimitOverride.deleteMany.mock.calls.length,
    ).toBeGreaterThan(0);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.limit_override.clear',
        before: expect.objectContaining({ value: 500 }),
      }),
    );
    expect(result.cleared).toBe(true);
  });

  it('returns a 404 when clearing a key that has no override', async () => {
    const { service, prisma } = makeService();
    prisma.tenantLimitOverride.findMany.mockResolvedValue([]);

    await expect(
      service.clearOverride(TENANT_ID, 'products', 'admin-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.tenantLimitOverride.delete).not.toHaveBeenCalled();
    expect(prisma.tenantLimitOverride.deleteMany).not.toHaveBeenCalled();
  });

  it('returns a 404 when setting an override on an unknown tenant', async () => {
    const { service, prisma } = makeService();
    prisma.tenant.findUnique.mockResolvedValue(null);
    prisma.tenant.findMany.mockResolvedValue([]);

    await expect(
      service.setOverride(TENANT_ID, 'products', { value: 5 }, 'admin-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('UsageService.refreshAll', () => {
  it('continues after a tenant failure and reports both outcomes', async () => {
    const { service, prisma } = makeService();
    prisma.tenant.findMany.mockResolvedValue([
      { id: TENANT_ID },
      { id: '22222222-2222-4222-8222-222222222222' },
    ]);
    service.refreshTenant = jest
      .fn()
      .mockResolvedValueOnce({ metrics: [] } as any)
      .mockRejectedValueOnce(new Error('tenant offline')) as any;

    const result = await service.refreshAll();

    expect(result).toEqual({
      total: 2,
      refreshed: 1,
      failed: [
        {
          tenantId: '22222222-2222-4222-8222-222222222222',
          error: 'tenant offline',
        },
      ],
    });
  });
});

describe('UsageService scheduled refresh (batch2)', () => {
  it('runScheduledRefresh sweeps all tenants and skips overlap', async () => {
    const { service, raw } = makeService();
    let release: (() => void) | undefined;
    const refreshAll = jest.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({ total: 1, refreshed: 1, failed: [] });
          }) as any,
      );
    raw.refreshAll = refreshAll as any;
    const first = service.runScheduledRefresh();
    await service.runScheduledRefresh(); // overlap: skipped
    expect(refreshAll).toHaveBeenCalledTimes(1);
    release!();
    await first;
  });

  it('onModuleInit schedules daily refresh unless disabled/test', () => {
    const { service, raw } = makeService();
    jest.useFakeTimers();
    process.env.NODE_ENV = 'production';
    delete process.env.USAGE_REFRESH_ENABLED;
    const run = jest.fn().mockResolvedValue(undefined);
    raw.runScheduledRefresh = run as any;
    service.onModuleInit();
    jest.advanceTimersByTime(5 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(2);
    service.onModuleDestroy();

    process.env.USAGE_REFRESH_ENABLED = 'false';
    service.onModuleInit();
    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(2);
    service.onModuleDestroy();
  });
});

describe('UsageService.refreshAll concurrency (opt-next)', () => {
  it('runs tenants with bounded concurrency and keeps failure order', async () => {
    const { service, prisma } = makeService();
    const ids = Array.from({ length: 10 }, (_, i) => `tenant-${i}`);
    prisma.tenant.findMany.mockResolvedValue(ids.map((id) => ({ id })));
    let inFlight = 0;
    let maxInFlight = 0;
    service.refreshTenant = jest.fn().mockImplementation(async (id: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      if (id === 'tenant-7' || id === 'tenant-2') throw new Error(`down ${id}`);
      return { metrics: [] } as any;
    }) as any;

    const result = await service.refreshAll();

    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(result.total).toBe(10);
    expect(result.refreshed).toBe(8);
    // Tenant order, not completion order.
    expect(result.failed.map((f) => f.tenantId)).toEqual([
      'tenant-2',
      'tenant-7',
    ]);
  });
});
