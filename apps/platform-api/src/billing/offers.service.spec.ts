import { OffersService } from './offers.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

function makeService() {
  const coupons: any[] = [];
  const redemptions: any[] = [];
  const invoices: any = {
    'inv-1': {
      id: 'inv-1',
      tenantId: 'tenant-1',
      status: 'OPEN',
      subtotal: 2000,
      discount: 0,
      total: 2000,
      subscription: { planVersion: { planId: 'plan-growth' } },
      tenant: { id: 'tenant-1', slug: 'acme', status: 'PAST_DUE' },
      number: 'INV-1',
      kind: 'SUBSCRIPTION',
      subscriptionId: 'sub-1',
      periodStart: null,
      periodEnd: null,
    },
  };
  const prisma: any = {
    coupon: {
      findUnique: jest.fn(async ({ where }: any) =>
        coupons.find((c) => c.code === where.code) ?? null,
      ),
      findMany: jest.fn(async () => coupons),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `cp-${coupons.length + 1}`, redeemedCount: 0, ...data };
        coupons.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = coupons.find((c) => c.id === where.id);
        if (row) {
          if (data.redeemedCount?.increment) row.redeemedCount += data.redeemedCount.increment;
          else Object.assign(row, data);
        }
        return row ?? { id: where.id };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = coupons.find((c) => c.id === where.id);
        if (!row) return { count: 0 };
        if (data.redeemedCount?.increment) row.redeemedCount += data.redeemedCount.increment;
        else Object.assign(row, data);
        return { count: 1 };
      }),
    },
    couponRedemption: {
      findMany: jest.fn(async ({ where }: any = {}) =>
        redemptions.filter(
          (r) =>
            (where?.couponId === undefined || r.couponId === where.couponId) &&
            (where?.tenantId === undefined || r.tenantId === where.tenantId),
        ),
      ),
      findFirst: jest.fn(async ({ where }: any = {}) =>
        redemptions.find(
          (r) =>
            (where?.couponId === undefined || r.couponId === where.couponId) &&
            (where?.tenantId === undefined || r.tenantId === where.tenantId),
        ) ?? null,
      ),
      findUnique: jest.fn(async ({ where }: any) =>
        redemptions.find(
          (r) =>
            r.couponId === where.couponId_tenantId.couponId &&
            r.tenantId === where.couponId_tenantId.tenantId,
        ) ?? null,
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `red-${redemptions.length + 1}`, ...data };
        redemptions.push(row);
        return row;
      }),
    },
    invoice: {
      findUnique: jest.fn(async ({ where }: any) => invoices[where.id] ?? null),
      findFirst: jest.fn(async ({ where }: any = {}) => invoices[where?.id] ?? null),
      findMany: jest.fn(async ({ where }: any = {}) =>
        Object.values(invoices).filter(
          (i: any) => where?.id === undefined || i.id === where.id,
        ),
      ),
      update: jest.fn(async ({ where, data }: any) => {
        const row = invoices[where.id];
        if (row) Object.assign(row, data);
        return row ?? { id: where.id };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = invoices[where.id];
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    payment: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
    creditNote: { findMany: jest.fn(async () => []), create: jest.fn(async ({ data }: any) => ({ id: 'note-1', ...data })), update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })), updateMany: jest.fn(async () => ({ count: 1 })) },
    invoiceLine: { findMany: jest.fn(async () => []), create: jest.fn(async ({ data }: any) => ({ id: 'line-1', ...data })) },
    auditLog: { create: jest.fn(async ({ data }: any) => ({ id: 'audit-1', ...data })) },
    tenant: {
      findUnique: jest.fn(async ({ where }: any) => ({ id: where.id, slug: 'acme', status: 'PAST_DUE' })),
      findFirst: jest.fn(async ({ where }: any = {}) => ({ id: where?.id ?? 'tenant-1', slug: 'acme', status: 'PAST_DUE' })),
      findMany: jest.fn(async () => [{ id: 'tenant-1', slug: 'acme', status: 'PAST_DUE' }]),
      update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    subscription: {
      findUnique: jest.fn(async () => ({ id: 'sub-1', tenantId: 'tenant-1', status: 'PAST_DUE', planVersionId: 'pv-1' })),
      findFirst: jest.fn(async () => ({ id: 'sub-1', tenantId: 'tenant-1', status: 'PAST_DUE', planVersionId: 'pv-1' })),
      findMany: jest.fn(async () => [{ id: 'sub-1', tenantId: 'tenant-1', status: 'PAST_DUE', planVersionId: 'pv-1' }]),
      update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  };
  const audit: any = { record: jest.fn().mockResolvedValue(undefined) };
  const invoiceService: any = {
    applyDiscount: jest.fn(async (invoiceId: string, discount: number) => {
      const invoice = invoices[invoiceId];
      invoice.discount = discount;
      invoice.total = Number(invoice.subtotal) - discount;
      return invoice;
    }),
    settleInvoice: jest.fn(async (_tx: any, invoiceId: string) => {
      const invoice = invoices[invoiceId];
      const status = Number(invoice.total) <= 0 ? 'PAID' : 'OPEN';
      invoice.status = status;
      return { status, total: Number(invoice.total), remaining: Math.max(0, Number(invoice.total)) };
    }),
  };
  const billing: any = {
    applyPaidInvoiceEffects: jest.fn(async () => ({
      purchaseApplied: null,
      extended: { currentPeriodStart: new Date(), currentPeriodEnd: new Date() },
      reactivated: true,
    })),
  };
  return {
    prisma,
    audit,
    invoiceService,
    coupons,
    redemptions,
    billing,
    service: withActor(new OffersService(audit as any, invoiceService as any, billing as any, attachSqlFake(prisma, audit) as any, { getTax: () => ({ ratePercent: 0, label: 'VAT', inclusive: false }), getSaasSmtp: () => null, getSaasSms: () => null } as any)),
  };
}

