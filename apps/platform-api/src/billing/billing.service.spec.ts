import {
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { BillingService } from './billing.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const PROOF_ID = '11111111-1111-4111-8111-111111111111';
const INVOICE_ID = '22222222-2222-4222-8222-222222222222';
const TENANT_ID = '33333333-3333-4333-8333-333333333333';

function makeService() {
  const proof = {
    id: PROOF_ID,
    invoiceId: INVOICE_ID,
    tenantId: TENANT_ID,
    methodId: 'method-1',
    amount: 1500,
    transactionId: 'TX-1',
    status: 'PENDING',
    invoice: {
      id: INVOICE_ID,
      number: 'INV-2611-0001',
      total: 1500,
      currency: 'BDT',
      subscriptionId: null,
      periodStart: null,
      periodEnd: null,
    },
    tenant: {
      id: TENANT_ID,
      name: 'Acme',
      slug: 'acme',
      status: 'ACTIVE',
      ownerEmail: 'owner@acme.test',
    },
  };
  const prisma: any = {
    paymentProof: {
      findUnique: jest.fn().mockResolvedValue(proof),
      update: undefined,
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(1),
      findMany: jest.fn().mockResolvedValue([proof]),
      create: jest
        .fn()
        .mockImplementation(async ({ data }: any) => ({ id: 'proof-new', ...data })),
    },
    payment: {
      create: jest.fn().mockResolvedValue({ id: 'payment-1' }),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 1500 } }),
      groupBy: jest
        .fn()
        .mockResolvedValue([{ currency: 'BDT', _sum: { amount: 1500 } }]),
      count: jest.fn().mockResolvedValue(1),
      findMany: jest.fn().mockResolvedValue([]),
    },
    invoice: {
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockResolvedValue({ id: INVOICE_ID }),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(2),
      findMany: jest.fn().mockResolvedValue([]),
      // approveProof re-reads the invoice under its row lock to cap the
      // payment at the due amount; other tests override this as needed.
      findUnique: jest.fn().mockResolvedValue({
        id: INVOICE_ID,
        tenantId: TENANT_ID,
        subscriptionId: null,
        number: 'INV-2611-0001',
        total: 1500,
        subtotal: 1500,
        discount: 0,
        tax: 0,
        currency: 'BDT',
        status: 'OPEN',
        kind: 'MANUAL',
        periodStart: null,
        periodEnd: null,
        metadata: null,
        payments: [],
        creditNotes: [],
      }),
    },
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ id: INVOICE_ID }]),
    paymentMethod: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 'method-1', isActive: true, name: 'bKash' }),
    },
    tenant: {
      findUnique: jest.fn().mockResolvedValue({ id: TENANT_ID, name: 'Acme', slug: 'acme', status: 'ACTIVE', ownerEmail: 'owner@acme.test' }),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({}),
    },
    subscription: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
      count: jest.fn().mockResolvedValue(1),
    },
    // One-time purchase hook (approveProof): no purchase by default.
    tenantPurchase: {
      update: undefined,
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    tenantLimitOverride: {
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
      upsert: jest.fn().mockResolvedValue({}),
    },
    tenantPricingOverride: {
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
      upsert: jest.fn().mockResolvedValue({}),
    },
    creditNote: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(1),
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockResolvedValue({
        id: 'note-1',
        tenantId: TENANT_ID,
        amount: 250,
        currency: 'BDT',
        reason: 'Goodwill',
        appliedInvoiceId: null,
      }),
    },
    invoiceLine: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockResolvedValue({}) },
    subscriptionAddOn: { findMany: jest.fn().mockResolvedValue([]) },
    emailTopUp: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    smsTopUp: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    coupon: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(1),
      findUnique: jest.fn().mockResolvedValue({
        id: 'coupon-1',
        code: 'SAVE10',
        isActive: true,
        maxRedemptions: 10,
        redeemedCount: 2,
        expiresAt: null,
      }),
      create: jest.fn().mockResolvedValue({
        id: 'coupon-1',
        code: 'SAVE10',
      }),
      update: jest.fn().mockImplementation(async ({ data }: any) => ({
        id: 'coupon-1',
        ...data,
      })),
    },
  };
  prisma.$transaction = jest.fn(async (arg: any) =>
    Array.isArray(arg) ? Promise.all(arg) : arg(prisma),
  );
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const invoices = {
    settleInvoice: jest.fn().mockResolvedValue({
      status: 'PAID',
      paidAmount: 1500,
      total: 1500,
    }),
    balanceOf: jest.fn().mockReturnValue({
      paidAmount: 1500,
      creditAmount: 0,
      remaining: 0,
    }),
    createInvoice: jest.fn(),
    applyOpenCredit: jest.fn().mockResolvedValue(0),
  };
  const pdf = { render: jest.fn().mockResolvedValue(Buffer.from('%PDF-')) };
  const mail = {
    sendPaymentApproved: jest.fn().mockResolvedValue({ delivered: false }),
    sendPaymentRejected: jest.fn().mockResolvedValue({ delivered: false }),
    sendInvoice: jest.fn().mockResolvedValue({ delivered: false }),
  };
  const refresh = {
    pushRefresh: jest.fn().mockResolvedValue({ ok: true }),
  };
  const settings = {
    getTax: jest.fn().mockReturnValue({ ratePercent: 0, inclusive: false }),
    getBranding: jest
      .fn()
      .mockReturnValue({ platformName: 'EcoMate', supportEmail: 'support@test' }),
    getSaasSmtp: jest.fn().mockReturnValue(null),
    getSaasSms: jest.fn().mockReturnValue(null),
  };
  const emailBalance = {
    creditTopUp: jest.fn().mockResolvedValue(null),
  };
  const smsBalance = {
    creditTopUp: jest.fn().mockResolvedValue(null),
  };
  return {
    prisma,
    proof,
    audit,
    invoices,
    mail,
    refresh,
    emailBalance,
    smsBalance,
    service: withActor(new BillingService(audit as any, invoices as any, pdf as any, mail as any, refresh as any, settings as any, emailBalance as any, smsBalance as any, undefined, attachSqlFake(prisma, audit) as any)),
  };
}

