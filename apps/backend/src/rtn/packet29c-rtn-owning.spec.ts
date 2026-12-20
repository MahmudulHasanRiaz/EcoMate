import { ClosureFlagsService } from '../database/flags';
import { runWithTenant } from '../tenancy/tenant-context';
import {
  RtnOwningDrizzleRepository,
  selectRtnCreate,
  selectRtnFinalizeFull,
} from './rtn-owning-drizzle.repository';

/**
 * Packet29-C dual-path unit tests ('rtn.create' +
 * 'rtn.finalize-full-return', flag OFF default): selection
 * fail-to-Prisma, enabled-but-unwired throws, exact-money
 * create (percentage discount, no float), finalize raced
 * claim = zero mutation. Golden: packet29c-rtn-owning.golden.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'rtn.create': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'rtn.finalize-full-return': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
  },
};
const flags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
const ON = {
  DRIZZLE_DATABASE_ENABLED: 'true',
  DRIZZLE_CLOSURES: 'rtn.create,rtn.finalize-full-return',
};
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);

type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
function makeDatabase(handler: Handler) {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { database: { withTenant }, calls };
}

describe('packet29-C rtn owning selection', () => {
  it('flag OFF (default + master off) selects Prisma (null)', async () => {
    const repo = new RtnOwningDrizzleRepository(
      makeDatabase(() => []).database as never,
    );
    await inTenant(async () => {
      expect(selectRtnCreate(flags({}), repo)).toBeNull();
      expect(selectRtnFinalizeFull(flags({}), repo)).toBeNull();
      expect(
        selectRtnCreate(flags({ DRIZZLE_CLOSURES: 'rtn.create' }), repo),
      ).toBeNull();
      expect(selectRtnCreate(undefined, repo)).toBeNull();
    });
  });

  it('enabled selects tenant; enabled-but-unwired throws', async () => {
    const repo = new RtnOwningDrizzleRepository(
      makeDatabase(() => []).database as never,
    );
    await inTenant(async () => {
      expect(selectRtnCreate(flags(ON), repo)?.tenantId).toBe(TENANT_ID);
      expect(selectRtnFinalizeFull(flags(ON), repo)?.tenantId).toBe(TENANT_ID);
      expect(() => selectRtnCreate(flags(ON), undefined)).toThrow(
        /refusing to silently fall back/,
      );
    });
  });
});

describe('packet29-C rtn.create exact money', () => {
  it('percentage discount + split totals exact, tenant-predicated', async () => {
    const { database, calls } = makeDatabase((text) => {
      if (/FOR UPDATE OF o/.test(text))
        return [
          {
            id: 'ord1',
            displayId: 'ORD-1',
            trashedAt: null,
            shippingCharge: '60.00',
            discount: '0.00',
            discountType: 'flat',
            statusName: 'Partial',
            shippingAddress: {},
          },
        ];
      if (/returnOfOrderId/.test(text) && /SELECT/.test(text)) return [];
      if (/FROM "OrderStatus"/.test(text))
        return [
          { id: 'st-rp', name: 'Return Pending' },
          { id: 'st-d', name: 'Delivered' },
        ];
      if (/FROM "OrderItem" i/.test(text))
        return [
          {
            id: 'item1',
            productId: 'p1',
            variantId: null,
            comboId: null,
            quantity: 3,
            price: '33.33',
            managedStockReserved: false,
            managedStockDeducted: true,
            availabilityMode: 'MANAGED_STOCK',
            manageStock: true,
            productName: 'P1',
          },
        ];
      if (/OrderStockCycle/.test(text)) return [];
      return [];
    });
    const repo = new RtnOwningDrizzleRepository(database as never);
    const out = await repo.createFromPartial(TENANT_ID, {
      originalOrderId: 'ord1',
      rtnDisplayId: 'RTN-1',
      lines: [{ orderItemId: 'item1', quantity: 1 }],
      adjustShipping: null,
      adjustDiscount: 10,
      adjustDiscountType: 'percentage',
      deliverImmediately: true,
      actorEmail: 'a@b.c',
      nowIso: '2026-12-17T00:00:00.000Z',
    });
    expect(out.displayId).toBe('RTN-1');
    const insert = calls.find((c) => /INSERT INTO "Order" \(/.test(c.text));
    // RTN subtotal/total exact 33.33 (persisted param $6).
    expect(insert?.params?.[5]).toBe('33.33');
    const update = calls.find((c) =>
      /UPDATE "Order" SET subtotal/.test(c.text),
    );
    // Remaining 2*33.33=66.66; total 66.66+60-6.666=119.994 -> 119.99.
    expect(update?.params?.[2]).toBe('66.66');
    expect(update?.params?.[3]).toBe('119.99');
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
  });

  it('non-Partial fresh row 409s before any write', async () => {
    const { database, calls } = makeDatabase((text) =>
      /FOR UPDATE OF o/.test(text)
        ? [
            {
              id: 'ord1',
              displayId: 'ORD-1',
              trashedAt: null,
              statusName: 'Delivered',
            },
          ]
        : [],
    );
    const repo = new RtnOwningDrizzleRepository(database as never);
    await expect(
      repo.createFromPartial(TENANT_ID, {
        originalOrderId: 'ord1',
        rtnDisplayId: 'RTN-1',
        lines: [{ orderItemId: 'item1', quantity: 1 }],
        adjustShipping: null,
        adjustDiscount: null,
        adjustDiscountType: null,
        deliverImmediately: true,
        actorEmail: 'a@b.c',
        nowIso: '2026-12-17T00:00:00.000Z',
      }),
    ).rejects.toThrow(/no longer Partial/);
    expect(calls.some((c) => /^\s*(INSERT|UPDATE|DELETE)/.test(c.text))).toBe(
      false,
    );
  });
});

describe('packet29-C rtn.finalize-full-return claim', () => {
  it('lost claim reports raced, writes nothing else', async () => {
    const { database, calls } = makeDatabase((text) => {
      if (/UPDATE "Dispatch"/.test(text)) return [];
      if (/FROM "Dispatch" d/.test(text)) return [{ status: 'RETURNED' }];
      if (/JOIN "OrderStatus"/.test(text)) return [{ name: 'Returned' }];
      return [];
    });
    const repo = new RtnOwningDrizzleRepository(database as never);
    const out = await repo.finalizeFullReturn(TENANT_ID, {
      dispatchId: 'd1',
      expectedDispatchStatus: 'RETURN_PENDING',
      orderId: 'ord1',
      orderStatusName: 'Return Pending',
      consignmentId: 'C1',
      actorEmail: 'a@b.c',
    });
    expect(out).toEqual({
      raced: true,
      dispatchStatus: 'RETURNED',
      orderStatus: 'Returned',
    });
    expect(calls.filter((c) => /INSERT|DELETE/.test(c.text))).toHaveLength(0);
    for (const c of calls) expect(c.params?.[0]).toBe(TENANT_ID);
  });
});
