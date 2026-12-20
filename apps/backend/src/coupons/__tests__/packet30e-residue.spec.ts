import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import { CouponsService } from '../coupons.service';
import { CheckoutLeadsDrizzleRepository } from '../../checkout-leads/checkout-leads-drizzle.repository';

/**
 * Packet30-E unit: proposed keys 'coupons.validate-apply' +
 * 'checkout-leads.lead-create' (flag OFF; injected registry).
 * Off = Prisma fallback untouched db; on = whole-tx Drizzle.
 * Golden embedded-PG proof: packet30e-residue.golden.spec.ts.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'coupons.validate-apply': { owner: 'd', description: 't', expiry: 't' },
};
const rawCoupon = {
  tenantId: TENANT_ID, id: 'cpn-1', code: 'EID10', type: 'percentage',
  value: '10.50', minOrderValue: '500.25', maxUses: 10, usedCount: 0,
  maxUsesPerCustomer: 1, percentageCap: '99.99', startsAt: null,
  expiresAt: null, isActive: true,
  createdAt: new Date(), updatedAt: new Date(),
};
function makeDb(handler: (t: string, p?: unknown[]) => Record<string, unknown>[]) {
  const calls: { text: string; params?: unknown[] }[] = [];
  const query = jest.fn(async (text: string, params?: unknown[]) => {
    calls.push({ text, params });
    return handler(text, params);
  });
  const withTenant = jest.fn(async (_t: string, fn: never) =>
    (fn as (tx: { query: typeof query }) => Promise<unknown>)({ query }),
  );
  return { database: { withTenant }, withTenant, calls };
}
const inTenant = <T>(fn: () => Promise<T>) =>
  runWithTenant({ tenantId: TENANT_ID, slug: 'test' }, fn);
function flags(on: boolean) {
  return new ClosureFlagsService({
    env: (on
      ? { DRIZZLE_DATABASE_ENABLED: 'true', DRIZZLE_CLOSURES: 'coupons.validate-apply' }
      : {}) as NodeJS.ProcessEnv,
    registry: REGISTRY as never, auditLog: () => {}, warnLog: () => {},
  });
}

describe('packet30e coupons.validate-apply', () => {
  it('off: validate stays Prisma, db untouched', async () => {
    const prisma = {
      coupon: { findFirst: jest.fn().mockResolvedValue(null) },
      couponUsage: { count: jest.fn() }, $transaction: jest.fn(),
    };
    const { database, withTenant } = makeDb(() => []);
    const svc = new CouponsService(prisma as never, undefined, database as never, flags(false));
    await expect(inTenant(() => svc.validate('EID10'))).resolves.toEqual({
      valid: false, message: 'Coupon not found',
    });
    expect(withTenant).not.toHaveBeenCalled();
  });

  it('on: validate exact Decimal; apply locks, increments, exact discount text', async () => {
    const prisma = {
      coupon: { findFirst: jest.fn() },
      couponUsage: { count: jest.fn() }, $transaction: jest.fn(),
    };
    const { database, calls } = makeDb((text) =>
      text.includes('count(*)') ? [{ total: '0' }] : [rawCoupon],
    );
    const svc = new CouponsService(prisma as never, undefined, database as never, flags(true));
    const v = await inTenant(() => svc.validate('EID10', undefined, '01700000000'));
    expect(v.valid).toBe(true);
    if (v.valid) expect(v.coupon.value.toString()).toBe('10.5');
    const applied = await inTenant(() =>
      svc.apply('EID10', 'ord-1', undefined, 10.5, '01700000000'),
    );
    expect(applied).toEqual({ success: true, discount: 10.5 });
    expect(calls.some((c) => c.text.includes('FOR UPDATE'))).toBe(true);
    const insert = calls.find((c) => c.text.includes('INSERT INTO "CouponUsage"'));
    expect(insert?.text).toContain('$6::numeric');
    expect(insert?.params?.[5]).toBe('10.5');
    expect(insert?.params?.[4]).toMatch(/^guest:/);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('packet30e lead-create repository shape', () => {
  const leadRow = {
    tenantId: TENANT_ID, id: 'lead-1', displayId: 'LEAD-261217-0001',
    phone: null, name: null, email: null, address: null, items: null,
    payload: null, paymentMethod: null, status: 'PENDING',
    fingerprint: 'fp', ctxId: null, occurrences: 1,
    firstSeenAt: new Date(), lastSeenAt: new Date(), assignedToId: null,
    assignedById: null, assignedAt: null, convertedAt: null,
    convertedById: null, convertedOrderId: null,
    createdAt: new Date(), updatedAt: new Date(),
  };
  it('miss: advisory lock -> counter upsert -> insert, one tx', async () => {
    const { database, calls, withTenant } = makeDb((text) =>
      text.includes('pg_advisory') ? []
        : text.includes('OrderCounter') ? [{ seq: 1 }]
          : text.includes('INSERT INTO "CheckoutLead"') ? [leadRow] : [],
    );
    const repo = new CheckoutLeadsDrizzleRepository(database as never);
    const out = await repo.createLeadAtomic(TENANT_ID, {
      fingerprint: 'fp', counterDateKey: 'LEAD-261217',
      mergePayload: () => undefined,
    });
    expect(out.created).toBe(true);
    expect(out.lead.displayId).toBe('LEAD-261217-0001');
    expect(withTenant).toHaveBeenCalledTimes(1);
    expect(calls[0].text).toContain('pg_advisory_xact_lock');
    expect(calls.some((c) => c.text.includes('ON CONFLICT (tenant_id, date, family)'))).toBe(true);
  });
});
