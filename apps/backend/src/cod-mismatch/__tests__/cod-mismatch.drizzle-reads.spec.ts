import { Prisma } from '@prisma/client';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CodMismatchService } from '../cod-mismatch.service';

/**
 * Dual-path read tests (packet16-H, hr-schedule pattern).
 * Fakes prove flag selection, SQL/params and shape — NOT
 * golden proof (real-DB golden owed before flag-on).
 * Census: listForOrder is the ONLY safe pure read in
 * cod-mismatch; recompute/resolve/writeTimeline reads are
 * write-closure pre-reads and stay Prisma pinned.
 */

const TENANT_ID = '11111111-2222-4333-8444-555555555555';

const REGISTERED = {
  'cod-mismatch.reads': {
    owner: 'drizzle-migration',
    description: 'Cod-mismatch read closures served by Drizzle.',
    expiry: 'Remove with the Prisma read path at L3.',
  },
};

function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTERED,
    auditLog: () => {},
    warnLog: () => {},
  });
}
const enabled = () =>
  makeFlags({
    DRIZZLE_DATABASE_ENABLED: 'true',
    DRIZZLE_CLOSURES: 'cod-mismatch.reads',
  });

function makePrisma() {
  return {
    order: { findFirst: jest.fn(), update: jest.fn() },
    codMismatchAlert: {
      findFirst: jest.fn(),
      findMany: jest.fn().mockResolvedValue([{ id: 'a-1' }]),
      create: jest.fn(),
      update: jest.fn(),
    },
  };
}

function makeDatabase(rowSets: Record<string, unknown>[][]) {
  const queue = [...rowSets];
  const query = jest.fn(async () => queue.shift() ?? []);
  const withTenant = jest.fn(
    async (
      _t: string,
      fn: (tx: { query: typeof query }) => Promise<unknown>,
      _opts?: unknown,
    ) => fn({ query }),
  );
  return { database: { withTenant }, withTenant, query };
}

const inTenant = <T,>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

describe('CodMismatchService closure-flag selection', () => {
  it('flag off: Prisma path, database untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase([]);
    const svc = new CodMismatchService(
      prisma as never,
      database as never,
      makeFlags({}) as never,
    );
    await expect(inTenant(() => svc.listForOrder('order-1'))).resolves.toEqual(
      [{ id: 'a-1' }],
    );
    expect(withTenant).not.toHaveBeenCalled();
    expect(prisma.codMismatchAlert.findMany).toHaveBeenCalledWith({
      where: { orderId: 'order-1' },
      orderBy: { createdAt: 'desc' },
    });
  });

  it('flag on: listForOrder via tenant-bound SQL, exact shape', async () => {
    const prisma = makePrisma();
    const { database, withTenant, query } = makeDatabase([
      [
        {
          tenantId: TENANT_ID,
          id: 'a-2',
          orderId: 'order-1',
          courier: 'pathao',
          consignmentId: 'C2',
          courierAmount: '1370.00',
          systemDue: '120.50',
          status: 'resolved',
          resolvedBy: 'user-9',
          resolvedAt: '2026-12-02T10:00:00.000Z',
          createdAt: new Date('2026-12-01T10:00:00.000Z'),
          updatedAt: '2026-12-02T10:00:00.000Z',
        },
        {
          tenantId: TENANT_ID,
          id: 'a-1',
          orderId: 'order-1',
          courier: 'steadfast',
          consignmentId: 'C1',
          courierAmount: '0.00',
          systemDue: '99999999.99',
          status: 'open',
          resolvedBy: null,
          resolvedAt: null,
          createdAt: '2026-11-01T10:00:00.000Z',
          updatedAt: '2026-11-01T10:00:00.000Z',
        },
      ],
    ]);
    const svc = new CodMismatchService(
      prisma as never,
      database as never,
      enabled() as never,
    );
    const rows = await inTenant(() => svc.listForOrder('order-1'));
    expect(prisma.codMismatchAlert.findMany).not.toHaveBeenCalled();
    expect(withTenant).toHaveBeenCalledWith(TENANT_ID, expect.any(Function), {
      accessMode: 'read-only',
      operationClass: 'read',
    });
    expect(Object.keys(rows[0])).toEqual([
      'tenantId',
      'id',
      'orderId',
      'courier',
      'consignmentId',
      'courierAmount',
      'systemDue',
      'status',
      'resolvedBy',
      'resolvedAt',
      'createdAt',
      'updatedAt',
    ]);
    expect(rows[0].courierAmount).toBeInstanceOf(Prisma.Decimal);
    expect(rows[0].courierAmount.toString()).toBe('1370');
    expect(rows[0].systemDue.toString()).toBe('120.5');
    expect(rows[1].systemDue.toString()).toBe('99999999.99');
    expect(rows[0].resolvedAt).toBeInstanceOf(Date);
    expect(rows[1].resolvedBy).toBeNull();
    expect(rows[1].resolvedAt).toBeNull();
    expect(rows[1].createdAt).toBeInstanceOf(Date);
    const [sql, params] = query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain('tenant_id = $1');
    expect(sql).toContain('"orderId" = $2');
    expect(sql).toContain('"courierAmount"::text');
    expect(sql).toContain(`AT TIME ZONE 'UTC'`);
    expect(sql).toContain('ORDER BY "createdAt" DESC, id ASC');
    expect(params).toEqual([TENANT_ID, 'order-1']);
  });

  it('flag on: empty list stays empty (no order-existence check added)', async () => {
    const { database } = makeDatabase([[]]);
    const svc = new CodMismatchService(
      makePrisma() as never,
      database as never,
      enabled() as never,
    );
    await expect(inTenant(() => svc.listForOrder('ghost'))).resolves.toEqual(
      [],
    );
  });

  it('flag on but unwired database: throws, no silent Prisma', async () => {
    const svc = new CodMismatchService(
      makePrisma() as never,
      undefined,
      enabled() as never,
    );
    await expect(inTenant(() => svc.listForOrder('order-1'))).rejects.toThrow(
      /not wired/,
    );
  });
});
