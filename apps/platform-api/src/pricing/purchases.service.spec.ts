import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PurchasesService } from './purchases.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const PLAN_VERSION = {
  id: 'v1',
  price: 1000,
  currency: 'BDT',
  pricing: {
    pricingVersion: 1,
    baseFee: { amount: 1000, currency: 'BDT' },
    billingCycle: 'MONTHLY',
    oneTimeFees: [
      {
        key: 'extra-products',
        label: 'Extra products pack',
        amount: 500,
        effect: {
          type: 'limit_increase',
          limits: { products: 200 },
        },
      },
      {
        key: 'lifetime-pro',
        label: 'Lifetime pro rate',
        amount: 20000,
        effect: { type: 'rate_tier', perOrderRate: 1.5 },
      },
    ],
  },
};

function makeService() {
  const prisma: any = {
    tenant: {
      findUnique: jest.fn(),
    },
    tenantPurchase: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(),
      create: jest.fn(async ({ data }: any) => ({ ...data })),
      update: jest.fn(async ({ data }: any) => ({ ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    invoice: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async ({ data }: any) => ({ ...data })),
      update: jest.fn(async ({ data }: any) => ({ ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    invoiceLine: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async ({ data }: any) => ({ ...data })),
    },
    creditNote: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(async ({ data }: any) => ({ ...data })),
      update: jest.fn(async ({ data }: any) => ({ ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    payment: { findMany: jest.fn().mockResolvedValue([]) },
    platformSetting: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null) },
    subscription: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'sub-1',
        planVersion: { limits: { products: 100 } },
      }),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
    },
    tenantLimitOverride: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }: any) => ({ ...data })),
      update: jest.fn(async ({ data }: any) => ({ ...data })),
      upsert: jest.fn(async ({ create }: any) => ({ ...create })),
    },
  };
  // The cancel path runs inside $transaction; hand the callback the same
  // mock prisma so the inner calls land on the mocks above.
  prisma.$transaction = jest.fn((fn: (tx: any) => unknown) => fn(prisma));
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const invoiceService = { createInvoice: jest.fn() };
  const billing = {
    applyOneTimePurchaseEffect: jest
      .fn()
      .mockResolvedValue({ id: 'pur-1', type: 'LIMIT_INCREASE' }),
  };
  const refresh = { pushRefresh: jest.fn().mockResolvedValue({ ok: true }) };
  const service = withActor(new PurchasesService(audit as any, invoiceService as any, billing as any, refresh as any, attachSqlFake(prisma, audit) as any));
  return { service, prisma, invoiceService, audit, billing, refresh };
}

function tenantWithPlan() {
  return {
    id: 'tenant-1',
    slug: 'acme',
    subscription: { id: 'sub-1', planVersion: PLAN_VERSION },
  };
}

