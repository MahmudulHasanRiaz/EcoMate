import { CeilingService } from './ceiling.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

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
  const createdInvoices: any[] = [];
  const prisma: any = {
    subscription: {
      findUnique: jest.fn(async () => subscription),
    },
    postpaidGrant: {
      findFirst: jest.fn(async () =>
        overrides.postpaid
          ? { id: 'grant-1', tenantId: 'tenant-1', metric: '*', revokedAt: null }
          : null,
      ),
      findMany: jest.fn(async () =>
        overrides.postpaid
          ? [{ id: 'grant-1', tenantId: 'tenant-1', metric: '*', revokedAt: null }]
          : [],
      ),
    },
    platformSetting: { findUnique: jest.fn(async () => null) },
    creditNote: { findMany: jest.fn(async () => []) },
    payment: { findMany: jest.fn(async () => []) },
    invoiceLine: {
      create: jest.fn(async ({ data }: any) => ({ id: 'line-1', ...data })),
    },
    invoice: {
      create: jest.fn(async ({ data }: any) => {
        const row = { ...data };
        createdInvoices.push(row);
        return row;
      }),
      aggregate: jest.fn(async ({ where }: any) => {
        if (where?.id) {
          const inv = createdInvoices.find((i) => i.id === where.id);
          return {
            total: String(inv?.total ?? 0),
            status: inv?.status ?? 'OPEN',
            paid: '0',
            credit: '0',
          };
        }
        return { count: '0' };
      }),
      findFirst: jest.fn(async (args: any) => {
        const where = args?.where ?? {};
        // Existing mid-cycle lookup carries kind=METERED.
        if (where.kind) return (overrides.existingMidCycle as any) ?? null;
        if (where.number) return null;
        if (where.id) return createdInvoices.find((i) => i.id === where.id) ?? null;
        return overrides.lastInvoice === undefined
          ? { total: 1000 }
          : overrides.lastInvoice;
      }),
    },
    platformUser: {
      findMany: jest.fn(async () => [{ email: 'ops@ecomate.test' }]),
    },
    auditLog: {
      findFirst: jest.fn(async () =>
        overrides.priorHardBreach ? { id: 'audit-1' } : null,
      ),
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
    createdInvoices,
    service: withActor(new CeilingService(audit as any, mail as any, pricing as any, invoices as any, billingMode as any, maxHeld as any, attachSqlFake(prisma, audit) as any)),
  };
}

