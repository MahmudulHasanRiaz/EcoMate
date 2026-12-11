import { CeilingService } from './ceiling.service';

function makeService(overrides: Record<string, unknown> = {}) {
  const subscription = {
    id: 'sub-1',
    tenantId: 'tenant-1',
    currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'),
    currentPeriodEnd: new Date('2026-12-01T00:00:00.000Z'),
    tenant: {
      id: 'tenant-1',
      name: 'Acme',
      slug: 'acme',
      ownerEmail: 'owner@acme.test',
    },
    planVersion: {
      interval: 'MONTHLY',
      graceDays: 7,
      price: 1000,
      pricing: {
        baseFee: { amount: 1000, currency: 'BDT' },
        metering: {
          metric: 'orders_per_month',
          included: 0,
          ratePerUnit: 10,
          minimumMonthly: null,
        },
      },
      plan: { name: 'Growth' },
    },
    ...(overrides.subscription ?? {}),
  };
  const usage = (overrides.usage ?? { orders_per_month: 100 }) as Record<
    string,
    number
  >;
  const prisma: any = {
    subscription: {
      findUnique: jest.fn(async () => subscription),
    },
    invoice: {
      findFirst: jest.fn(async (args: any) => {
        // Mid-cycle idempotency lookup (metadata path) vs last-invoice lookup.
        if (args?.where?.metadata) return (overrides.existingMidCycle as any) ?? null;
        return overrides.lastInvoice === undefined
          ? { total: 1000 }
          : overrides.lastInvoice;
      }),
    },
    platformUser: {
      findMany: jest.fn(async () => [{ email: 'ops@ecomate.test' }]),
    },
    $executeRaw: jest.fn(async () => 0),
  };
  // Interactive transaction: the callback receives the same fake, so
  // tx.invoice / tx.$executeRaw are the mocks above.
  prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));
  const audit: any = { record: jest.fn().mockResolvedValue(undefined) };
  const mail: any = {
    sendInvoice: jest.fn().mockResolvedValue({ delivered: true }),
    sendOpsAlert: jest.fn().mockResolvedValue({ delivered: true }),
  };
  const pricing: any = {
    resolveForSubscription: jest.fn(async () => ({
      pricing: subscription.planVersion.pricing,
      sources: {},
      addOns: [],
    })),
    fetchPeriodUsage: jest.fn(async () => usage),
  };
  const invoices: any = {
    createInvoice: jest.fn(async (input: any) => ({
      id: 'inv-mid',
      number: 'INV-MID-1',
      total: 1000,
      currency: 'BDT',
      dueAt: input.dueAt,
    })),
  };
  const billingMode: any = {
    isPostpaid: jest
      .fn()
      .mockResolvedValue((overrides.postpaid as boolean) ?? false),
  };
  const maxHeld: any = {
    maxHeldForBilling: jest.fn(async () => 5),
  };
  return {
    prisma,
    audit,
    mail,
    pricing,
    invoices,
    billingMode,
    maxHeld,
    service: new CeilingService(
      prisma,
      audit,
      mail,
      pricing,
      invoices,
      billingMode,
      maxHeld,
    ),
  };
}