describe('OffersService (F3)', () => {
  it('creates a coupon code offer', async () => {
    const { service, coupons } = makeService();
    const offer = await service.createOffer(
      { kind: 'coupon', code: 'welcome10', type: 'PERCENT', value: 10 },
      'op-1',
    );
    expect(offer.code).toBe('WELCOME10');
    expect(offer.duration).toBe('ONCE');
    expect(coupons).toHaveLength(1);
  });

  it('creates a flat discount campaign (FIXED, time-limited)', async () => {
    const { service } = makeService();
    const offer = await service.createOffer({
      kind: 'flat_campaign',
      code: 'FLAT500',
      type: 'FIXED',
      value: 500,
      expiresAt: new Date(Date.now() + 7 * 86_400_000),
      planIds: ['plan-growth'],
    });
    expect(offer.type).toBe('FIXED');
    expect(Number(offer.value)).toBe(500);
    expect(offer.expiresAt).not.toBeNull();
  });

  it('a flat campaign without an expiry is rejected', async () => {
    const { service } = makeService();
    await expect(
      service.createOffer({ kind: 'flat_campaign', code: 'FLAT500', type: 'FIXED', value: 500 }),
    ).rejects.toThrow('needs an expiry date');
  });

  it('creates a free-months offer as a 100% MONTHS coupon', async () => {
    const { service } = makeService();
    const offer = await service.createOffer({
      kind: 'free_months',
      code: 'FREEMONTH',
      type: 'PERCENT',
      value: 100,
      durationMonths: 2,
    });
    expect(offer.duration).toBe('MONTHS');
    expect(offer.durationMonths).toBe(2);
  });

  it('a free-months offer must be 100% with a month count', async () => {
    const { service } = makeService();
    await expect(
      service.createOffer({ kind: 'free_months', code: 'X', type: 'PERCENT', value: 50, durationMonths: 1 }),
    ).rejects.toThrow('100% PERCENT coupon');
    await expect(
      service.createOffer({ kind: 'free_months', code: 'X', type: 'PERCENT', value: 100 }),
    ).rejects.toThrow('durationMonths between 1 and 120');
  });

  it('duplicate codes are a 409', async () => {
    const { service } = makeService();
    await service.createOffer({ kind: 'coupon', code: 'DUP', type: 'FIXED', value: 100 });
    await expect(
      service.createOffer({ kind: 'coupon', code: 'dup', type: 'FIXED', value: 100 }),
    ).rejects.toThrow('already exists');
  });

  it('redeems a percent offer against an open invoice', async () => {
    const { service, redemptions } = makeService();
    await service.createOffer({ kind: 'coupon', code: 'SAVE10', type: 'PERCENT', value: 10 });
    const result = await service.applyToInvoice('inv-1', 'save10', 'op-1');
    expect(result.discount).toBe(200);
    expect(Number(result.invoice.total)).toBe(1800);
    expect(redemptions).toHaveLength(1);
  });

  it('a fixed offer caps at the subtotal, and a second redemption is a 409', async () => {
    const { service } = makeService();
    await service.createOffer({ kind: 'coupon', code: 'BIG', type: 'FIXED', value: 99999 });
    const result = await service.applyToInvoice('inv-1', 'BIG');
    expect(result.discount).toBe(2000);
    await expect(service.applyToInvoice('inv-1', 'BIG')).rejects.toThrow(
      'already redeemed',
    );
  });

  it('expired, inactive and plan-mismatched offers are rejected', async () => {
    const { service, coupons } = makeService();
    await service.createOffer({
      kind: 'promo',
      code: 'PLANONLY',
      type: 'FIXED',
      value: 100,
      expiresAt: new Date(Date.now() + 86_400_000),
      planIds: ['plan-scale'],
    });
    await expect(service.applyToInvoice('inv-1', 'PLANONLY')).rejects.toThrow(
      'does not apply to this plan',
    );
    await expect(service.applyToInvoice('inv-1', 'NOPE')).rejects.toThrow(
      'Coupon code not found',
    );
    // Expired: move the stored row's expiry into the past.
    coupons[0].expiresAt = new Date(Date.now() - 1000);
    coupons[0].planIds = [];
    await expect(service.applyToInvoice('inv-1', 'PLANONLY')).rejects.toThrow(
      'has expired',
    );
    // Inactive.
    coupons[0].expiresAt = new Date(Date.now() + 86_400_000);
    coupons[0].isActive = false;
    await expect(service.applyToInvoice('inv-1', 'PLANONLY')).rejects.toThrow(
      'not active',
    );
  });

  it('a 100% coupon settles the invoice PAID and activates (zero-total)', async () => {
    const { service, billing, audit } = makeService();
    await service.createOffer({ kind: 'coupon', code: 'FREE100', type: 'PERCENT', value: 100 });
    const result = await service.applyToInvoice('inv-1', 'free100', undefined, 'tenant-1');
    expect(result.discount).toBe(2000);
    expect(result.invoiceStatus).toBe('PAID');
    expect(result.activated).toBe(true);
    // Paid effects now run in-tx (whole-op), not via collaborator.
    expect(billing.applyPaidInvoiceEffects).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.offer.redeemed',
        after: expect.objectContaining({ zeroTotalActivated: true }),
      }),
    );
  });

  it('tenant-scoped redemption refuses another tenant invoice', async () => {
    const { service } = makeService();
    await service.createOffer({ kind: 'coupon', code: 'SAVE10', type: 'PERCENT', value: 10 });
    await expect(
      service.applyToInvoice('inv-1', 'SAVE10', undefined, 'other-tenant'),
    ).rejects.toThrow('Invoice not found');
  });

  it('validateCoupon rejects expired codes but honours filed ones when asked', async () => {
    const { service, coupons } = makeService();
    await service.createOffer({
      kind: 'promo',
      code: 'OLD10',
      type: 'PERCENT',
      value: 10,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    coupons[0].expiresAt = new Date(Date.now() - 1000);
    await expect(service.validateCoupon('OLD10', 'tenant-1')).rejects.toThrow(
      'has expired',
    );
    const honoured = await service.validateCoupon('OLD10', 'tenant-1', null, {
      allowExpired: true,
    });
    expect(honoured.code).toBe('OLD10');
  });

  it('standalone recordRedemption (tx=null, packet45-E): Prisma tx + audit once, exact discount', async () => {
    const { service, coupons, redemptions, audit } = makeService();
    const offer = await service.createOffer({
      kind: 'coupon',
      code: 'RENEW10',
      type: 'PERCENT',
      value: 10,
    });
    audit.record.mockClear();
    await service.recordRedemption(null, offer.id, 'tenant-1', 'inv-1', {
      identity: { systemJob: 'billing-renewal-invoices' },
      audit: { code: 'RENEW10', discount: 900.105, invoiceStatus: 'OPEN' },
    });
    expect(redemptions).toHaveLength(1);
    expect(coupons[0].redeemedCount).toBe(1);
    // Exact bignumber HALF_UP once: 900.105 -> 900.11 in audit.
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith({
      actorId: null,
      before: undefined,
      tenantId: 'tenant-1',
      action: 'billing.offer.redeemed',
      entity: 'Coupon',
      entityId: offer.id,
      after: {
        code: 'RENEW10',
        invoiceId: 'inv-1',
        discount: 900.11,
        invoiceStatus: 'OPEN',
      },
    });
  });
});