describe('CeilingService', () => {
  it('ok below the soft ceiling: no invoice, no alert', async () => {
    // accrued = base fee 1000 + metered 50 x 10 = 1500; run rate 1000 (last
    // invoice); fixed total 1000 -> soft 3000, hard 11000 (floors are
    // headroom above the fixed total).
    const { service, invoices, mail, audit } = makeService({
      usage: { orders_per_month: 50 },
    });
    const result = await service.checkTenant('tenant-1');
    expect(result.state).toBe('ok');
    expect(result.accruedBdt).toBe(1500);
    expect(result.ceilings).toEqual({ runRateBdt: 1000, fixedTotalBdt: 1000, softBdt: 3000, hardBdt: 11000 });
    expect(invoices.createInvoice).not.toHaveBeenCalled();
    expect(mail.sendOpsAlert).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('soft breach + postpaid: one mid-cycle invoice, no operator alert', async () => {
    // accrued = base fee 1000 + metered 300 x 10 = 4000; run rate 1000 (last
    // invoice); fixed total 1000 -> soft 3000, hard 11000.
    const { service, invoices, mail, prisma, createdInvoices } = makeService({
      usage: { orders_per_month: 300 },
      postpaid: true,
    });
    const result = await service.checkTenant('tenant-1');
    expect(result.state).toBe('soft');
    expect(createdInvoices).toHaveLength(1);
    expect(result.midCycleInvoiceId).toBe(createdInvoices[0].id);
    expect(createdInvoices[0]).toEqual(
      expect.objectContaining({
        kind: 'METERED',
        notes: expect.stringContaining('Mid-cycle invoice'),
      }),
    );
    const metadata =
      typeof createdInvoices[0].metadata === 'string'
        ? JSON.parse(createdInvoices[0].metadata)
        : createdInvoices[0].metadata;
    expect(metadata.midCycle).toBe(true);
    expect(metadata.idempotencyKey).toContain('ceiling-mid-cycle:sub-1:');
    // Minted inside the ceiling tx under the advisory lock.
    expect(
      prisma.__sqlCalls.some((c: any) => /pg_advisory_xact_lock/.test(c.sql)),
    ).toBe(true);
    expect(invoices.createInvoice).not.toHaveBeenCalled();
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
    const lookup = prisma.__sqlCalls.find((c: any) =>
      /metadata @>/.test(c.sql) && /kind =/.test(c.sql),
    );
    expect(lookup.sql).toContain('status <> $2');
    expect(lookup.params).toContain('VOID');
  });

  it('hard breach: operator alert + audit row — and never a service pause', async () => {
    // accrued 12000 (1200 orders x 10) against an established run rate of 1000
    // (last invoice); fixed total 1000 -> soft 3000, hard 11000 -> hard breach. The alert goes to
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
    expect(result.ceilings).toEqual({ runRateBdt: 1000, fixedTotalBdt: 1000, softBdt: 3000, hardBdt: 11000 });
    expect(mail.sendOpsAlert).toHaveBeenCalledTimes(1);
    expect(mail.sendOpsAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'ops@ecomate.test',
        subject: 'Hard financial ceiling breached: Acme',
        // Name only — no tenant id / metric key in operator mail.
        text: expect.not.stringContaining('tenant-1'),
      }),
    );
    expect(mail.sendOpsAlert.mock.calls[0][0].text).not.toContain(
      'orders_per_month',
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'billing.ceiling.hard-breach' }),
    );
    expect(invoices.createInvoice).not.toHaveBeenCalled();
  });

  it('hard breach already recorded this period: no repeat alert, no fresh audit', async () => {
    // Regression: the ceiling job ticks repeatedly and a tenant
    // parked over the hard ceiling re-mailed every operator (and
    // wrote a fresh audit row) on every tick.
    const { service, mail, audit } = makeService({
      usage: { orders_per_month: 1200 },
      lastInvoice: { total: 1000 },
      postpaid: true,
      priorHardBreach: true,
    });
    const result = await service.checkTenant('tenant-1');
    expect(result.state).toBe('hard');
    expect(mail.sendOpsAlert).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('fixed total above the hard floor + ৳0 run rate + zero usage: ok, no alert', async () => {
    // Regression: Advanced + all add-ons fix more than the ৳10,000
    // hard floor while a ৳0-coupon last invoice anchors the run rate
    // at 0 — the tenant sat in permanent hard breach (operator mail
    // every period) with no usage at all. Floors are now headroom
    // above the fixed total.
    const { service, mail, audit } = makeService({
      usage: { orders_per_month: 0 },
      lastInvoice: { total: 0 },
      subscription: {
        planVersion: {
          interval: 'MONTHLY',
          graceDays: 7,
          price: 11743,
          pricing: {
            baseFee: { amount: 11743, currency: 'BDT' },
            metering: {
              metric: 'orders_per_month',
              included: 0,
              ratePerUnit: 10,
              minimumMonthly: null,
            },
          },
          plan: { name: 'Advanced' },
        },
      },
    });
    const result = await service.checkTenant('tenant-1');
    expect(result.state).toBe('ok');
    expect(result.accruedBdt).toBe(11743);
    expect(result.ceilings).toEqual({
      runRateBdt: 0,
      fixedTotalBdt: 11743,
      softBdt: 13743,
      hardBdt: 21743,
    });
    expect(mail.sendOpsAlert).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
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
