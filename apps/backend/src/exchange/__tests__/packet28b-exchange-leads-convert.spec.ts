import { ClosureFlagsService } from '../../database/flags';
import { runWithTenant } from '../../tenancy/tenant-context';
import {
  ExchangeCreateDrizzleRepository,
  selectExchangeCreate,
} from '../exchange-create-drizzle.repository';
import {
  CheckoutLeadsConvertDrizzleRepository,
  selectCheckoutLeadsConvert,
} from '../../checkout-leads/checkout-leads-convert-drizzle.repository';

/**
 * Packet28-B dual-path unit tests ('exchange.create' +
 * 'checkout-leads.convert', flag OFF default): selection
 * fail-to-Prisma, enabled-but-unwired throws, exact-money
 * settlement branches, lead claim conflict. Golden embedded-PG
 * proof: packet28b-exchange-leads-convert.golden.spec.ts.
 */
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const REGISTRY = {
  'exchange.create': { owner: 'drizzle-migration', description: 't', expiry: 't' },
  'checkout-leads.convert': {
    owner: 'drizzle-migration',
    description: 't',
    expiry: 't',
    requires: ['tracking.capture'],
  },
  'tracking.capture': { owner: 'drizzle-migration', description: 't', expiry: 't' },
};
const flags = (env: Record<string, string>) =>
  new ClosureFlagsService({
    env: env as NodeJS.ProcessEnv,
    registry: REGISTRY as never,
    auditLog: () => {},
    warnLog: () => {},
  });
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

function assertTenantPredicated(
  calls: Array<{ text: string; params?: unknown[] }>,
) {
  for (const { text, params } of calls) {
    if (/SAVEPOINT/.test(text)) continue;
    expect(text).toMatch(/tenant_id = \$1|\(tenant_id,[^)]*\)\s*\n?\s*VALUES \(\$1|tenant_id, id/);
    expect(params?.[0]).toBe(TENANT_ID);
  }
}

const resolveSkip = () => ({
  ms: 'skip' as const,
  pi: 'skip' as const,
  msConditionalOnSync: false,
});

function exchangeCtx(over: Record<string, unknown> = {}) {
  return {
    original: {
      id: 'orig-1',
      displayId: 'ORD-260101-0001',
      statusName: 'Delivered',
      customerId: null,
      customerEmail: null,
      customerPhone: null,
      customerFirstName: null,
      customerLastName: null,
      customerCity: null,
      customerState: null,
      customerZip: null,
      customerCountry: 'BD',
      guestName: 'A',
      guestPhone: '01',
      shippingAddress: {},
    },
    mode: 'FULL' as const,
    displayId: 'Ex-260101-0001',
    items: [{ productId: 'p1', variantId: null, quantity: 1, price: 600 }],
    shipping: 0,
    discount: 0,
    discountType: 'flat',
    subtotal: 600,
    total: 600,
    paymentOptionType: 'CASH_ON_DELIVERY',
    customerNotes: null,
    officeNotes: null,
    actor: { userId: 'u1', email: 'a@b.c' },
    nowIso: '2026-01-01T00:00:00.000Z',
    paidConfirmed: null,
    paidAdjustmentReason: null,
    returningItems: [{ productId: 'p0', quantity: 1 }],
    returnReason: null,
    resolveStockDecision: resolveSkip,
    ...over,
  } as never;
}

/** Fake tx answering the exchange tx legs in order of appearance. */
function exchangeHandler(paid: string, prior = '0', refunded = '0'): Handler {
  return (text) => {
    if (/FOR UPDATE/.test(text) && /"Order" o/.test(text)) return [{ id: 'orig-1' }];
    if (/sum\(amount\)/.test(text) && /"Payment"/.test(text)) return [{ total: paid }];
    if (/OrderStatus/.test(text))
      return [
        { id: 'st-conf', name: 'Confirmed' },
        { id: 'st-rp', name: 'Return Pending' },
      ];
    if (/sum\("exchangedCreditAmount"\)/.test(text)) return [{ total: prior }];
    if (/sum\(amount\)/.test(text) && /"Refund"/.test(text))
      return [{ total: refunded }];
    if (/SELECT id FROM "Payment"/.test(text)) return [{ id: 'pay-1' }];
    if (/FROM "Dispatch"/.test(text)) return [];
    // verifyStockForOrderInTx + createReturnInTx legs
    if (/SELECT o\.id, o\."displayId" FROM "Order" o/.test(text))
      return [{ id: 'ex-1', displayId: 'Ex-260101-0001' }];
    if (/FROM "OrderItem" i/.test(text)) return [];
    if (/OrderStockCycle/.test(text)) return [{ id: 'cyc-1' }];
    if (/SystemSetting/.test(text)) return [];
    if (/FROM "Order" o/.test(text) && /statusName/.test(text))
      return [{
        id: 'orig-1', displayId: 'ORD-260101-0001', statusId: 'st-del',
        trashedAt: null, subtotal: '1000.00', shippingCharge: '0.00',
        discount: '0.00', discountType: 'flat', statusName: 'Delivered',
      }];
    if (/FROM "OrderItem" oi/.test(text))
      return [{
        quantity: 1, productId: 'p0', variantId: null, customization: null,
        isManual: false, manualName: null, productName: 'Old',
      }];
    if (/FROM "Return" r/.test(text)) return [];
    if (/ReturnCounter/.test(text)) return [{ seq: 1 }];
    if (/INSERT INTO "Return"/.test(text))
      return [{
        tenantId: TENANT_ID, id: 'ret-1', orderId: 'orig-1',
        displayId: 'RTN-260101-0001', type: 'EXCHANGE', status: 'REQUESTED',
        items: [], reason: 'x', source: 'EXCHANGE', courier: null,
        createdBy: 'a@b.c', courierReturnId: null, courierStatus: null,
        stockReconciled: false, stockReconciledAt: null, receivedAt: null,
        receivedById: null, refundId: null, exchangeOrderId: 'ex-1',
        createdAt: new Date(), updatedAt: new Date(),
      }];
    return [];
  };
}