describe('PurchasesService.createPurchase', () => {
  it('creates a PENDING purchase and a ONE_TIME invoice from a plan fee', async () => {
    const { service, prisma, invoiceService, audit } = makeService();
    prisma.tenant.findUnique.mockResolvedValue(tenantWithPlan());
    prisma.tenantPurchase.create.mockResolvedValue({
      id: 'pur-1',
      feeKey: 'extra-products',
      status: 'PENDING',
    });
    invoiceService.createInvoice.mockResolvedValue({
      id: 'inv-1',
      number: 'INV-1',
      total: 500,
      status: 'OPEN',
      paidAt: null,
    });
    prisma.tenantPurchase.update.mockResolvedValue({
      id: 'pur-1',
      feeKey: 'extra-products',
      status: 'PENDING',
      invoice: { id: 'inv-1', number: 'INV-1', status: 'OPEN', total: 500 },
    });

    const result = await service.createPurchase(
      'tenant-1',
      { feeKey: 'extra-products' },
      'admin-1',
    );

    expect(prisma.tenantPurchase.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: 'tenant-1',
        subscriptionId: 'sub-1',
        feeKey: 'extra-products',
        label: 'Extra products pack',
        status: 'PENDING',
        type: 'LIMIT_INCREASE',
      }),
    });
    expect(prisma.invoice.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: 'tenant-1',
        subscriptionId: 'sub-1',
        kind: 'ONE_TIME',
        metadata: expect.objectContaining({
          feeKey: 'extra-products',
          effectType: 'limit_increase',
        }),
      }),
    });
    expect(prisma.invoiceLine.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        description: 'One-time purchase — Extra products pack',
        quantity: 1,
        unitPrice: 500,
      }),
    });
    expect(prisma.tenantPurchase.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ invoiceId: expect.any(String) }),
      }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'tenant.purchase.create' }),
    );
    expect(Number(result.invoice?.total)).toBe(500);
  });

  it('applies the effect immediately when open credit settles the invoice PAID at creation', async () => {
    const { service, prisma, invoiceService, billing, refresh } =
      makeService();
    prisma.tenant.findUnique.mockResolvedValue(tenantWithPlan());
    prisma.tenantPurchase.create.mockResolvedValue({
      id: 'pur-1',
      feeKey: 'extra-products',
      status: 'PENDING',
    });
    prisma.creditNote.findMany.mockResolvedValue([
      {
        id: 'cn-1', tenantId: 'tenant-1', amount: '500.00',
        currency: 'BDT', appliedInvoiceId: null, createdAt: new Date(),
      },
    ]);
    prisma.tenantPurchase.update.mockResolvedValue({
      id: 'pur-1',
      feeKey: 'extra-products',
      status: 'PENDING',
      invoice: { id: 'inv-1', number: 'INV-1', status: 'PAID', total: 500 },
    });

    const result: any = await service.createPurchase(
      'tenant-1',
      { feeKey: 'extra-products' },
      'admin-1',
    );

    expect(result.invoice.status).toBe('PAID');
    expect(prisma.tenantLimitOverride.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ key: 'products', value: 300 }),
      }),
    );
    expect(result.status).toBe('APPLIED');
    expect(refresh.pushRefresh).toHaveBeenCalledWith('acme');
  });

  it('does not apply the effect while the invoice is OPEN', async () => {
    const { service, prisma, invoiceService, billing, refresh } =
      makeService();
    prisma.tenant.findUnique.mockResolvedValue(tenantWithPlan());
    prisma.tenantPurchase.create.mockResolvedValue({
      id: 'pur-1',
      status: 'PENDING',
    });
    invoiceService.createInvoice.mockResolvedValue({
      id: 'inv-1',
      number: 'INV-1',
      total: 500,
      status: 'OPEN',
    });
    prisma.tenantPurchase.update.mockResolvedValue({
      id: 'pur-1',
      status: 'PENDING',
      invoice: { id: 'inv-1', status: 'OPEN', total: 500 },
    });

    const result: any = await service.createPurchase(
      'tenant-1',
      { feeKey: 'extra-products' },
      'admin-1',
    );

    expect(billing.applyOneTimePurchaseEffect).not.toHaveBeenCalled();
    expect(result.status).toBe('PENDING');
    expect(refresh.pushRefresh).not.toHaveBeenCalled();
  });

  it('creates an ad-hoc purchase from a custom fee', async () => {
    const { service, prisma, invoiceService } = makeService();
    prisma.tenant.findUnique.mockResolvedValue(tenantWithPlan());
    prisma.tenantPurchase.create.mockResolvedValue({
      id: 'pur-2',
      feeKey: 'custom-xyz',
      status: 'PENDING',
    });
    invoiceService.createInvoice.mockResolvedValue({
      id: 'inv-2',
      number: 'INV-2',
      total: 3000,
      status: 'OPEN',
    });
    prisma.tenantPurchase.update.mockResolvedValue({
      id: 'pur-2',
      invoice: { id: 'inv-2', total: 3000 },
    });

    await service.createPurchase(
      'tenant-1',
      {
        custom: {
          label: 'One-off onboarding',
          amount: 3000,
          effect: { type: 'setup' },
        },
      },
      'admin-1',
    );

    expect(prisma.tenantPurchase.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'SETUP_FEE',
        label: 'One-off onboarding',
        amount: 3000,
      }),
    });
    expect(prisma.invoiceLine.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        description: 'One-time purchase — One-off onboarding',
        quantity: 1,
        unitPrice: 3000,
      }),
    });
  });

  it('rejects a custom rate_tier with an invalid rate', async () => {
    const { service, prisma } = makeService();
    prisma.tenant.findUnique.mockResolvedValue(tenantWithPlan());

    await expect(
      service.createPurchase(
        'tenant-1',
        {
          custom: {
            label: 'Bad rate',
            amount: 100,
            effect: { type: 'rate_tier', perOrderRate: -1 },
          },
        },
        'admin-1',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a feeKey that is not on the current plan version', async () => {
    const { service, prisma } = makeService();
    prisma.tenant.findUnique.mockResolvedValue(tenantWithPlan());

    await expect(
      service.createPurchase('tenant-1', { feeKey: 'no-such-fee' }, 'admin-1'),
    ).rejects.toThrow('No one-time fee "no-such-fee"');
  });

  it('rejects feeKey and custom together', async () => {
    const { service, prisma } = makeService();
    prisma.tenant.findUnique.mockResolvedValue(tenantWithPlan());

    await expect(
      service.createPurchase(
        'tenant-1',
        {
          feeKey: 'extra-products',
          custom: { label: 'X', amount: 1, effect: { type: 'setup' } },
        },
        'admin-1',
      ),
    ).rejects.toThrow('Provide exactly one of feeKey or custom');
  });

  it('rejects a purchase for an unknown tenant', async () => {
    const { service, prisma } = makeService();
    prisma.tenant.findUnique.mockResolvedValue(null);

    await expect(
      service.createPurchase('tenant-1', { feeKey: 'extra-products' }, 'admin-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('allows a custom purchase without a subscription (subscriptionId null)', async () => {
    const { service, prisma, invoiceService } = makeService();
    prisma.tenant.findUnique.mockResolvedValue({
      id: 'tenant-1',
      subscription: null,
    });
    prisma.tenantPurchase.create.mockResolvedValue({
      id: 'pur-3',
      status: 'PENDING',
    });
    invoiceService.createInvoice.mockResolvedValue({
      id: 'inv-3',
      number: 'INV-3',
      total: 100,
      status: 'OPEN',
    });
    prisma.tenantPurchase.update.mockResolvedValue({
      id: 'pur-3',
      invoice: { id: 'inv-3', total: 100 },
    });

    await service.createPurchase(
      'tenant-1',
      {
        custom: {
          label: 'Setup',
          amount: 100,
          effect: { type: 'setup' },
        },
      },
      'admin-1',
    );

    expect(prisma.tenantPurchase.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ subscriptionId: null }),
    });
    expect(prisma.invoice.create.mock.calls[0][0].data.subscriptionId).toBeNull();
  });
});

