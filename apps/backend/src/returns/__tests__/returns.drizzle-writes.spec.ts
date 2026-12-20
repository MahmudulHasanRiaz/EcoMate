import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ReturnsService } from '../returns.service';

/**
 * Dual-path write tests (packet20g, 'returns.writes'). SAFE
 * status/courierStatus/refund-link + dispatch-status legs only;
 * create/restock/damage/upsert stay Prisma pinned (stock +
 * exactly-once). Real-DB equivalence: packet20g golden spec.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'returns.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'returns.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const makeFlags = (on: boolean) =>
  new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'returns.writes' }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const returnRow = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_ID,
  id: 'ret-1',
  orderId: 'ord-1',
  displayId: 'RTN-261217-0001',
  type: 'FULL',
  status: 'REQUESTED',
  items: [],
  reason: null,
  source: 'COURIER',
  courier: 'pathao',
  createdBy: null,
  courierReturnId: null,
  courierStatus: null,
  stockReconciled: false,
  stockReconciledAt: null,
  receivedAt: null,
  receivedById: null,
  refundId: null,
  exchangeOrderId: null,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-01T10:00:00.000Z'),
  ...over,
});

function makeHarness(on: boolean, current = returnRow()) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    if (text.startsWith('UPDATE "Dispatch"')) return [{ id: 'dsp-1' }];
    return [returnRow({ status: 'IN_TRANSIT' })];
  });
  const database = {
    withTenant: jest.fn(async (_t: string, fn: never) =>
      (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
    ),
  };
  const prisma = {
    return: {
      findFirst: jest.fn().mockResolvedValue(current),
      update: jest.fn().mockResolvedValue(current),
    },
    refund: { findFirst: jest.fn().mockResolvedValue({ id: 'ref-1' }) },
    dispatch: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const svc = new ReturnsService(
    prisma as never,
    {} as never,
    undefined,
    database as never,
    makeFlags(on),
  );
  return { svc, prisma, calls, database };
}

describe('returns.writes dual-path (packet20g)', () => {
  it('flag off: setReturnTransit stays Prisma', async () => {
    const { svc, prisma, calls } = makeHarness(false);
    await inTenant(() => svc.setReturnTransit('ret-1', 'in-transit'));
    expect(prisma.return.update).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it('flag on: REQUESTED leg writes status+courierStatus, tenant $1, AS alias', async () => {
    const { svc, prisma, calls } = makeHarness(true);
    const out = await inTenant(() => svc.setReturnTransit('ret-1', 'in-transit'));
    expect(prisma.return.update).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain('UPDATE "Return" AS r');
    expect(calls[0].text).toContain('r.tenant_id = $1');
    expect(calls[0].params).toEqual([TENANT_ID, 'ret-1', 'IN_TRANSIT', 'in-transit']);
    expect((out as { status: string }).status).toBe('IN_TRANSIT');
  });

  it('flag on: close + linkRefund + parcelBack use whitelisted fields only', async () => {
    const { svc, calls } = makeHarness(
      true,
      returnRow({ status: 'RESTOCKED' }),
    );
    await inTenant(() => svc.close('ret-1'));
    await inTenant(() => svc.linkRefund('ret-1', { refundId: 'ref-1' }));
    expect(calls[0].params).toEqual([TENANT_ID, 'ret-1', 'CLOSED']);
    expect(calls[1].text).toContain('"refundId" = $3');
    expect(calls[1].params).toEqual([TENANT_ID, 'ret-1', 'ref-1']);
  });

  it('flag on: recordCourierParcelBack advances pre-receipt stage', async () => {
    const { svc, calls } = makeHarness(true);
    await inTenant(() => svc.recordCourierParcelBack('ret-1', 'returned'));
    expect(calls[0].params).toEqual([TENANT_ID, 'ret-1', 'DELIVERED', 'returned']);
  });

  it('missing row -> P2025', async () => {
    const { svc, database } = makeHarness(true);
    (database.withTenant as jest.Mock).mockImplementation(
      async (_t: string, fn: never) =>
        (fn as (tx: unknown) => Promise<unknown>)({
          query: async () => [],
        }),
    );
    await expect(inTenant(() => svc.close('ret-1'))).rejects.toMatchObject({
      code: 'P2025',
    });
  });
});
