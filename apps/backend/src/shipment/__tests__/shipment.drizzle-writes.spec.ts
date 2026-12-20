import { attachSqlFake, installTenantContext } from '../../testing/sql-fake';
installTenantContext();
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { ShipmentService } from '../shipment.service';

/**
 * Dual-path write tests (packet20i, 'shipment.writes').
 * Real ClosureFlagsService + injected registry; fakes for
 * Prisma/DatabaseService only — selection, SQL/params,
 * error parity. Real-DB equivalence is the golden spec.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_TENANT_ID = '99999999-8888-4777-a666-555555555555';
const REGISTRY = {
  'shipment.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'shipment.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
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
    DRIZZLE_CLOSURES: 'shipment.writes',
  });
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
const shipmentRow = {
  tenantId: TENANT_ID,
  id: 'ship-1',
  orderId: 'order-1',
  trackingNo: 'TRK-1',
  courier: 'steadfast',
  status: 'shipped',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  updatedAt: new Date('2026-12-02T10:00:00.000Z'),
};
function makePrisma() {
  return {
    order: { findFirst: jest.fn().mockResolvedValue({ id: 'order-1' }) },
    shipment: {
      findFirst: jest.fn().mockResolvedValue(null),
      upsert: jest
        .fn()
        .mockResolvedValue({ ...shipmentRow, order: { id: 'order-1' } }),
    },
  };
}
const inTenant = <T>(fn: () => Promise<T>, t = TENANT_ID) =>
  runWithTenant({ tenantId: t, slug: 'test' }, fn);
const orderRow = {
  tenantId: TENANT_ID,
  id: 'order-1',
  displayId: 'ORD-1',
  kind: 'SALE',
  customerId: 'cust-1',
  statusId: 'status-1',
  subtotal: '1000.00',
  shippingCharge: '60.00',
  discount: '0.00',
  discountType: 'flat',
  autoDiscount: '0.00',
  total: '1060.00',
  paymentStatus: 'UNPAID',
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z',
  cust__id: null,
};
/** order hit, no existing, upsert row, hydrate order, no items. */
const happyCreate: Handler = (text) =>
  text.startsWith('SELECT o.id FROM')
    ? [{ id: 'order-1' }]
    : text.includes('FOR UPDATE')
      ? []
      : text.startsWith('INSERT INTO "Shipment"')
        ? [shipmentRow]
        : text.includes('FROM "Order" o')
          ? [orderRow]
          : [];

describe('ShipmentService writes closure', () => {
  it('default off + master off + cohort mismatch: Prisma; cohort match: Drizzle', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase(happyCreate);
    for (const flags of [
      makeFlags({}),
      makeFlags({ DRIZZLE_CLOSURES: 'shipment.writes' }),
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'shipment.writes',
        DRIZZLE_CLOSURE_SHIPMENT_WRITES_TENANTS: OTHER_TENANT_ID,
      }),
    ]) {
      const svc = new ShipmentService(
        prisma as never,
        database as never,
        flags,
      );
      await inTenant(() => svc.createOrUpdate('order-1', { status: 'shipped' }));
    }
    expect(prisma.shipment.upsert).toHaveBeenCalledTimes(3);
    expect(withTenant).not.toHaveBeenCalled();
    const cohort = new ShipmentService(
      prisma as never,
      database as never,
      makeFlags({
        DRIZZLE_DATABASE_ENABLED: 'true',
        DRIZZLE_CLOSURES: 'shipment.writes',
        DRIZZLE_CLOSURE_SHIPMENT_WRITES_TENANTS: OTHER_TENANT_ID,
      }),
    );
    await inTenant(
      () => cohort.createOrUpdate('order-1', { status: 'shipped' }),
      OTHER_TENANT_ID,
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(withTenant.mock.calls[0][0]).toBe(OTHER_TENANT_ID);
  });

  it('enabled create: one write tx, tenant_id=$1, AS s upsert, allowedTransitions', async () => {
    const prisma = makePrisma();
    const { database, withTenant, calls, options } =
      makeDatabase(happyCreate);
    const svc = new ShipmentService(prisma as never, database as never, enabled());
    const out = await inTenant(() =>
      svc.createOrUpdate('order-1', {
        trackingNo: 'TRK-1',
        courier: undefined,
        status: 'shipped',
      }),
    );
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(options[0]).toEqual({
      accessMode: 'read-write',
      operationClass: 'write',
    });
    expect(prisma.shipment.upsert).not.toHaveBeenCalled();
    const insert = calls.find((c) => c.text.startsWith('INSERT'))!;
    expect(insert.text).toContain('INSERT INTO "Shipment" AS s');
    expect(insert.text).toContain('ON CONFLICT ("orderId") DO UPDATE');
    expect(insert.text).toContain('WHERE s.tenant_id = $1');
    expect(insert.params?.[0]).toBe(TENANT_ID);
    expect(insert.params).toContain('TRK-1');
    expect(insert.text).not.toContain('courier = EXCLUDED');
    expect(out.status).toBe('shipped');
    expect(out.allowedTransitions).toEqual(['delivered', 'cancelled']);
  });

  it('missing/trashed order: NotFound parity, no insert', async () => {
    const { database, calls } = makeDatabase(() => []);
    const svc = new ShipmentService(
      makePrisma() as never,
      database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc.createOrUpdate('nope', { status: 'shipped' })),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('invalid transition: BadRequest parity, no insert', async () => {
    const handler: Handler = (text) =>
      text.startsWith('SELECT o.id FROM')
        ? [{ id: 'order-1' }]
        : text.includes('FOR UPDATE')
          ? [{ id: 'ship-1', status: 'delivered' }]
          : [shipmentRow];
    const { database, calls } = makeDatabase(handler);
    const svc = new ShipmentService(
      makePrisma() as never,
      database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc.createOrUpdate('order-1', { status: 'pending' })),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(calls.some((c) => c.text.startsWith('INSERT'))).toBe(false);
  });

  it('cross-tenant conflict (0 RETURNING rows): coded P2002', async () => {
    const handler: Handler = (text) =>
      text.startsWith('SELECT o.id FROM')
        ? [{ id: 'order-1' }]
        : text.includes('FOR UPDATE')
          ? []
          : [];
    const { database } = makeDatabase(handler);
    const svc = new ShipmentService(
      makePrisma() as never,
      database as never,
      enabled(),
    );
    await expect(
      inTenant(() => svc.createOrUpdate('order-1', { status: 'shipped' })),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('enabled but unwired: throws, never silent Prisma', async () => {
    const prisma = makePrisma();
    const svc = new ShipmentService(attachSqlFake(prisma as never), attachSqlFake(prisma as never) as never, enabled());
    await expect(
      inTenant(() => svc.createOrUpdate('order-1', {})),
    ).rejects.toThrow(/shipment\.writes/);
    expect(prisma.shipment.upsert).not.toHaveBeenCalled();
  });
});