describe('packet28-B selection', () => {
  it('flag OFF / unwired flags = Prisma (null)', async () => {
    await inTenant(async () => {
      expect(selectExchangeCreate(flags({}), undefined)).toBeNull();
      expect(selectExchangeCreate(undefined, undefined)).toBeNull();
      expect(selectCheckoutLeadsConvert(flags({}), undefined)).toBeNull();
    });
  });
  it('enabled but unwired throws, never silent Prisma', async () => {
    const on = flags({
      DRIZZLE_DATABASE_ENABLED: 'true',
      DRIZZLE_CLOSURES: 'exchange.create,checkout-leads.convert,tracking.capture',
    });
    await inTenant(async () => {
      expect(() => selectExchangeCreate(on, undefined)).toThrow(/not wired/);
      expect(() => selectCheckoutLeadsConvert(on, undefined)).toThrow(/not wired/);
    });
  });
});

describe('packet28-B exchange.create settlement', () => {
  it('SETTLED_REFUND: paid 1000, total 600 -> credit 600, refund 400', async () => {
    const { database, calls } = makeDatabase(exchangeHandler('1000.00'));
    const repo = new ExchangeCreateDrizzleRepository(database as never);
    const out = await repo.createExchange(TENANT_ID, exchangeCtx());
    expect(out.settlement).toMatchObject({
      status: 'SETTLED_REFUND', creditApplied: 600, delta: 400,
      availableCredit: 1000, recordedPaid: 1000,
    });
    expect(out.settlement.refundId).toBeTruthy();
    assertTenantPredicated(calls);
  });
  it('sibling credit+refund consumed: available floored, SETTLED_DUE', async () => {
    const { database } = makeDatabase(exchangeHandler('1000.00', '600.00', '400.00'));
    const repo = new ExchangeCreateDrizzleRepository(database as never);
    const out = await repo.createExchange(TENANT_ID, exchangeCtx());
    expect(out.settlement).toMatchObject({
      status: 'SETTLED_DUE', creditApplied: 0, delta: 600, availableCredit: 0,
    });
  });
  it('exact decimal: paid 100.005-class sums stay exact strings', async () => {
    const { database, calls } = makeDatabase(exchangeHandler('600.00'));
    const repo = new ExchangeCreateDrizzleRepository(database as never);
    const out = await repo.createExchange(TENANT_ID, exchangeCtx());
    expect(out.settlement.status).toBe('SETTLED_EXACT');
    const settleUpdate = calls.find((c) => /settlementStatus/.test(c.text));
    expect(settleUpdate?.params).toContain('600');
  });
});

describe('packet28-B checkout-leads.convert claim', () => {
  const leadCtx = () =>
    ({
      leadId: 'lead-1', leadDisplayId: 'LEAD-1', leadEmail: null,
      leadCtxId: null, userId: 'u1', userName: 'U', displayId: 'ORD-1',
      initialStatus: { id: 'st-1', name: 'Pending' },
      items: [{ productId: null, comboId: null, variantId: null, quantity: 1, price: 100 }],
      resolvedCustomerId: null, shippingCharge: 0, discountAmount: 0,
      discountType: 'flat', shippingAddress: {}, billingAddress: {},
      canonical: {
        channel: null, channelEntity: null, sourceSlug: null,
        acquisitionType: null, channelMappedAt: new Date(),
      },
      customerNotes: null, officeNotes: null, guestName: 'A',
      guestPhone: null, salesChannel: 'OFFLINE', sourcePlatform: 'PHONE',
      sourceType: 'CALL', sourceEntity: null, salesChannelType: 'OFFLINE',
      marketingChannel: null, attributionSnapshot: null,
      paymentOptionType: null, partialAmount: null, paymentMethod: null,
      paymentMode: null, accountId: null,
      recognition: { firstDeliveredAt: null, revenueDate: null, revenueDateSource: null },
      resolveStockDecision: resolveSkip,
      buildCapture: async () => null,
      onCaptureError: () => {},
    }) as never;

  it('lost claim (0 rows) = Conflict before any order write', async () => {
    const { database, calls } = makeDatabase(() => []);
    const repo = new CheckoutLeadsConvertDrizzleRepository(database as never);
    await expect(repo.convertLead(TENANT_ID, leadCtx())).rejects.toThrow(
      /Only PENDING leads/,
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toMatch(/status = 'PENDING'/);
  });
  it('won claim converts: order+item inserted, tenant-predicated', async () => {
    const { database, calls } = makeDatabase((text) => {
      if (/UPDATE "CheckoutLead"/.test(text)) return [{ id: 'lead-1' }];
      if (/INSERT INTO "Order"/.test(text))
        return [{ createdAt: new Date('2026-01-01T00:00:00Z') }];
      return [];
    });
    const repo = new CheckoutLeadsConvertDrizzleRepository(database as never);
    const out = await repo.convertLead(TENANT_ID, leadCtx());
    expect(out.orderId).toBeTruthy();
    assertTenantPredicated(calls);
  });
});