describe('PurchasesService.cancelPurchase', () => {
  it('voids the OPEN invoice and marks the purchase CANCELLED', async () => {
    const { service, prisma, audit } = makeService();
    prisma.tenantPurchase.findUnique.mockResolvedValue({
      id: 'pur-1', tenantId: 'tenant-1', subscriptionId: 'sub-1',
      type: 'LIMIT_INCREASE', feeKey: 'extra-products', label: 'Extra',
      amount: '500.00', currency: 'BDT', effect: { type: 'limit_increase' },
      status: 'PENDING', invoiceId: 'inv-1', createdBy: 'admin-1',
      appliedAt: null, createdAt: new Date(), updatedAt: new Date(),
      invoice: { id: 'inv-1', status: 'OPEN', number: 'INV-1' },
    });
    prisma.invoice.findUnique.mockResolvedValue({ id: 'inv-1', status: 'OPEN', number: 'INV-1' });
    prisma.tenantPurchase.update.mockResolvedValue({
      id: 'pur-1',
      status: 'CANCELLED',
    });

    const result = await service.cancelPurchase('tenant-1', 'pur-1', 'admin-1');

    expect(prisma.invoice.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'inv-1' }),
        data: expect.objectContaining({ status: 'VOID' }),
      }),
    );
    expect(prisma.tenantPurchase.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'pur-1' }),
        data: expect.objectContaining({ status: 'CANCELLED' }),
      }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'tenant.purchase.cancel' }),
    );
    expect(result.status).toBe('CANCELLED');
  });

  it('refuses to cancel a non-PENDING purchase', async () => {
    const { service, prisma } = makeService();
    prisma.tenantPurchase.findUnique.mockResolvedValue({
      id: 'pur-1', tenantId: 'tenant-1', subscriptionId: 'sub-1',
      type: 'LIMIT_INCREASE', feeKey: 'extra-products', label: 'Extra',
      amount: '500.00', currency: 'BDT', effect: { type: 'limit_increase' },
      status: 'APPLIED', invoiceId: 'inv-1', createdBy: 'admin-1',
      appliedAt: null, createdAt: new Date(), updatedAt: new Date(),
      invoice: { id: 'inv-1', status: 'PAID', number: 'INV-1' },
    });
    prisma.invoice.findUnique.mockResolvedValue({ id: 'inv-1', status: 'PAID', number: 'INV-1' });

    await expect(
      service.cancelPurchase('tenant-1', 'pur-1', 'admin-1'),
    ).rejects.toThrow('Only a PENDING purchase can be cancelled');
  });

  it('refuses to cancel when the invoice is no longer OPEN', async () => {
    const { service, prisma } = makeService();
    prisma.tenantPurchase.findUnique.mockResolvedValue({
      id: 'pur-1', tenantId: 'tenant-1', subscriptionId: 'sub-1',
      type: 'LIMIT_INCREASE', feeKey: 'extra-products', label: 'Extra',
      amount: '500.00', currency: 'BDT', effect: { type: 'limit_increase' },
      status: 'PENDING', invoiceId: 'inv-1', createdBy: 'admin-1',
      appliedAt: null, createdAt: new Date(), updatedAt: new Date(),
      invoice: { id: 'inv-1', status: 'PAID', number: 'INV-1' },
    });
    prisma.invoice.findUnique.mockResolvedValue({ id: 'inv-1', status: 'PAID', number: 'INV-1' });

    await expect(
      service.cancelPurchase('tenant-1', 'pur-1', 'admin-1'),
    ).rejects.toThrow('cannot be voided');
  });
});