describe('CeilingService', () => {
  it('ok below the soft ceiling: no invoice, no alert', async () => {
    // accrued = base fee 1000 + metered 50 x 10 = 1500; run rate 1000 (last
    // invoice) -> soft 2000, hard 10000.
    const { service, invoices, mail, audit } = makeService({
      usage: { orders_per_month: 50 },
    });
    const result = await service.checkTenant('tenant-1');
    expect(result.state).toBe('ok');
    expect(result.accruedBdt).toBe(1500);
    expect(result.ceilings).toEqual({ runRateBdt: 1000, softBdt: 2000, hardBdt: 10000 });
    expect(invoices.createInvoice).not.toHaveBeenCalled();
    expect(mail.sendOpsAlert).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('soft breach + postpaid: one mid-cycle invoice, no operator alert', async () => {
    // accrued = base fee 1000 + metered 300 x 10 = 4000; run rate 1000 (last invoice)
    // -> soft 2000, hard 10000.
    const { service, invoices, mail, prisma } = makeService({
      usage: { orders_per_month: 300 },
      postpaid: true,
    });
    const result = await service.checkTenant('tenant-1');
    expect(result.state).toBe('soft');
    expect(result.midCycleInvoiceId).toBe('inv-mid');
    expect(invoices.createInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'METERED',
        notes: expect.stringContaining('Mid-cycle invoice'),
      }),
      undefined,
      prisma,
    );
    const metadata = invoices.createInvoice.mock.calls[0][0].metadata;
    expect(metadata.midCycle).toBe(true);
    expect(metadata.idempotencyKey).toContain('ceiling-mid-cycle:sub-1:');
    // Created inside the ceiling transaction (3rd arg), under the lock.
    expect(invoices.createInvoice.mock.calls[0][2]).toBe(prisma);
    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(mail.sendInvoice).toHaveBeenCalledTimes(1);
    expect(mail.sendOpsAlert).not.toHaveBeenCalled();
  });

  it('soft breach + prepaid: NO mid-cycle invoice (prepaid cannot accrue unpaid usage)', async () => {
    const { service, invoices } = makeService({
      usage: { orders_per_month: 300 },
      postpaid: false,
    });
    const result = await service.checkTenant('tenant-1');
    expect(result.state).toBe('soft');
    expect(result.midCycleInvoiceId).toBeNull();
    expect(invoices.createInvoice).not.toHaveBeenCalled();
  });

  it('soft breach with an existing mid-cycle invoice does not create a second one', async () => {
    const { service, invoices } = makeService({
      usage: { orders_per_month: 300 },
      postpaid: true,
      existingMidCycle: { id: 'inv-mid-0' },
    });
    const result = await service.checkTenant('tenant-1');
    expect(result.state).toBe('soft');
    expect(result.midCycleInvoiceSkipped).toBe(true);
    expect(invoices.createInvoice).not.toHaveBeenCalled();
  });

  it('soft breach with an already-PAID mid-cycle invoice does not re-bill the period', async () => {
    // Regression: the old guard skipped only OPEN invoices, so paying the
    // mid-cycle invoice made the next tick bill the full accrual again.
    const { service, invoices, prisma } = makeService({
      usage: { orders_per_month: 300 },
      postpaid: true,
      existingMidCycle: { id: 'inv-mid-paid', status: 'PAID' },
    });
    const result = await service.checkTenant('tenant-1');
    expect(result.midCycleInvoiceSkipped).toBe(true);
    expect(result.midCycleInvoiceId).toBeNull();
    expect(invoices.createInvoice).not.toHaveBeenCalled();
    const lookup = prisma.invoice.findFirst.mock.calls.find(
      (c: any[]) => c[0]?.where?.metadata,
    );
    expect(lookup[0].where.status).toEqual({ not: 'VOID' });
  });

  it('hard breach: operator alert + audit row — and never a service pause', async () => {
    // accrued 12000 (1200 orders x 10) against an established run rate of 1000
    // (last invoice) -> soft 2000, hard 10000 -> hard breach. The alert goes to
    // the operators; no invoice is created on the hard path (the soft-breach
    // mid-cycle invoice is the billing lever; hard means operator review),
    // and nothing here pauses service — the guard is the Never Pause Policy.
    const { service, mail, audit, invoices } = makeService({
      usage: { orders_per_month: 1200 },
      lastInvoice: { total: 1000 },
      postpaid: true,
    });
    const result = await service.checkTenant('tenant-1');
    expect(result.state).toBe('hard');
    expect(result.runRateBdt).toBe(1000);
    expect(result.ceilings).toEqual({ runRateBdt: 1000, softBdt: 2000, hardBdt: 10000 });
    expect(mail.sendOpsAlert).toHaveBeenCalledTimes(1);
    expect(mail.sendOpsAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'ops@ecomate.test',
        subject: expect.stringContaining('Hard financial ceiling breached'),
      }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'billing.ceiling.hard-breach' }),
    );
    expect(invoices.createInvoice).not.toHaveBeenCalled();
  });

  it('run rate falls back to the base fee with no invoice history', async () => {
    const { service } = makeService({
      usage: { orders_per_month: 50 },
      lastInvoice: null,
    });
    const result = await service.checkTenant('tenant-1');
    expect(result.runRateBdt).toBe(1000);
    expect(result.state).toBe('ok');
  });
});