describe('BillingService', () => {
  it('lists the pending proof queue with tenant and invoice context', async () => {
    const { service, prisma } = makeService();
    const result = await service.proofQueue({ status: 'PENDING' });

    expect(
      prisma.__sqlCalls.some(
        (c: any) =>
          c.sql.includes('FROM "PaymentProof"') &&
          c.sql.includes('"Tenant"') &&
          c.sql.includes('"Invoice"') &&
          c.sql.includes('"PaymentMethod"') &&
          c.params.includes('PENDING'),
      ),
    ).toBe(true);
    expect(result.meta.total).toBe(1);
  });

  it('invoiceBreakdown (C5) returns lines, money and the pricing trace', async () => {
    const { service, prisma } = makeService();
    prisma.invoice.findUnique.mockResolvedValue({
      id: INVOICE_ID,
      number: 'INV-2611-0001',
      status: 'OPEN',
      kind: 'METERED',
      currency: 'BDT',
      tenantId: TENANT_ID,
      subtotal: 1100,
      discount: 500,
      tax: 90,
      total: 690,
      periodStart: new Date('2026-11-01T00:00:00.000Z'),
      periodEnd: new Date('2026-12-01T00:00:00.000Z'),
      dueAt: new Date('2026-12-08T00:00:00.000Z'),
      notes: null,
      metadata: {
        usage: { orders_per_month: 120 },
        pricedLimits: [{ limitKey: 'staff_users', held: 12, fee: 100 }],
        midCycleCredit: 500,
      },
      tenant: { id: TENANT_ID, name: 'Acme', slug: 'acme', ownerEmail: 'owner@acme.test' },
      lines: [
        { id: 'l1', description: 'Orders: 120 × ৳5 (0 included)', quantity: 1, unitPrice: 600, amount: 600 },
        { id: 'l2', description: 'Extra staff_users: (12−10) × ৳50', quantity: 1, unitPrice: 100, amount: 100 },
        { id: 'l3', description: 'Growth — monthly', quantity: 1, unitPrice: 400, amount: 400 },
      ],
      payments: [],
      proofs: [],
      creditNotes: [],
      purchase: null,
    });

    prisma.invoiceLine.findMany.mockResolvedValue([
      { id: 'l1', invoiceId: INVOICE_ID, description: 'Orders: 120 × ৳5 (0 included)', quantity: 1, unitPrice: 600, amount: 600 },
      { id: 'l2', invoiceId: INVOICE_ID, description: 'Extra staff_users: (12−10) × ৳50', quantity: 1, unitPrice: 100, amount: 100 },
      { id: 'l3', invoiceId: INVOICE_ID, description: 'Growth — monthly', quantity: 1, unitPrice: 400, amount: 400 },
    ]);
    const result = await service.invoiceBreakdown(INVOICE_ID);

    expect(result.invoice.number).toBe('INV-2611-0001');
    expect(result.invoice.subtotal).toBe(1100);
    expect(result.invoice.discount).toBe(500);
    expect(result.invoice.total).toBe(690);
    expect(result.lines).toHaveLength(3);
    expect(result.lines[0]).toMatchObject({
      description: 'Orders: 120 × ৳5 (0 included)',
      amount: 600,
    });
    expect(result.trace).toMatchObject({
      usage: { orders_per_month: 120 },
    });
    expect(result.midCycleCredit).toBe(500);
  });

  it('approves a proof, records a payment and marks the invoice paid', async () => {
    const { service, prisma, audit, invoices, mail, refresh } = makeService();

    const result = await service.approveProof(PROOF_ID, 'admin-1');

    expect(prisma.paymentProof.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: PROOF_ID }),
        data: expect.objectContaining({
          status: 'APPROVED',
          reviewedBy: 'admin-1',
        }),
      }),
    );
    expect(prisma.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        invoiceId: INVOICE_ID,
        tenantId: TENANT_ID,
        proofId: PROOF_ID,
        amount: expect.anything(),
        currency: 'BDT',
        reference: 'TX-1',
        recordedBy: 'admin-1',
      }),
    });
    expect(invoices.settleInvoice).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      paymentId: expect.any(String),
      invoiceStatus: 'PAID',
      paidAmount: 1500,
      overpaymentCredit: 0,
      reactivated: false,
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'billing.proof.approve' }),
    );
    expect(mail.sendPaymentApproved).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'owner@acme.test',
        invoiceNumber: 'INV-2611-0001',
      }),
    );
    expect(refresh.pushRefresh).toHaveBeenCalledWith('acme');
  });

  it('credits an email top-up through the approveProof hook', async () => {
    const { service, prisma } = makeService();
    await service.approveProof(PROOF_ID, 'admin-1');
    // In-tx top-up credit leg runs on the paid invoice (no-op without
    // a PENDING EmailTopUp row).
    expect(
      prisma.__sqlCalls.some((c: any) => c.sql.includes('"EmailTopUp"')),
    ).toBe(true);
  });

  it('credits an SMS top-up through the approveProof hook', async () => {
    const { service, prisma } = makeService();
    await service.approveProof(PROOF_ID, 'admin-1');
    expect(
      prisma.__sqlCalls.some((c: any) => c.sql.includes('"SmsTopUp"')),
    ).toBe(true);
  });

  it('leaves the invoice open for a partial payment', async () => {
    const { service, mail, refresh, proof } = makeService();
    proof.amount = 500;

    const result = await service.approveProof(PROOF_ID);

    expect(result.invoiceStatus).toBe('OPEN');
    expect(result.paidAmount).toBe(500);
    // Partial payment: no extension, no approval mail, no refresh push.
    expect(mail.sendPaymentApproved).not.toHaveBeenCalled();
    expect(refresh.pushRefresh).not.toHaveBeenCalled();
  });

  it('refuses a proof whose transaction id already paid another invoice', async () => {
    const { service, prisma } = makeService();
    prisma.paymentProof.findFirst.mockImplementation(async ({ where }: any) =>
      where?.transactionId
        ? {
            id: 'other-proof',
            invoiceId: 'other-invoice',
            methodId: 'method-1',
            transactionId: 'TX-1',
            status: 'APPROVED',
          }
        : null,
    );

    await expect(service.approveProof(PROOF_ID)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.payment.create).not.toHaveBeenCalled();
  });

  it('turns an overpayment into open credit, capping the payment at the due amount', async () => {
    const { service, prisma, invoices, proof } = makeService();
    proof.amount = 2000;
    invoices.settleInvoice.mockResolvedValue({
      status: 'PAID',
      paidAmount: 1500,
      total: 1500,
    });

    const result = await service.approveProof(PROOF_ID);

    // Payment row is capped at the 1500 due; only the 500 excess banks.
    expect(prisma.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: expect.anything() }),
    });
    expect(result.appliedAmount).toBe(1500);
    expect(result.overpaymentCredit).toBe(500);
    expect(prisma.creditNote.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: TENANT_ID,
        amount: 500,
        reason: 'Overpayment on invoice INV-2611-0001',
        appliedInvoiceId: null,
      }),
    });
  });

  it('a second proof on an already-PAID invoice banks only its own excess and never re-extends', async () => {
    const { service, prisma, invoices, proof } = makeService();
    proof.amount = 100;
    (proof.invoice as any).subscriptionId = 'sub-1';
    (proof.invoice as any).kind = 'METERED';
    prisma.invoice.findUnique.mockResolvedValue({
      id: INVOICE_ID,
      tenantId: TENANT_ID,
      subscriptionId: 'sub-1',
      number: 'INV-2611-0001',
      total: 1500,
      currency: 'BDT',
      status: 'PAID',
      kind: 'METERED',
      periodStart: null,
      periodEnd: null,
      payments: [{ amount: 1500 }],
      creditNotes: [],
    });
    prisma.payment.findMany.mockResolvedValue([
      { id: 'pay-1', invoiceId: INVOICE_ID, amount: 1500, currency: 'BDT' },
    ]);
    invoices.settleInvoice.mockResolvedValue({
      status: 'PAID',
      paidAmount: 1500,
      total: 1500,
    });

    const result = await service.approveProof(PROOF_ID);

    // Due was 0: nothing applies to the invoice, the whole 100 banks once
    // (the old cumulative formula would have banked 100 + prior excess).
    expect(prisma.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: expect.anything() }),
    });
    expect(result.overpaymentCredit).toBe(100);
    expect(prisma.creditNote.create).toHaveBeenCalledTimes(1);
    expect(prisma.subscription.update).not.toHaveBeenCalled();
  });

  it('applied credit notes reduce the due amount before capping', async () => {
    const { service, prisma, invoices } = makeService();
    prisma.invoice.findUnique.mockResolvedValue({
      id: INVOICE_ID,
      tenantId: TENANT_ID,
      subscriptionId: null,
      number: 'INV-2611-0001',
      total: 1500,
      currency: 'BDT',
      status: 'OPEN',
      kind: 'MANUAL',
      periodStart: null,
      periodEnd: null,
      payments: [],
      creditNotes: [{ amount: 1000 }],
    });
    prisma.creditNote.findMany.mockResolvedValue([
      {
        id: 'note-1',
        tenantId: TENANT_ID,
        amount: 1000,
        currency: 'BDT',
        appliedInvoiceId: INVOICE_ID,
      },
    ]);
    invoices.settleInvoice.mockResolvedValue({
      status: 'PAID',
      paidAmount: 500,
      total: 1500,
    });

    const result = await service.approveProof(PROOF_ID);

    // Proof 1500, due 500 after applied credit: 500 applies, 1000 banks.
    expect(result.appliedAmount).toBe(500);
    expect(result.overpaymentCredit).toBe(1000);
  });

  it('does not reactivate a trial tenant paying a manual invoice', async () => {
    const { service, prisma } = makeService();
    prisma.paymentProof.findUnique.mockResolvedValue({
      id: PROOF_ID,
      invoiceId: INVOICE_ID,
      tenantId: TENANT_ID,
      methodId: 'method-1',
      amount: 1500,
      transactionId: 'TX-1',
      status: 'PENDING',
      invoice: {
        id: INVOICE_ID,
        number: 'INV-2611-0001',
        total: 1500,
        currency: 'BDT',
        subscriptionId: null,
        periodStart: null,
        periodEnd: null,
      },
      tenant: {
        id: TENANT_ID,
        name: 'Acme',
        slug: 'acme',
        status: 'TRIAL',
        ownerEmail: 'owner@acme.test',
      },
    });

    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID, name: 'Acme', slug: 'acme', status: 'TRIAL',
      ownerEmail: 'owner@acme.test',
    });
    const result = await service.approveProof(PROOF_ID);

    expect(result.invoiceStatus).toBe('PAID');
    expect(result.reactivated).toBe(false);
    expect(prisma.tenant.update).not.toHaveBeenCalled();
  });

  it('extends the subscription and reactivates a past-due tenant on full payment', async () => {
    const { service, prisma, invoices } = makeService();
    const periodEnd = new Date('2026-12-16T00:00:00.000Z');
    prisma.paymentProof.findUnique.mockResolvedValue({
      id: PROOF_ID,
      invoiceId: INVOICE_ID,
      tenantId: TENANT_ID,
      methodId: 'method-1',
      amount: 1500,
      transactionId: 'TX-1',
      status: 'PENDING',
      invoice: {
        id: INVOICE_ID,
        number: 'INV-2611-0001',
        total: 1500,
        currency: 'BDT',
        subscriptionId: 'sub-1',
        periodStart: new Date('2026-11-16T00:00:00.000Z'),
        periodEnd,
      },
      tenant: {
        id: TENANT_ID,
        name: 'Acme',
        slug: 'acme',
        status: 'PAST_DUE',
        ownerEmail: 'owner@acme.test',
      },
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1',
      tenantId: TENANT_ID,
      currentPeriodEnd: new Date('2026-11-16T00:00:00.000Z'),
      interval: 'MONTHLY',
      intervalDays: null,
      features: ['a'],
      limits: {},
      planVersion: {
        interval: 'MONTHLY',
        intervalDays: null,
        features: ['a'],
        limits: {},
      },
    });
    prisma.invoice.findUnique.mockResolvedValue({
      id: INVOICE_ID, tenantId: TENANT_ID, subscriptionId: 'sub-1',
      number: 'INV-2611-0001', total: 1500, currency: 'BDT',
      status: 'OPEN', kind: 'SUBSCRIPTION',
      periodStart: new Date('2026-11-16T00:00:00.000Z'), periodEnd,
    });
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID, name: 'Acme', slug: 'acme', status: 'PAST_DUE',
      ownerEmail: 'owner@acme.test',
    });

    const result = await service.approveProof(PROOF_ID);

    expect(prisma.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'sub-1' }),
        data: expect.objectContaining({ status: 'ACTIVE' }),
      }),
    );
    expect(prisma.tenant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: TENANT_ID }),
        data: expect.objectContaining({ status: 'ACTIVE' }),
      }),
    );
    expect(result.reactivated).toBe(true);
    expect(result.currentPeriodEnd).toEqual(periodEnd);
    expect(invoices.settleInvoice).not.toHaveBeenCalled();
  });

  it('refuses to review an already reviewed proof', async () => {
    const { service, prisma } = makeService();
    prisma.paymentProof.findUnique.mockResolvedValue({
      id: PROOF_ID,
      invoiceId: INVOICE_ID,
      tenantId: TENANT_ID,
      status: 'APPROVED',
      amount: 1500,
      transactionId: 'TX-1',
      invoice: { total: 1500, currency: 'BDT' },
    });

    await expect(service.approveProof(PROOF_ID)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.payment.create).not.toHaveBeenCalled();
  });

  describe('approveProof one-time purchase effects', () => {
    function proofForInvoice(
      prisma: any,
      proof: any,
      invoice: Record<string, unknown>,
      tenant: Record<string, unknown> = {},
    ) {
      prisma.paymentProof.findUnique.mockResolvedValue({
        ...proof,
        invoice: { ...proof.invoice, ...invoice },
        tenant: { ...proof.tenant, ...tenant },
      });
      prisma.invoice.findUnique.mockResolvedValue({
        id: INVOICE_ID,
        tenantId: TENANT_ID,
        number: 'INV-2611-0001',
        total: 1500,
        subtotal: 1500,
        discount: 0,
        tax: 0,
        currency: 'BDT',
        status: 'OPEN',
        kind: 'MANUAL',
        subscriptionId: null,
        periodStart: null,
        periodEnd: null,
        metadata: null,
        ...invoice,
      });
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        name: 'Acme',
        slug: 'acme',
        status: 'ACTIVE',
        ownerEmail: 'owner@acme.test',
        ...tenant,
      });
    }

    it('applies a LIMIT_INCREASE additively and never extends the subscription', async () => {
      const { service, prisma, proof } = makeService();
      proofForInvoice(prisma, proof, {
        kind: 'ONE_TIME',
        subscriptionId: 'sub-1',
      });
      prisma.tenantPurchase.findUnique.mockResolvedValue({
        id: 'pur-1',
        tenantId: TENANT_ID,
        subscriptionId: 'sub-1',
        invoiceId: INVOICE_ID,
        feeKey: 'extra-products',
        type: 'LIMIT_INCREASE',
        status: 'PENDING',
        effect: { type: 'limit_increase', limits: { products: 200 } },
      });
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-1',
        tenantId: TENANT_ID,
        planVersion: { limits: { products: 100 }, features: [] },
        planVersion_limits: { products: 100 },
        planVersion_features: [],
        limits: { products: 100 },
      });

      const result = await service.approveProof(PROOF_ID, 'admin-1');

      expect(prisma.tenantPurchase.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'pur-1' }),
          data: expect.objectContaining({ status: 'APPLIED' }),
        }),
      );
      // Plan limit 100 + 200 from the purchase = 300.
      expect(
        prisma.__sqlCalls.some(
          (c: any) =>
            c.sql.includes('"TenantLimitOverride"') && c.params.includes(300),
        ),
      ).toBe(true);
      expect(result.purchaseApplied).toEqual({
        id: 'pur-1',
        type: 'LIMIT_INCREASE',
      });
      // ONE_TIME invoices never extend the subscription, even with a
      // subscriptionId on the invoice.
      expect(prisma.subscription.update).not.toHaveBeenCalled();
    });

    it('skips a limit increase for a key the plan leaves unlimited', async () => {
      const { service, prisma, proof } = makeService();
      proofForInvoice(prisma, proof, {
        kind: 'ONE_TIME',
        subscriptionId: 'sub-1',
      });
      prisma.tenantPurchase.findUnique.mockResolvedValue({
        id: 'pur-1',
        tenantId: TENANT_ID,
        subscriptionId: 'sub-1',
        invoiceId: INVOICE_ID,
        feeKey: 'extra-orders',
        type: 'LIMIT_INCREASE',
        status: 'PENDING',
        effect: { type: 'limit_increase', limits: { orders: 500 } },
      });
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-1',
        tenantId: TENANT_ID,
        planVersion: { limits: {}, features: [] },
        planVersion_limits: {},
        planVersion_features: [],
        limits: {},
      });

      const result = await service.approveProof(PROOF_ID, 'admin-1');

      expect(
        prisma.__sqlCalls.some((c: any) =>
          c.sql.includes('INSERT INTO "TenantLimitOverride"'),
        ),
      ).toBe(false);
      expect(result.purchaseApplied).toEqual({
        id: 'pur-1',
        type: 'LIMIT_INCREASE',
      });
    });

    it('applies a RATE_TIER as a per-order-rate override', async () => {
      const { service, prisma, proof } = makeService();
      proofForInvoice(prisma, proof, {
        kind: 'ONE_TIME',
        subscriptionId: 'sub-1',
      });
      prisma.tenantPurchase.findUnique.mockResolvedValue({
        id: 'pur-2',
        tenantId: TENANT_ID,
        subscriptionId: 'sub-1',
        invoiceId: INVOICE_ID,
        feeKey: 'lifetime-pro',
        type: 'RATE_TIER',
        status: 'PAID',
        effect: { type: 'rate_tier', perOrderRate: 1.5 },
      });

      const result = await service.approveProof(PROOF_ID, 'admin-1');

      expect(
        prisma.__sqlCalls.some(
          (c: any) =>
            c.sql.includes('"TenantPricingOverride"') &&
            c.params.includes('per_order_rate'),
        ),
      ).toBe(true);
      expect(result.purchaseApplied).toEqual({
        id: 'pur-2',
        type: 'RATE_TIER',
      });
    });

    it('applies a FEATURE_UNLOCK by merging the snapshot features', async () => {
      const { service, prisma, proof } = makeService();
      proofForInvoice(prisma, proof, {
        kind: 'ONE_TIME',
        subscriptionId: 'sub-1',
      });
      prisma.tenantPurchase.findUnique.mockResolvedValue({
        id: 'pur-3',
        tenantId: TENANT_ID,
        subscriptionId: 'sub-1',
        invoiceId: INVOICE_ID,
        feeKey: 'unlock-inbox',
        type: 'FEATURE_UNLOCK',
        status: 'PENDING',
        effect: { type: 'feature_unlock', features: ['inbox'] },
      });
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-1',
        entitlementsSnapshot: { features: ['pos'], limits: {} },
      });

      const result = await service.approveProof(PROOF_ID, 'admin-1');

      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'sub-1' }),
          data: expect.objectContaining({
            entitlementsSnapshot: expect.objectContaining({
              features: ['pos', 'inbox'],
            }),
          }),
        }),
      );
      expect(result.purchaseApplied).toEqual({
        id: 'pur-3',
        type: 'FEATURE_UNLOCK',
      });
    });

    it('does not double-apply an already-APPLIED purchase', async () => {
      const { service, prisma, proof } = makeService();
      proofForInvoice(prisma, proof, {
        kind: 'ONE_TIME',
        subscriptionId: 'sub-1',
      });
      prisma.tenantPurchase.findUnique.mockResolvedValue({
        id: 'pur-1',
        tenantId: TENANT_ID,
        subscriptionId: 'sub-1',
        invoiceId: INVOICE_ID,
        feeKey: 'lifetime-pro',
        type: 'RATE_TIER',
        status: 'APPLIED',
        effect: { type: 'rate_tier', perOrderRate: 1.5 },
      });

      const result = await service.approveProof(PROOF_ID, 'admin-1');

      expect(prisma.tenantPurchase.updateMany).not.toHaveBeenCalled();
      expect(
        prisma.__sqlCalls.some((c: any) =>
          c.sql.includes('INSERT INTO "TenantPricingOverride"'),
        ),
      ).toBe(false);
      expect(result.purchaseApplied).toBeNull();
    });

    it('does not apply the effect when the claim is lost (concurrent approve)', async () => {
      const { service, prisma, proof } = makeService();
      proofForInvoice(prisma, proof, {
        kind: 'ONE_TIME',
        subscriptionId: 'sub-1',
      });
      prisma.tenantPurchase.findUnique.mockResolvedValue({
        id: 'pur-1',
        tenantId: TENANT_ID,
        subscriptionId: 'sub-1',
        invoiceId: INVOICE_ID,
        feeKey: 'lifetime-pro',
        type: 'RATE_TIER',
        status: 'PENDING',
        effect: { type: 'rate_tier', perOrderRate: 1.5 },
      });
      prisma.tenantPurchase.updateMany.mockResolvedValue({ count: 0 });

      const result = await service.approveProof(PROOF_ID, 'admin-1');

      expect(
        prisma.__sqlCalls.some((c: any) =>
          c.sql.includes('INSERT INTO "TenantPricingOverride"'),
        ),
      ).toBe(false);
      expect(result.purchaseApplied).toBeNull();
    });

    it('does not apply the effect on a partial payment', async () => {
      const { service, prisma, proof, invoices } = makeService();
      proof.amount = 500;
      proofForInvoice(prisma, proof, {
        kind: 'ONE_TIME',
        subscriptionId: 'sub-1',
      });
      prisma.tenantPurchase.findUnique.mockResolvedValue({
        id: 'pur-1',
        tenantId: TENANT_ID,
        subscriptionId: 'sub-1',
        invoiceId: INVOICE_ID,
        feeKey: 'lifetime-pro',
        type: 'RATE_TIER',
        status: 'PENDING',
        effect: { type: 'rate_tier', perOrderRate: 1.5 },
      });
      const result = await service.approveProof(PROOF_ID, 'admin-1');

      expect(result.invoiceStatus).toBe('OPEN');
      expect(
        prisma.__sqlCalls.some((c: any) =>
          c.sql.includes('UPDATE "TenantPurchase"'),
        ),
      ).toBe(false);
      expect(result.purchaseApplied).toBeNull();
    });

    it('opens the NEXT period when a METERED invoice is paid', async () => {
      const { service, prisma, proof } = makeService();
      proofForInvoice(
        prisma,
        proof,
        {
          kind: 'METERED',
          subscriptionId: 'sub-1',
          periodStart: new Date('2026-11-01T00:00:00.000Z'),
          periodEnd: new Date('2026-12-01T00:00:00.000Z'),
        },
        { status: 'PAST_DUE' },
      );
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-1',
        tenantId: TENANT_ID,
        currentPeriodEnd: new Date('2026-12-01T00:00:00.000Z'),
        interval: 'MONTHLY',
        intervalDays: null,
        features: ['pos'],
        limits: { products: 100 },
        planVersion: {
          interval: 'MONTHLY',
          intervalDays: null,
          features: ['pos'],
          limits: { products: 100 },
        },
      });

      const result = await service.approveProof(PROOF_ID, 'admin-1');

      // Post-paid: the next period starts at the invoice's period end.
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'sub-1' }),
          data: expect.objectContaining({ status: 'ACTIVE' }),
        }),
      );
      expect(result.reactivated).toBe(true);
      expect(result.currentPeriodEnd).toEqual(
        new Date('2027-01-01T00:00:00.000Z'),
      );
      expect(prisma.tenant.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'ACTIVE' }),
        }),
      );
    });
  });

  it('rejects with a required reason and audits it', async () => {
    const { service, prisma, audit } = makeService();

    const result = await service.rejectProof(PROOF_ID, 'Wrong transaction', 'admin-1');

    expect(prisma.paymentProof.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: PROOF_ID }),
        data: expect.objectContaining({
          status: 'REJECTED',
          rejectionReason: 'Wrong transaction',
          reviewedBy: 'admin-1',
        }),
      }),
    );
    expect(result.status).toBe('REJECTED');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'billing.proof.reject' }),
    );

    await expect(service.rejectProof(PROOF_ID, '')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('summarises pending proofs, open invoices and collected money', async () => {
    const { service, prisma } = makeService();
    prisma.payment.groupBy.mockResolvedValue([
      { currency: 'BDT', _sum: { amount: 4200 } },
    ]);
    prisma.payment.findMany.mockResolvedValue([
      { id: 'pay-1', amount: 4200, currency: 'BDT' },
    ]);

    const result = await service.summary();

    expect(result).toEqual({
      pendingProofs: 1,
      openInvoices: 2,
      overdueInvoices: 2,
      collectedAmount: 4200,
      collectedCurrency: 'BDT',
    });
  });

  it('lists subscriptions with tenant, plan and add-ons', async () => {
    const { service, prisma } = makeService();
    prisma.subscription.findMany.mockResolvedValue([
      {
        id: 'sub-1',
        tenantId: TENANT_ID,
        status: 'TRIAL',
        tenant: { name: 'Acme' },
        tenant_id: TENANT_ID,
        tenant_name: 'Acme',
        tenant_slug: 'acme',
        planVersion: { version: 1, plan: { name: 'Trial' } },
        planVersion_id: 'pv-1',
        planVersion_version: 1,
        plan_id: 'plan-1',
        plan_name: 'Trial',
        plan_slug: 'trial',
        addOns: [],
      },
    ]);

    const result = await service.subscriptions({ status: 'TRIAL' });

    expect(
      prisma.__sqlCalls.some(
        (c: any) =>
          c.sql.includes('FROM "Subscription"') && c.params.includes('TRIAL'),
      ),
    ).toBe(true);
    expect(result.meta.total).toBe(1);
  });

  it('creates a credit note only for the matching tenant invoice', async () => {
    const { service, prisma, audit } = makeService();
    prisma.tenant.findUnique.mockResolvedValue({ id: TENANT_ID });
    prisma.invoice.findUnique.mockResolvedValue({
      id: INVOICE_ID,
      tenantId: TENANT_ID,
    });

    const note = await service.createCreditNote(
      {
        tenantId: TENANT_ID,
        amount: 250,
        reason: 'Goodwill',
        appliedInvoiceId: INVOICE_ID,
      },
      'admin-1',
    );

    expect(prisma.creditNote.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: TENANT_ID,
          currency: 'BDT',
          appliedInvoiceId: INVOICE_ID,
        }),
      }),
    );
    expect(note.id).toEqual(expect.any(String));
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'billing.credit_note.create' }),
    );

    prisma.invoice.findUnique.mockResolvedValue({
      id: INVOICE_ID,
      tenantId: 'other-tenant',
    });
    await expect(
      service.createCreditNote({
        tenantId: TENANT_ID,
        amount: 250,
        reason: 'Goodwill',
        appliedInvoiceId: INVOICE_ID,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('applies a one-time purchase effect when a credit note settles its invoice PAID', async () => {
    const { service, prisma, refresh } = makeService();
    prisma.tenant.findUnique.mockResolvedValue({ id: TENANT_ID });
    prisma.invoice.findUnique.mockResolvedValue({
      id: INVOICE_ID,
      tenantId: TENANT_ID,
      subscriptionId: 'sub-1',
      number: 'INV-1',
      total: 500,
      currency: 'BDT',
      status: 'OPEN',
      kind: 'ONE_TIME',
      periodStart: null,
      periodEnd: null,
    });
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID, name: 'Acme', slug: 'acme', status: 'ACTIVE',
      ownerEmail: 'owner@acme.test',
    });
    prisma.creditNote.create.mockResolvedValue({
      id: 'note-1',
      tenantId: TENANT_ID,
      amount: 500,
      tenant: { id: TENANT_ID, name: 'Acme', slug: 'acme' },
      appliedInvoice: { id: INVOICE_ID, number: 'INV-1' },
    });
    prisma.tenantPurchase.findUnique.mockResolvedValue({
      id: 'pur-1',
      tenantId: TENANT_ID,
      subscriptionId: 'sub-1',
      feeKey: 'lifetime-pro',
      type: 'RATE_TIER',
      status: 'PENDING',
      effect: { type: 'rate_tier', perOrderRate: 1.5 },
    });

    await service.createCreditNote(
      {
        tenantId: TENANT_ID,
        amount: 500,
        reason: 'Goodwill',
        appliedInvoiceId: INVOICE_ID,
      },
      'admin-1',
    );

    expect(prisma.tenantPurchase.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'pur-1' }),
        data: expect.objectContaining({ status: 'APPLIED' }),
      }),
    );
    expect(
      prisma.__sqlCalls.some((c: any) =>
        c.sql.includes('"TenantPricingOverride"'),
      ),
    ).toBe(true);
    expect(refresh.pushRefresh).toHaveBeenCalledWith('acme');
  });

  it('validates and creates coupons', async () => {
    const { service, prisma, audit } = makeService();

    const coupon = await service.createCoupon(
      {
        code: 'save10',
        type: 'PERCENT',
        value: 10,
        duration: 'ONCE',
      },
      'admin-1',
    );

    expect(prisma.coupon.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        code: 'SAVE10',
        type: 'PERCENT',
        value: expect.anything(),
        isActive: true,
      }),
    });
    expect(coupon.id).toEqual(expect.any(String));
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'billing.coupon.create' }),
    );

    await expect(
      service.createCoupon({
        code: 'BAD',
        type: 'PERCENT',
        value: 120,
        duration: 'ONCE',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.createCoupon({
        code: 'MONTHLY',
        type: 'FIXED',
        value: 100,
        duration: 'MONTHS',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('toggles coupon active state', async () => {
    const { service, prisma, audit } = makeService();
    prisma.coupon.findUnique.mockResolvedValue({
      id: 'coupon-1', code: 'SAVE10', type: 'PERCENT', value: 10,
      duration: 'ONCE', durationMonths: null, planIds: [],
      maxRedemptions: 10, redeemedCount: 2, expiresAt: null,
      isActive: true,
    });
    prisma.coupon.findFirst = jest.fn().mockResolvedValue({
      id: 'coupon-1', code: 'SAVE10', type: 'PERCENT', value: 10,
      duration: 'ONCE', durationMonths: null, planIds: [],
      maxRedemptions: 10, redeemedCount: 2, expiresAt: null,
      isActive: true,
    });

    const result = await service.updateCoupon(
      'coupon-1',
      { isActive: false },
      'admin-1',
    );

    expect(prisma.coupon.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'coupon-1' }),
        data: expect.objectContaining({ isActive: false }),
      }),
    );
    expect(result.isActive).toBe(false);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'billing.coupon.update' }),
    );
  });

  describe('submitProof', () => {
    const dto = {
      invoiceId: INVOICE_ID,
      methodId: 'method-1',
      amount: 1150,
      transactionId: 'TX-9',
    };

    function mockOpenInvoice(prisma: any) {
      prisma.invoice.findUnique.mockResolvedValue({
        id: INVOICE_ID,
        tenantId: TENANT_ID,
        status: 'OPEN',
        number: 'INV-2611-0001',
      });
    }

    it('creates a PENDING proof and audits the submission', async () => {
      const { service, prisma, audit } = makeService();
      mockOpenInvoice(prisma);

      const proof = await service.submitProof(TENANT_ID, dto as any);

      expect(proof.status).toBe('PENDING');
      expect(prisma.paymentProof.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            invoiceId: INVOICE_ID,
            tenantId: TENANT_ID,
            transactionId: 'TX-9',
          }),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'billing.proof.submit' }),
      );
    });

    it('refuses an invoice from another tenant or one that is not OPEN', async () => {
      const { service, prisma } = makeService();
      prisma.invoice.findUnique.mockResolvedValue({
        id: INVOICE_ID,
        tenantId: 'other-tenant',
        status: 'OPEN',
        number: 'INV-2611-0001',
      });
      await expect(service.submitProof(TENANT_ID, dto as any)).rejects.toThrow(
        'does not belong to this tenant',
      );

      prisma.invoice.findUnique.mockResolvedValue({
        id: INVOICE_ID,
        tenantId: TENANT_ID,
        status: 'PAID',
        number: 'INV-2611-0001',
      });
      await expect(service.submitProof(TENANT_ID, dto as any)).rejects.toThrow(
        'cannot take a payment proof',
      );
    });

    it('refuses an inactive method and a duplicate transaction id', async () => {
      const { service, prisma } = makeService();
      mockOpenInvoice(prisma);
      prisma.paymentMethod.findUnique.mockResolvedValue({
        id: 'method-1',
        isActive: false,
        name: 'bKash',
      });
      await expect(service.submitProof(TENANT_ID, dto as any)).rejects.toThrow(
        'not active',
      );

      prisma.paymentMethod.findUnique.mockResolvedValue({
        id: 'method-1',
        isActive: true,
        name: 'bKash',
      });
      prisma.paymentProof.findFirst.mockResolvedValue({ id: 'proof-old' });
      await expect(service.submitProof(TENANT_ID, dto as any)).rejects.toThrow(
        'already submitted for this payment method',
      );
    });
  });

  describe('zero-total activation', () => {
    function mockSubscription(prisma: any) {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        name: 'Acme',
        slug: 'acme',
        status: 'PAST_DUE',
      });
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-1',
        tenantId: TENANT_ID,
        currentPeriodEnd: new Date('2026-11-16T00:00:00.000Z'),
        interval: 'MONTHLY',
        intervalDays: null,
        features: ['a'],
        limits: {},
        planVersion: {
          interval: 'MONTHLY',
          intervalDays: null,
          features: ['a'],
          limits: {},
        },
      });
    }

    it('a zero-total invoice created PAID extends and reactivates', async () => {
      const { service, prisma, invoices, audit, refresh } = makeService();
      mockSubscription(prisma);
      const periodEnd = new Date('2026-12-16T00:00:00.000Z');
      prisma.invoice.findUnique.mockImplementation(async ({ where }: any) => ({
        id: where?.id ?? INVOICE_ID,
        tenantId: TENANT_ID,
        subscriptionId: 'sub-1',
        number: 'INV-2612-0001',
        status: 'OPEN',
        kind: 'MANUAL',
        total: 0,
        subtotal: 9999,
        discount: 9999,
        tax: 0,
        currency: 'BDT',
        periodStart: new Date('2026-11-16T00:00:00.000Z'),
        periodEnd,
      }));
      prisma.invoice.findFirst.mockImplementation(async ({ where }: any) => ({
        id: where?.id ?? INVOICE_ID,
        tenantId: TENANT_ID,
        subscriptionId: 'sub-1',
        number: 'INV-2612-0001',
        status: 'OPEN',
        kind: 'MANUAL',
        total: 0,
        currency: 'BDT',
        periodStart: new Date('2026-11-16T00:00:00.000Z'),
        periodEnd,
      }));
      const invoice = await service.createInvoice(
        {
          tenantId: TENANT_ID,
          subscriptionId: 'sub-1',
          lines: [{ description: 'Advanced', unitPrice: 9999 }],
          discount: 9999,
          periodStart: '2026-11-16T00:00:00.000Z',
          periodEnd: '2026-12-16T00:00:00.000Z',
        } as any,
        'admin-1',
      );
      expect(invoice.status).toBe('PAID');
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'sub-1' }),
          data: expect.objectContaining({ status: 'ACTIVE' }),
        }),
      );
      expect(prisma.tenant.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: TENANT_ID }),
          data: expect.objectContaining({ status: 'ACTIVE' }),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'billing.invoice.create',
          after: expect.objectContaining({ zeroTotalActivated: true }),
        }),
      );
      expect(refresh.pushRefresh).toHaveBeenCalledWith('acme');
    });

    it('a credit note fully covering an invoice extends and reactivates', async () => {
      const { service, prisma, audit } = makeService();
      mockSubscription(prisma);
      const periodEnd = new Date('2026-12-16T00:00:00.000Z');
      prisma.invoice.findUnique.mockResolvedValue({
        id: INVOICE_ID,
        tenantId: TENANT_ID,
        number: 'INV-2612-0002',
        status: 'OPEN',
        kind: 'SUBSCRIPTION',
        subscriptionId: 'sub-1',
        total: 1500,
        currency: 'BDT',
        periodStart: new Date('2026-11-16T00:00:00.000Z'),
        periodEnd,
      });
      prisma.creditNote.create.mockResolvedValue({
        id: 'note-1',
        tenantId: TENANT_ID,
        amount: 1500,
        tenant: { id: TENANT_ID, name: 'Acme', slug: 'acme' },
        appliedInvoice: { id: INVOICE_ID, number: 'INV-2612-0002' },
      });
      await service.createCreditNote(
        {
          tenantId: TENANT_ID,
          amount: 1500,
          reason: 'Full cover',
          appliedInvoiceId: INVOICE_ID,
        },
        'admin-1',
      );
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'sub-1' }),
          data: expect.objectContaining({ status: 'ACTIVE' }),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'billing.credit_note.create',
          after: expect.objectContaining({ zeroTotalActivated: true }),
        }),
      );
    });
  });
});
