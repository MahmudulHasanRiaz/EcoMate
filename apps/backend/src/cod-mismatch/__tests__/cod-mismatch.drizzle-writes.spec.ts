import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CodMismatchService } from '../cod-mismatch.service';

/**
 * Dual-path write tests (packet18-B, 'cod-mismatch.writes'):
 * resolve only. recompute (money computation) stays Prisma
 * pinned — asserted below. Golden: packet18b (DEC-22).
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'cod-mismatch.reads': { owner: 'd', description: 't', expiry: 't' },
  'cod-mismatch.writes': { owner: 'd', description: 't', expiry: 't' },
  'cod-mismatch.recompute': { owner: 'd', description: 't', expiry: 't' },
};
const makeFlags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'cod-mismatch.writes',
  });
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

const D = new Date('2026-12-01T10:00:00.000Z');
const ALERT = {
  tenantId: TENANT_ID,
  id: 'alert-1',
  orderId: 'order-1',
  courier: 'pathao',
  consignmentId: 'CN-1',
  courierAmount: '1200.50',
  systemDue: '1000.00',
  status: 'resolved',
  resolvedBy: 'user-1',
  resolvedAt: D,
  createdAt: D,
  updatedAt: D,
};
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
function makePrisma() {
  return {
    codMismatchAlert: {
      findFirst: jest.fn().mockResolvedValue({ id: 'alert-1' }),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({ ...ALERT, orderId: 'order-1' }),
      create: jest.fn(),
    },
    order: {
      findFirst: jest.fn().mockResolvedValue({ timeline: [] }),
      update: jest.fn().mockResolvedValue({}),
    },
  };
}
const happy: Handler = (text) =>
  text.startsWith('SELECT id FROM "CodMismatchAlert"')
    ? [{ id: 'alert-1' }]
    : text.startsWith('UPDATE "CodMismatchAlert"')
      ? [ALERT]
      : text.startsWith('SELECT timeline')
        ? [{ timeline: [{ event: 'created', at: D.toISOString() }] }]
        : [{ id: 'order-1' }];

describe('cod-mismatch.writes dual-path', () => {
  it('default off: resolve stays Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happy);
    const svc = new CodMismatchService(
      prisma as never,
      database as never,
      makeFlags({}) as never,
    );
    await inTenant(() => svc.resolve('alert-1', 'user-1', 'order-1'));
    expect(prisma.codMismatchAlert.update).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag on resolve: one write tx, Decimal exact, timeline appended', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase(happy);
    const svc = new CodMismatchService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    const res = await inTenant(() =>
      svc.resolve('alert-1', 'user-1', 'order-1'),
    );
    expect(prisma.codMismatchAlert.update).not.toHaveBeenCalled();
    expect(options).toEqual([
      { accessMode: 'read-write', operationClass: 'write' },
    ]);
    expect(res.courierAmount).toBeInstanceOf(Prisma.Decimal);
    expect(res.courierAmount.toString()).toBe('1200.5');
    expect(res.systemDue.toString()).toBe('1000');
    const timelineUpdate = calls.find((c) =>
      c.text.startsWith('UPDATE "Order"'),
    )!;
    const arr = JSON.parse(timelineUpdate.params![2] as string);
    expect(arr).toHaveLength(2);
    expect(arr[1].event).toBe('COD mismatch resolved by user-1 (CN-1)');
    expect(calls.every((c) => c.text.includes('tenant_id = $1'))).toBe(true);
  });

  it('flag on resolve: wrong order -> NotFound, no UPDATE', async () => {
    const { database, calls } = makeDatabase(() => []);
    const svc = new CodMismatchService(
      makePrisma() as never,
      database as never,
      enabled() as never,
    );
    await expect(
      inTenant(() => svc.resolve('alert-1', 'user-1', 'order-2')),
    ).rejects.toThrow(NotFoundException);
    expect(calls.some((c) => c.text.startsWith('UPDATE'))).toBe(false);
  });

  it('flag on resolve without orderId: missing alert -> coded P2025', async () => {
    const { database } = makeDatabase(() => []);
    const svc = new CodMismatchService(
      makePrisma() as never,
      database as never,
      enabled() as never,
    );
    await expect(
      inTenant(() => svc.resolve('nope', 'user-1')),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it('writes on, recompute flag off: recompute stays Prisma (packet28)', async () => {
    const prisma = makePrisma();
    prisma.order.findFirst.mockResolvedValue(null);
    const { database, withTenant } = makeDatabase(happy);
    const svc = new CodMismatchService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc.recompute('order-1'))).resolves.toEqual([]);
    expect(prisma.order.findFirst).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('enabled but unwired throws instead of Prisma fallback', async () => {
    const svc = new CodMismatchService(
      makePrisma() as never,
      undefined,
      enabled() as never,
    );
    await expect(
      inTenant(() => svc.resolve('alert-1', 'user-1')),
    ).rejects.toThrow('cod-mismatch.writes');
  });
});
