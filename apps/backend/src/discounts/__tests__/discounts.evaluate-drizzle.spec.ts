import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { DiscountsService } from '../discounts.service';

/**
 * Packet25-A dual-path tests: 'discounts.evaluate' SQL InTx leaf.
 * Standalone public-cart evaluate flips under the flag; a caller
 * Prisma tx client (order creation) stays Prisma even flag-ON
 * (never split pools); evaluateForCartDrizzle joins a caller
 * TenantTx with tenant-predicated deterministic cap lock.
 * Packet26-A: exact-money engine — InTx amounts are fixed-2dp
 * STRINGS, standalone keeps number shape with pinned divergence
 * (50% of 4.27 -> 2.14 exact vs 2.13 Prisma float).
 * Golden embedded-PG proof: packet25a + packet26a goldens.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'discounts.reads': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'discounts.writes': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'discounts.evaluate': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const ruleRow = {
  id: 'd1', title: 'Campaign', scope: 'SITEWIDE', categoryIds: [],
  productIds: [], variantIds: [], type: 'percentage', value: '10.00',
  minOrderAmount: null, minQuantity: null, excludeSaleItems: false,
  maxDiscountAmount: null, combineWithCoupon: true, maxUses: 5,
  maxUsesPerCustomer: 2, firstOrderOnly: true, priority: 0,
  startsAt: null, endsAt: null, isActive: true,
};
function makeFlags(env: Record<string, string>) {
  return new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv, registry: REGISTRY as never,
    auditLog: () => {}, warnLog: () => {},
  });
}
const enabled = () => makeFlags({
  DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'discounts.evaluate',
});
type Handler = (text: string, params?: unknown[]) => Record<string, unknown>[];
const happy: Handler = (text) =>
  text.includes('FROM "Discount" d WHERE') && text.includes('isActive')
    ? [ruleRow]
    : text.includes('count(*)') && text.includes('"DiscountApplication"')
      ? [{ discountId: 'd1', n: '1' }]
      : text.includes('count(*)')
        ? [{ n: '0' }]
        : [];
function makeDatabase(handler: Handler = happy) {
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
  return { database: { withTenant }, withTenant, calls, options, query };
}
function makePrisma() {
  return {
    discount: {
      findMany: jest.fn().mockResolvedValue([
        { ...ruleRow, value: 10 },
      ]),
    },
    category: { findMany: jest.fn().mockResolvedValue([]) },
    productCategory: { findMany: jest.fn().mockResolvedValue([]) },
    product: { findMany: jest.fn().mockResolvedValue([]) },
    productVariant: { findMany: jest.fn().mockResolvedValue([]) },
    discountApplication: { groupBy: jest.fn().mockResolvedValue([]) },
    order: { count: jest.fn().mockResolvedValue(0) },
    $queryRawUnsafe: jest.fn().mockResolvedValue([]),
  };
}
const makeService = (prisma: unknown, database: unknown, flags: ClosureFlagsService) =>
  new DiscountsService(
    prisma as never,
    { canUse: () => true } as never,
    database as never,
    flags,
  );
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
const cart = { items: [{ productId: 'p1', quantity: 2, unitPrice: 100 }] };

describe('packet25-A discounts.evaluate leaf', () => {
  it('flag OFF: standalone evaluate stays Prisma, db untouched', async () => {
    const prisma = makePrisma();
    const { database, withTenant } = makeDatabase();
    const svc = makeService(prisma, database, makeFlags({}));
    const res = await inTenant(() => svc.evaluateForCart(cart as never));
    expect(res.autoDiscount).toBe(20);
    expect(prisma.discount.findMany).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('flag ON standalone: one money tx, tenant-predicated SQL, Prisma untouched', async () => {
    const prisma = makePrisma();
    const { database, calls, options } = makeDatabase();
    const svc = makeService(prisma, database, enabled());
    const res = await inTenant(() => svc.evaluateForCart(cart as never));
    expect(res).toEqual({
      subtotal: 200, autoDiscount: 20,
      lines: [{ productId: 'p1', discountId: 'd1', discountTitle: 'Campaign', amount: 20 }],
      byDiscount: [{ discountId: 'd1', discountTitle: 'Campaign', amount: 20 }],
      skipped: [],
    });
    expect(options[0]).toEqual({ accessMode: 'read-write', operationClass: 'money' });
    expect(prisma.discount.findMany).not.toHaveBeenCalled();
    for (const c of calls) {
      expect(c.text).toContain('tenant_id = $1');
      expect(c.params?.[0]).toBe(TENANT_ID);
    }
    // public path: no customerKey => no FOR UPDATE lock (Prisma parity)
    expect(calls.some((c) => c.text.includes('FOR UPDATE'))).toBe(false);
  });

  it('flag ON + caller Prisma tx client: pinned Prisma, never splits pools', async () => {
    const prisma = makePrisma();
    const txClient = makePrisma();
    const { database, withTenant } = makeDatabase();
    const svc = makeService(prisma, database, enabled());
    const res = await inTenant(() =>
      svc.evaluateForCart(cart as never, txClient, new Date(), {
        customerKey: { userId: 'u1' },
      }),
    );
    expect(res.autoDiscount).toBe(20);
    expect(txClient.$queryRawUnsafe).toHaveBeenCalled();
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('InTx leaf: tenant-predicated ORDER BY id FOR UPDATE lock + gated counts', async () => {
    const prisma = makePrisma();
    const { database, calls, query } = makeDatabase();
    const svc = makeService(prisma, database, enabled());
    const res = await svc.evaluateForCartDrizzle(
      { query }, TENANT_ID, cart as never, new Date(),
      { customerKey: { userId: 'u1', phone: '+8801' } },
    );
    expect(res).toEqual({
      subtotal: '200.00', autoDiscount: '20.00',
      lines: [{ productId: 'p1', discountId: 'd1', discountTitle: 'Campaign', amount: '20.00' }],
      byDiscount: [{ discountId: 'd1', discountTitle: 'Campaign', amount: '20.00' }],
      skipped: [],
    });
    const lock = calls.find((c) => c.text.includes('FOR UPDATE'));
    expect(lock?.text).toContain('d.tenant_id = $1');
    expect(lock?.text).toContain('ORDER BY d.id FOR UPDATE');
    expect(lock?.params).toEqual([TENANT_ID, ['d1']]);
    const perCustomer = calls.find((c) => c.text.includes('JOIN "Order"'));
    expect(perCustomer?.text).toContain('o.tenant_id = $1');
    expect(perCustomer?.text).toContain('da.tenant_id = $1');
    expect(perCustomer?.params).toEqual([TENANT_ID, ['d1'], 'u1', '+8801']);
    const firstOrder = calls.find((c) => c.text.includes('"trashedAt" IS NULL'));
    expect(firstOrder?.text).toContain('o.tenant_id = $1');
  });

  it('InTx leaf: cap reached drops rule with service-skipped reason', async () => {
    const { database, query } = makeDatabase((text) =>
      text.includes('isActive')
        ? [ruleRow]
        : text.includes('"DiscountApplication"')
          ? [{ discountId: 'd1', n: '5' }]
          : happy(text),
    );
    const svc = makeService(makePrisma(), database, enabled());
    const res = await svc.evaluateForCartDrizzle(
      { query }, TENANT_ID, cart as never, new Date(),
      { customerKey: { userId: 'u1' } },
    );
    expect(res.autoDiscount).toBe('0.00');
    expect(res.skipped).toEqual([
      { discountId: 'd1', discountTitle: 'Campaign', reason: 'usage-cap-reached' },
    ]);
  });

  it('flag ON but DatabaseService unwired: throws, no silent Prisma fallback', async () => {
    const svc = new DiscountsService(
      makePrisma() as never,
      { canUse: () => true } as never,
      undefined,
      enabled(),
    );
    await expect(inTenant(() => svc.evaluateForCart(cart as never))).rejects.toThrow(
      'discounts.evaluate" is enabled but DatabaseService is not wired',
    );
  });
  it('packet26 pinned divergence: 50% of 4.27 standalone 2.14 (number) vs Prisma 2.13', async () => {
    const half = { ...ruleRow, value: '50.00', maxUses: null, maxUsesPerCustomer: null, firstOrderOnly: false };
    const { database } = makeDatabase((text) =>
      text.includes('isActive') ? [half] : []);
    const svc = makeService(makePrisma(), database, enabled());
    const res = await inTenant(() =>
      svc.evaluateForCart({ items: [{ productId: 'p1', quantity: 1, unitPrice: 4.27 }] } as never));
    expect(res.autoDiscount).toBe(2.14);
    expect(res.subtotal).toBe(4.27);
  });

  it('packet26 InTx exact strings: string unitPrice in, 2.14 out; non-finite rejected', async () => {
    const half = { ...ruleRow, value: '50.00', maxUses: null, maxUsesPerCustomer: null, firstOrderOnly: false };
    const { database, query } = makeDatabase((text) =>
      text.includes('isActive') ? [half] : []);
    const svc = makeService(makePrisma(), database, enabled());
    const res = await svc.evaluateForCartDrizzle(
      { query }, TENANT_ID,
      { items: [{ productId: 'p1', quantity: 1, unitPrice: '4.27' }] },
      new Date(), { customerKey: { userId: 'u1' } },
    );
    expect(res.autoDiscount).toBe('2.14');
    expect(res.byDiscount[0].amount).toBe('2.14');
    await expect(svc.evaluateForCartDrizzle(
      { query }, TENANT_ID,
      { items: [{ productId: 'p1', quantity: 1, unitPrice: Number.NaN }] },
    )).rejects.toThrow('non-finite');
  });
});
