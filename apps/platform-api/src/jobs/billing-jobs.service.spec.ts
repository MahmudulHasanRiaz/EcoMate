import { BILLING_JOB_BATCH_SIZE, BillingJobsService } from './billing-jobs.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const DAY_MS = 86_400_000;

function planVersion(overrides: Record<string, unknown> = {}) {
  const plan = { id: 'plan-1', name: 'Growth', slug: 'growth', isFree: false, ...((overrides.plan as object) ?? {}) };
  return {
    id: 'pv-1',
    planId: 'plan-1',
    version: 1,
    price: 1000,
    currency: 'BDT',
    interval: 'MONTHLY',
    intervalDays: null,
    trialDays: 14,
    graceDays: 7,
    features: ['admin_products'],
    limits: { products: 100 },
    pricing: null,
    effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
    archivedAt: null,
    isDefault: true,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
    plan,
  };
}

function makeService() {
  const prisma: any = {
    subscription: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    tenant: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    invoice: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }: any) => ({ id: data.id ?? 'inv-sql', ...data })),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    invoiceLine: { create: jest.fn(async ({ data }: any) => ({ id: 'line-1', ...data })), findMany: jest.fn().mockResolvedValue([]) },
    creditNote: { findMany: jest.fn().mockResolvedValue([]), create: jest.fn(async ({ data }: any) => ({ id: 'note-1', ...data })), update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    payment: { findMany: jest.fn().mockResolvedValue([]) },
    auditLog: { create: jest.fn(async ({ data }: any) => ({ id: 'audit-1', ...data })), findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    planChangeRequest: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
    invoiceReminder: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'rem-1' }),
    },
    platformUser: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    subscriptionAddOn: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  prisma.invoiceReminder.findMany = jest.fn(async () => {
    const row = await prisma.invoiceReminder.findUnique({ where: {} });
    return row ? [row] : [];
  });
  prisma.invoiceReminder.findFirst = jest.fn(async () =>
    prisma.invoiceReminder.findUnique({ where: {} }),
  );
  prisma.subscriptionAddOn.findMany = jest.fn(async () => {
    const n = await prisma.subscriptionAddOn.count({ where: {} });
    return Array.from({ length: n }, (_, i) => ({
      id: `sao-${i}`,
      subscriptionId: 'sub-1',
      endedAt: null,
      meteringOverride: { metric: 'orders_per_month' },
      addOn: { metering: { metric: 'orders_per_month' } },
    }));
  });
  prisma.$transaction = jest.fn(async (arg: any) =>
    Array.isArray(arg) ? Promise.all(arg) : arg(prisma),
  );
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const invoices = {
    createInvoice: jest.fn().mockResolvedValue({
      id: 'inv-1',
      number: 'INV-2611-0001',
      total: 1150,
      currency: 'BDT',
    }),
  };
  const tenants = {
    updateStatus: jest.fn().mockResolvedValue({}),
  };
  const mail = {
    sendTrialEnding: jest.fn().mockResolvedValue({ delivered: true }),
    sendTrialExpired: jest.fn().mockResolvedValue({ delivered: true }),
    sendRenewalReminder: jest.fn().mockResolvedValue({ delivered: true }),
    sendInvoice: jest.fn().mockResolvedValue({ delivered: true }),
    sendOpsAlert: jest.fn().mockResolvedValue({ delivered: true }),
  };
  const settings = {
    getTrialDefaults: jest.fn().mockReturnValue({
      trialDays: 14,
      graceDays: 7,
      trialAddOnSlugs: null,
      trialEndPolicy: 'grace_then_suspend',
    }),
  };
  // Pricing resolution mirrors the real service's price-column fallback:
  // a version with no pricing doc bills its price as a fixed base fee.
  const pricing = {
    resolveForSubscription: jest.fn(
      async (_subscriptionId: string, version: any) => {
        const doc = version?.pricing ?? {};
        return {
          pricing: {
            ...doc,
            baseFee: doc.baseFee ?? {
              amount: version?.price ?? 0,
              currency: version?.currency ?? 'BDT',
            },
            billingCycle: doc.billingCycle ?? 'MONTHLY',
          },
          addOns: [],
          sources: {},
        };
      },
    ),
    fetchPeriodUsage: jest.fn().mockResolvedValue({}),
  };
  // SMTP worker's param (email-balance jobs). runAll runs those jobs too,
  // so the mock stubs their entry points with zero-count results.
  const emailBalance = {
    expireLots: jest.fn().mockResolvedValue({
      lotsExpired: 0,
      emailsExpired: 0,
      tenantsAffected: 0,
    }),
    warnExpiringLots: jest.fn().mockResolvedValue({ warningsSent: 0 }),
    reconcile: jest.fn().mockResolvedValue({ checked: 0, drifted: 0 }),
  };
  const smsBalance = {
    expireLots: jest.fn().mockResolvedValue({
      lotsExpired: 0,
      smsExpired: 0,
      tenantsAffected: 0,
    }),
    reconcile: jest.fn().mockResolvedValue({ checked: 0, drifted: 0 }),
  };
  const maxHeld = {
    snapshotPricedLimits: jest.fn().mockResolvedValue({
      tenantsChecked: 0,
      snapshotsRecorded: 0,
      errors: [],
    }),
    maxHeldForBilling: jest.fn().mockResolvedValue(null),
  };
  const ceilings = {
    checkTenant: jest.fn().mockResolvedValue({
      tenantId: 'tenant-1',
      metric: 'orders_per_month',
      state: 'ok',
      runRateBdt: 1000,
      accruedBdt: 100,
      ceilings: { runRateBdt: 1000, fixedTotalBdt: 0, softBdt: 2000, hardBdt: 10000 },
      postpaid: false,
      midCycleInvoiceId: null,
      midCycleInvoiceSkipped: null,
    }),
  };
  const margins = {
    getDashboard: jest.fn().mockResolvedValue({
      generatedAt: new Date().toISOString(),
      summary: {
        tenantCount: 2,
        tenantsWithData: 2,
        lossMakingCount: 1,
        marginBreachCount: 1,
        totalRevenueBdt: 4000,
        totalCostBdt: 2200,
        fleetMarginPct: 45,
        minimumMarginPct: 30,
        rateCardVersion: 1,
        commercialConfigVersion: 1,
        windowDays: 30,
      },
      alerts: [],
      tenants: [],
      notes: [],
    }),
  };
  const quotes = { expireDue: jest.fn().mockResolvedValue(0) };
  const retention = {
    runPlatformMediaCleanup: jest.fn().mockResolvedValue({
      deleted: 3,
      skippedReferenced: 1,
      errors: 0,
      cutoff: new Date().toISOString(),
      retentionMonths: 12,
    }),
  };
  // Trusted postpaid deposit: not trusted by default.
  const billingMode = {
    monthEndTopUp: jest.fn().mockResolvedValue(null),
    applyPaidDeposit: jest.fn().mockResolvedValue({ applied: 0 }),
  };
  return {
    prisma,
    audit,
    invoices,
    tenants,
    mail,
    pricing,
    settings,
    maxHeld,
    ceilings,
    margins,
    quotes,
    retention,
    billingMode,
    service: withActor(new BillingJobsService(
      audit as any,
      invoices as any,
      tenants as any,
      mail as any,
      settings as any,
      pricing as any,
      emailBalance as any,
      smsBalance as any,
      maxHeld as any,
      ceilings as any,
      margins as any,
      quotes as any,
      retention as any,
      undefined as any,
      billingMode as any,
      attachSqlFake(prisma, audit) as any,
    )),
  };
}

describe('BillingJobsService', () => {
  describe('trial-expiry', () => {
    it('reminds once before expiry, then invoices and moves to PAST_DUE', async () => {
      const { service, prisma, invoices, mail, audit } = makeService();
      const now = Date.now();
      const endingSoon = {
        id: 'sub-ending',
        tenantId: 'tenant-1',
        status: 'TRIAL',
        trialEndsAt: new Date(now + 2 * DAY_MS),
        tenant: {
          id: 'tenant-1',
          name: 'Acme',
          ownerEmail: 'owner@acme.test',
          status: 'TRIAL',
        },
        planVersion: planVersion(),
      };
      const expired = {
        id: 'sub-expired',
        tenantId: 'tenant-2',
        status: 'TRIAL',
        trialEndsAt: new Date(now - DAY_MS),
        tenant: {
          id: 'tenant-2',
          name: 'Beta',
          ownerEmail: 'owner@beta.test',
          status: 'TRIAL',
        },
        planVersion: planVersion(),
      };
      prisma.subscription.findMany
        .mockResolvedValueOnce([endingSoon])
        .mockResolvedValueOnce([expired]);

      const result = await service.runJob('trial-expiry');

      expect(result.counts).toEqual({
        trialsExpired: 1,
        invoicesCreated: 1,
        trialEndingReminders: 1,
        trialExpiredReminders: 0,
        trialPlansExpired: 0,
        freePeriodsStarted: 0,
      });
      expect(mail.sendTrialEnding).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'owner@acme.test' }),
      );
      expect(invoices.createInvoice).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: 'tenant-2',
          subscriptionId: 'sub-expired',
        }),
        undefined,
        undefined,
        { systemJob: 'billing-renewal-invoices' },
      );
      expect(prisma.tenant.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'tenant-2' },
          data: expect.objectContaining({
            status: 'PAST_DUE',
            graceEndsAt: expect.any(Date),
          }),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'billing.job.trial-expired' }),
      );
    });

    it('activates (not PAST_DUE) when prepaid credit settles the trial invoice PAID', async () => {
      const { service, prisma, invoices } = makeService();
      prisma.subscription.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 'sub-prepaid',
            tenantId: 'tenant-9',
            status: 'TRIAL',
            trialEndsAt: new Date(Date.now() - DAY_MS),
            tenant: {
              id: 'tenant-9',
              name: 'Prepaid',
              ownerEmail: 'owner@prepaid.test',
              status: 'TRIAL',
            },
            planVersion: planVersion(),
          },
        ]);
      invoices.createInvoice.mockResolvedValue({
        id: 'inv-paid',
        number: 'INV-2612-0009',
        total: 1150,
        currency: 'BDT',
        status: 'PAID',
      });

      const result = await service.runJob('trial-expiry');

      expect(result.counts.invoicesCreated).toBe(1);
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'ACTIVE', trialEndsAt: null }),
        }),
      );
      expect(prisma.tenant.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'PAST_DUE' }),
        }),
      );
    });

    it('does not remind twice for the same trial', async () => {
      const { service, prisma, mail } = makeService();
      prisma.subscription.findMany
        .mockResolvedValueOnce([
          {
            id: 'sub-1',
            tenantId: 'tenant-1',
            status: 'TRIAL',
            trialEndsAt: new Date(Date.now() + 2 * DAY_MS),
            tenant: {
              id: 'tenant-1',
              name: 'Acme',
              ownerEmail: 'owner@acme.test',
              status: 'TRIAL',
            },
            planVersion: planVersion(),
          },
        ])
        .mockResolvedValueOnce([]);
      prisma.invoiceReminder.findUnique.mockResolvedValue({ id: 'rem-1' });

      const result = await service.runJob('trial-expiry');

      expect(result.counts.trialEndingReminders).toBe(0);
      expect(mail.sendTrialEnding).not.toHaveBeenCalled();
    });

    it('rolls a free-plan trial to ACTIVE with no invoice', async () => {
      const { service, prisma, invoices } = makeService();
      prisma.subscription.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 'sub-free',
            tenantId: 'tenant-3',
            status: 'TRIAL',
            trialEndsAt: new Date(Date.now() - DAY_MS),
            tenant: {
              id: 'tenant-3',
              name: 'Free',
              ownerEmail: 'owner@free.test',
              status: 'TRIAL',
            },
            planVersion: planVersion({ price: 0 }),
          },
        ]);

      const result = await service.runJob('trial-expiry');

      expect(result.counts).toEqual({
        trialsExpired: 1,
        invoicesCreated: 0,
        trialEndingReminders: 0,
        trialExpiredReminders: 0,
        trialPlansExpired: 0,
        freePeriodsStarted: 0,
      });
      expect(invoices.createInvoice).not.toHaveBeenCalled();
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'ACTIVE' }),
        }),
      );
    });

    it('expires a trial-plan trial with NO invoice: PAST_DUE + grace + trial-expired mail', async () => {
      const { service, prisma, invoices, mail, audit } = makeService();
      prisma.subscription.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 'sub-trial-plan',
            tenantId: 'tenant-9',
            status: 'TRIAL',
            trialEndsAt: new Date(Date.now() - DAY_MS),
            tenant: {
              id: 'tenant-9',
              name: 'TrialShop',
              ownerEmail: 'owner@trial.test',
              status: 'TRIAL',
            },
            planVersion: planVersion({
              price: 0,
              plan: { name: 'Trial', slug: 'trial' },
            }),
          },
        ]);

      const result = await service.runJob('trial-expiry');

      expect(result.counts).toMatchObject({
        trialsExpired: 1,
        invoicesCreated: 0,
        trialPlansExpired: 1,
        trialExpiredReminders: 1,
      });
      // Nothing is billed: the tenant has not chosen a plan or an add-on.
      expect(invoices.createInvoice).not.toHaveBeenCalled();
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'sub-trial-plan' },
          data: { status: 'PAST_DUE' },
        }),
      );
      expect(prisma.tenant.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'tenant-9' },
          data: expect.objectContaining({
            status: 'PAST_DUE',
            graceEndsAt: expect.any(Date),
          }),
        }),
      );
      expect(mail.sendTrialExpired).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'owner@trial.test',
          graceEndsAt: expect.any(Date),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'billing.job.trial-expired',
          after: expect.objectContaining({ policy: 'grace_then_suspend' }),
        }),
      );
    });

    it('never auto-renews a trial-plan trial, even with freeMonths on the version', async () => {
      const { service, prisma, invoices } = makeService();
      prisma.subscription.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 'sub-trial-fm',
            tenantId: 'tenant-10',
            status: 'TRIAL',
            trialEndsAt: new Date(Date.now() - DAY_MS),
            freePeriodsRemaining: 2,
            tenant: {
              id: 'tenant-10',
              name: 'TrialFM',
              ownerEmail: 'owner@fm2.test',
              status: 'TRIAL',
            },
            planVersion: planVersion({
              price: 0,
              plan: { name: 'Trial', slug: 'trial' },
              pricing: {
                pricingVersion: 1,
                baseFee: { amount: 0, currency: 'BDT' },
                billingCycle: 'MONTHLY',
                freeMonths: 2,
              },
            }),
          },
        ]);

      const result = await service.runJob('trial-expiry');

      expect(result.counts).toMatchObject({
        trialsExpired: 1,
        invoicesCreated: 0,
        trialPlansExpired: 1,
        freePeriodsStarted: 0,
      });
      expect(invoices.createInvoice).not.toHaveBeenCalled();
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: 'PAST_DUE' } }),
      );
      expect(prisma.subscription.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'ACTIVE' }),
        }),
      );
    });

    it('suspends immediately at trial end under the suspend_immediately policy', async () => {
      const { service, prisma, invoices, mail, tenants, settings } =
        makeService();
      settings.getTrialDefaults.mockReturnValue({
        trialDays: 14,
        graceDays: 7,
        trialAddOnSlugs: null,
        trialEndPolicy: 'suspend_immediately',
      });
      prisma.subscription.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 'sub-trial-susp',
            tenantId: 'tenant-11',
            status: 'TRIAL',
            trialEndsAt: new Date(Date.now() - DAY_MS),
            tenant: {
              id: 'tenant-11',
              name: 'TrialSusp',
              ownerEmail: 'owner@susp.test',
              status: 'TRIAL',
            },
            planVersion: planVersion({
              price: 0,
              plan: { name: 'Trial', slug: 'trial' },
            }),
          },
        ]);

      const result = await service.runJob('trial-expiry');

      expect(result.counts).toMatchObject({
        trialsExpired: 1,
        invoicesCreated: 0,
        trialPlansExpired: 1,
      });
      expect(invoices.createInvoice).not.toHaveBeenCalled();
      expect(tenants.updateStatus).toHaveBeenCalledWith(
        'tenant-11',
        expect.objectContaining({ status: 'SUSPENDED' }),
        undefined,
        undefined,
        'billing-trial-expiry',
      );
      expect(mail.sendTrialExpired).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'owner@susp.test', graceEndsAt: null }),
      );
      // No PAST_DUE flip: suspension replaces the grace path entirely.
      expect(prisma.tenant.update).not.toHaveBeenCalled();
    });

    it('does not send the trial-expired mail twice for the same trial', async () => {
      const { service, prisma, mail } = makeService();
      prisma.subscription.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 'sub-trial-twice',
            tenantId: 'tenant-12',
            status: 'TRIAL',
            trialEndsAt: new Date(Date.now() - DAY_MS),
            tenant: {
              id: 'tenant-12',
              name: 'TrialTwice',
              ownerEmail: 'owner@twice.test',
              status: 'TRIAL',
            },
            planVersion: planVersion({
              price: 0,
              plan: { name: 'Trial', slug: 'trial' },
            }),
          },
        ]);
      prisma.invoiceReminder.findUnique.mockResolvedValue({ id: 'rem-1' });

      const result = await service.runJob('trial-expiry');

      expect(result.counts.trialExpiredReminders).toBe(0);
      expect(mail.sendTrialExpired).not.toHaveBeenCalled();
      expect(prisma.invoiceReminder.create).not.toHaveBeenCalled();
    });

    it('starts free months on trial expiry: ACTIVE, counter set, no invoice', async () => {
      const { service, prisma, invoices } = makeService();
      prisma.subscription.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 'sub-freemonths',
            tenantId: 'tenant-4',
            status: 'TRIAL',
            trialEndsAt: new Date(Date.now() - DAY_MS),
            freePeriodsRemaining: 0,
            tenant: {
              id: 'tenant-4',
              name: 'FreeMonths',
              ownerEmail: 'owner@fm.test',
              status: 'TRIAL',
            },
            planVersion: planVersion({
              pricing: {
                pricingVersion: 1,
                baseFee: { amount: 1000, currency: 'BDT' },
                billingCycle: 'MONTHLY',
                freeMonths: 2,
              },
            }),
          },
        ]);

      const result = await service.runJob('trial-expiry');

      expect(result.counts).toMatchObject({
        trialsExpired: 1,
        invoicesCreated: 0,
        freePeriodsStarted: 1,
      });
      expect(invoices.createInvoice).not.toHaveBeenCalled();
      // The period starting now IS the first free period — no decrement.
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'ACTIVE',
            freePeriodsRemaining: 2,
          }),
        }),
      );
      expect(prisma.tenant.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'ACTIVE' }),
        }),
      );
    });
  });

  describe('renewal-invoices', () => {
    function activeSub(overrides: Record<string, unknown> = {}) {
      return {
        id: 'sub-1',
        tenantId: 'tenant-1',
        status: 'ACTIVE',
        planVersionId: 'pv-1',
        currentPeriodStart: new Date(Date.now() - 28 * DAY_MS),
        currentPeriodEnd: new Date(Date.now() + 2 * DAY_MS),
        freePeriodsRemaining: 0,
        pendingPlanVersionId: null,
        pendingPlanVersion: null,
        pendingPlanEffectiveAt: null,
        tenant: {
          id: 'tenant-1',
          name: 'Acme',
          slug: 'acme',
          ownerEmail: 'owner@acme.test',
          status: 'ACTIVE',
        },
        planVersion: planVersion(),
        ...overrides,
      };
    }

    const METERED_VERSION = planVersion({
      price: 0,
      pricing: {
        pricingVersion: 1,
        baseFee: { amount: 0, currency: 'BDT' },
        billingCycle: 'MONTHLY',
        metering: {
          metric: 'orders_per_month',
          included: 0,
          ratePerUnit: 10,
          minimumMonthly: 500,
        },
      },
    });

    it('invoices a period ending soon and leaves the tenant ACTIVE', async () => {
      const { service, prisma, invoices } = makeService();
      prisma.subscription.findMany.mockResolvedValue([activeSub()]);

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.invoicesCreated).toBe(1);
      expect(result.counts.expiredToPastDue).toBe(0);
      expect(invoices.createInvoice).toHaveBeenCalledWith(
        expect.objectContaining({ subscriptionId: 'sub-1' }),
        undefined,
        undefined,
        { systemJob: 'billing-renewal-invoices' },
      );
      expect(prisma.tenant.update).not.toHaveBeenCalled();
    });

    it('waits for period end when a fixed plan has a metered add-on', async () => {
      const { service, prisma, invoices } = makeService();
      prisma.subscription.findMany.mockResolvedValue([activeSub()]);
      prisma.subscriptionAddOn.count.mockResolvedValue(1);

      const result = await service.runJob('renewal-invoices');

      expect(
        prisma.__sqlCalls.some(
          (c: any) =>
            c.sql.includes('"SubscriptionAddOn"') &&
            c.sql.includes('metering') &&
            c.params.includes('sub-1'),
        ),
      ).toBe(true);
      expect(result.counts.invoicesCreated).toBe(0);
      expect(invoices.createInvoice).not.toHaveBeenCalled();
    });

    it('sends the 30-day renewal reminder once per period (E2/E3)', async () => {
      const { service, prisma, mail } = makeService();
      const periodEnd = new Date(Date.now() + 20 * DAY_MS);
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({ currentPeriodEnd: periodEnd }),
      ]);
      prisma.invoiceReminder.findUnique.mockResolvedValue(null);

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.renewalReminders).toBe(1);
      expect(mail.sendRenewalReminder).toHaveBeenCalledWith({
        to: 'owner@acme.test',
        tenantName: 'Acme',
        planName: 'Growth',
        periodEndsAt: periodEnd,
      });
      expect(prisma.invoiceReminder.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tenantId: 'tenant-1',
          kind: 'RENEWAL_REMINDER',
          referenceId: `sub-1:${periodEnd.toISOString().slice(0, 10)}`,
        }),
      });
    });

    it('skips the renewal reminder when one was already sent for the period', async () => {
      const { service, prisma, mail } = makeService();
      prisma.subscription.findMany.mockResolvedValue([activeSub()]);
      prisma.invoiceReminder.findUnique.mockResolvedValue({
        id: 'rem-1',
      });

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.renewalReminders).toBe(0);
      expect(mail.sendRenewalReminder).not.toHaveBeenCalled();
    });

    it('moves an ended period to PAST_DUE with a grace window', async () => {
      const { service, prisma } = makeService();
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({ currentPeriodEnd: new Date(Date.now() - DAY_MS) }),
      ]);

      const result = await service.runJob('renewal-invoices');

      expect(result.counts).toMatchObject({
        invoicesCreated: 1,
        expiredToPastDue: 1,
      });
      expect(prisma.tenant.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'PAST_DUE',
            graceEndsAt: expect.any(Date),
          }),
        }),
      );
    });

    it('does not create a second invoice when one is already open', async () => {
      const { service, prisma, invoices } = makeService();
      prisma.subscription.findMany.mockResolvedValue([activeSub()]);
      prisma.invoice.findFirst.mockResolvedValue({ id: 'inv-open' });

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.invoicesCreated).toBe(0);
      expect(invoices.createInvoice).not.toHaveBeenCalled();
    });

    it('rolls the period and never PAST_DUEs when prepaid credit paid the renewal', async () => {
      const { service, prisma, invoices } = makeService();
      const periodEnd = new Date(Date.now() - DAY_MS);
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({ currentPeriodEnd: periodEnd }),
      ]);
      invoices.createInvoice.mockResolvedValue({
        id: 'inv-paid',
        number: 'INV-2612-0010',
        total: 1150,
        currency: 'BDT',
        status: 'PAID',
      });

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.invoicesCreated).toBe(1);
      expect(result.counts.expiredToPastDue).toBe(0);
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'ACTIVE',
            currentPeriodStart: periodEnd,
          }),
        }),
      );
      expect(prisma.tenant.update).not.toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'PAST_DUE' }),
        }),
      );
    });

    it('does not re-bill when a PAID renewal invoice already covers the next period', async () => {
      const { service, prisma, invoices } = makeService();
      const periodEnd = new Date(Date.now() - DAY_MS);
      const nextEnd = new Date(periodEnd.getTime() + 30 * DAY_MS);
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({ currentPeriodEnd: periodEnd }),
      ]);
      prisma.invoice.findFirst.mockResolvedValue({
        id: 'inv-paid',
        status: 'PAID',
        periodStart: periodEnd,
        periodEnd: nextEnd,
      });

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.invoicesCreated).toBe(0);
      expect(result.counts.expiredToPastDue).toBe(0);
      expect(invoices.createInvoice).not.toHaveBeenCalled();
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'ACTIVE',
            currentPeriodStart: periodEnd,
            currentPeriodEnd: nextEnd,
          }),
        }),
      );
    });

    it('applies a pending plan change before invoicing the new price', async () => {
      const { service, prisma, invoices, audit } = makeService();
      const pending = planVersion({ price: 2500, plan: { name: 'Scale' } });
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({
          pendingPlanVersionId: 'pv-2',
          pendingPlanVersion: pending,
          pendingPlanEffectiveAt: new Date(Date.now() + 2 * DAY_MS),
        }),
      ]);

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.pendingApplied).toBe(1);
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            planVersionId: 'pv-2',
            pendingPlanVersionId: null,
          }),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'tenant.plan.change',
          after: expect.objectContaining({ source: 'pending-plan-change' }),
        }),
      );
      const lines = invoices.createInvoice.mock.calls[0][0].lines;
      expect(lines[0].unitPrice).toBe(2500);
    });

    it('does not bill a metered plan before the period ends', async () => {
      const { service, prisma, invoices, pricing } = makeService();
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({ planVersion: METERED_VERSION }),
      ]);

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.invoicesCreated).toBe(0);
      expect(invoices.createInvoice).not.toHaveBeenCalled();
      expect(pricing.fetchPeriodUsage).not.toHaveBeenCalled();
    });

    it('bills a metered period at period end: max(minimum, usage)', async () => {
      const { service, prisma, invoices, pricing } = makeService();
      const ended = activeSub({
        planVersion: METERED_VERSION,
        currentPeriodEnd: new Date(Date.now() - DAY_MS),
      });
      prisma.subscription.findMany.mockResolvedValue([ended]);
      pricing.fetchPeriodUsage.mockResolvedValue({ orders_per_month: 30 });

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.invoicesCreated).toBe(1);
      expect(result.counts.expiredToPastDue).toBe(1);
      expect(pricing.fetchPeriodUsage).toHaveBeenCalledWith(
        'tenant-1',
        'acme',
        ended.currentPeriodStart,
        ended.currentPeriodEnd,
      );
      const input = invoices.createInvoice.mock.calls[0][0];
      expect(input.kind).toBe('METERED');
      expect(input.periodStart).toEqual(ended.currentPeriodStart);
      expect(input.periodEnd).toEqual(ended.currentPeriodEnd);
      // 30 orders × ৳10 = ৳300, floored at the ৳500 minimum.
      const total = input.lines.reduce(
        (sum: number, line: any) => sum + line.unitPrice * line.quantity,
        0,
      );
      expect(total).toBe(500);
      // The trace records the minimum that was applied (৳500), not a flag.
      expect(input.metadata).toEqual(
        expect.objectContaining({ minimumApplied: 500 }),
      );
    });

    it('records an error and retries later when the usage fetch fails', async () => {
      const { service, prisma, invoices, pricing } = makeService();
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({
          planVersion: METERED_VERSION,
          currentPeriodEnd: new Date(Date.now() - DAY_MS),
        }),
      ]);
      pricing.fetchPeriodUsage.mockRejectedValue(
        new Error('backend unreachable'),
      );

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.invoicesCreated).toBe(0);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('usage unavailable');
      expect(invoices.createInvoice).not.toHaveBeenCalled();
      // Never billed from a guessed number — and not moved to PAST_DUE.
      expect(prisma.tenant.update).not.toHaveBeenCalled();
    });

    it('does not create a second METERED invoice for the same period', async () => {
      const { service, prisma, invoices, pricing } = makeService();
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({
          planVersion: METERED_VERSION,
          currentPeriodEnd: new Date(Date.now() - DAY_MS),
        }),
      ]);
      pricing.fetchPeriodUsage.mockResolvedValue({ orders_per_month: 120 });
      prisma.invoice.findFirst.mockResolvedValue({ id: 'inv-open-metered' });

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.invoicesCreated).toBe(0);
      expect(invoices.createInvoice).not.toHaveBeenCalled();
    });

    it('trusted tenant: month-end invoice adds the deposit top-up line, untaxed', async () => {
      const { service, prisma, invoices, pricing, billingMode } =
        makeService();
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({
          planVersion: METERED_VERSION,
          currentPeriodEnd: new Date(Date.now() - DAY_MS),
        }),
      ]);
      // 120 orders × ৳10 = ৳1200 month bill; 900 held → 300 top-up.
      pricing.fetchPeriodUsage.mockResolvedValue({ orders_per_month: 120 });
      billingMode.monthEndTopUp.mockResolvedValue({
        requiredDeposit: 1200,
        depositTopUpDue: 300,
        totalDue: 1500,
        newPeak: 1200,
        depositHeld: 900,
        unpaidDepositDue: 0,
      });

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.invoicesCreated).toBe(1);
      expect(billingMode.monthEndTopUp).toHaveBeenCalledWith('tenant-1', 1200);
      const input = invoices.createInvoice.mock.calls[0][0];
      expect(input.nonTaxableAmount).toBe(300);
      expect(input.lines).toContainEqual({
        description:
          'Security deposit top-up (held — equals your highest monthly bill)',
        quantity: 1,
        unitPrice: 300,
      });
      expect(input.metadata).toMatchObject({
        trustedDepositAmount: 300,
        trustedDepositKind: 'topup',
        usageBill: 1200,
        requiredDeposit: 1200,
      });
    });

    it('trusted tenant: remainder 0 after mid-cycle credit still invoices the top-up', async () => {
      const { service, prisma, invoices, pricing, billingMode } =
        makeService();
      const trustedSub = activeSub({
        planVersion: METERED_VERSION,
        currentPeriodEnd: new Date(Date.now() - DAY_MS),
      });
      prisma.subscription.findMany.mockResolvedValue([trustedSub]);
      pricing.fetchPeriodUsage.mockResolvedValue({ orders_per_month: 120 });
      // Mid-cycle invoices already billed the whole ৳1200 usage.
      prisma.invoice.findMany.mockResolvedValue([{
        id: 'inv-mid',
        subscriptionId: 'sub-1',
        status: 'OPEN',
        kind: 'METERED',
        subtotal: 1200,
        periodStart: trustedSub.currentPeriodStart,
        metadata: { midCycle: true },
      }]);
      billingMode.monthEndTopUp.mockResolvedValue({
        requiredDeposit: 1200,
        depositTopUpDue: 300,
        totalDue: 1500,
        newPeak: 1200,
        depositHeld: 900,
        unpaidDepositDue: 0,
      });

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.invoicesCreated).toBe(1);
      expect(result.counts.zeroBillRolls ?? 0).toBe(0);
      const input = invoices.createInvoice.mock.calls[0][0];
      // Discount capped at the usage total — never eats the deposit.
      expect(input.discount).toBe(1200);
      expect(input.nonTaxableAmount).toBe(300);
    });

    it('trusted tenant: an existing final invoice means no peak update on retry', async () => {
      const { service, prisma, invoices, pricing, billingMode } =
        makeService();
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({
          planVersion: METERED_VERSION,
          currentPeriodEnd: new Date(Date.now() - DAY_MS),
        }),
      ]);
      pricing.fetchPeriodUsage.mockResolvedValue({ orders_per_month: 120 });
      prisma.invoice.findFirst.mockResolvedValue({
        id: 'inv-open-metered',
        status: 'OPEN',
      });

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.invoicesCreated).toBe(0);
      expect(invoices.createInvoice).not.toHaveBeenCalled();
      expect(billingMode.monthEndTopUp).not.toHaveBeenCalled();
    });

    it('rolls a zero-bill metered period with no invoice', async () => {
      const { service, prisma, invoices, pricing } = makeService();
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({
          planVersion: planVersion({
            price: 0,
            pricing: {
              pricingVersion: 1,
              baseFee: { amount: 0, currency: 'BDT' },
              billingCycle: 'MONTHLY',
              metering: {
                metric: 'orders_per_month',
                included: 0,
                ratePerUnit: 10,
                minimumMonthly: null,
              },
            },
          }),
          currentPeriodEnd: new Date(Date.now() - DAY_MS),
        }),
      ]);
      pricing.fetchPeriodUsage.mockResolvedValue({ orders_per_month: 0 });

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.zeroBillRolls).toBe(1);
      expect(result.counts.invoicesCreated).toBe(0);
      expect(invoices.createInvoice).not.toHaveBeenCalled();
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            currentPeriodStart: expect.any(Date),
            currentPeriodEnd: expect.any(Date),
          }),
        }),
      );
    });

    it('consumes a free month on renewal with no invoice (fixed plan)', async () => {
      const { service, prisma, invoices } = makeService();
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({ freePeriodsRemaining: 2 }),
      ]);

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.freePeriodsConsumed).toBe(1);
      expect(result.counts.invoicesCreated).toBe(0);
      expect(invoices.createInvoice).not.toHaveBeenCalled();
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            freePeriodsRemaining: 1,
          }),
        }),
      );
    });

    it('consumes a free month for a metered plan without reading usage', async () => {
      const { service, prisma, invoices, pricing } = makeService();
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({
          planVersion: METERED_VERSION,
          currentPeriodEnd: new Date(Date.now() - DAY_MS),
          freePeriodsRemaining: 1,
        }),
      ]);

      const result = await service.runJob('renewal-invoices');

      expect(result.counts.freePeriodsConsumed).toBe(1);
      expect(pricing.fetchPeriodUsage).not.toHaveBeenCalled();
      expect(invoices.createInvoice).not.toHaveBeenCalled();
    });

    it('uses a 1-day lead for a 7-day cycle', async () => {
      const { service, prisma, invoices } = makeService();
      const weekly = planVersion({
        interval: 'CUSTOM',
        intervalDays: 7,
      });
      // Period ends in 2 days: outside the 1-day lead, no invoice yet.
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({ planVersion: weekly }),
      ]);

      const skipped = await service.runJob('renewal-invoices');
      expect(skipped.counts.invoicesCreated).toBe(0);

      // Period ends in 12 hours: inside the lead, invoice now.
      prisma.subscription.findMany.mockResolvedValue([
        activeSub({
          planVersion: weekly,
          currentPeriodEnd: new Date(Date.now() + 12 * 3_600_000),
        }),
      ]);
      const invoiced = await service.runJob('renewal-invoices');
      expect(invoiced.counts.invoicesCreated).toBe(1);
      expect(invoices.createInvoice).toHaveBeenCalledTimes(1);
    });
  });

  describe('reminders', () => {
    it('sends DUE_SOON and OVERDUE once each and skips far-future invoices', async () => {
      const { service, prisma, mail } = makeService();
      const now = Date.now();
      prisma.invoice.findMany.mockResolvedValue([
        {
          id: 'inv-soon',
          status: 'OPEN',
          number: 'INV-1',
          tenantId: 'tenant-1',
          total: 1000,
          currency: 'BDT',
          dueAt: new Date(now + 2 * DAY_MS),
          periodStart: null,
          periodEnd: null,
          tenant: {
            id: 'tenant-1',
            name: 'Acme',
            ownerEmail: 'owner@acme.test',
            status: 'ACTIVE',
          },
        },
        {
          id: 'inv-overdue',
          status: 'OPEN',
          number: 'INV-2',
          tenantId: 'tenant-2',
          total: 2000,
          currency: 'BDT',
          dueAt: new Date(now - DAY_MS),
          periodStart: null,
          periodEnd: null,
          tenant: {
            id: 'tenant-2',
            name: 'Beta',
            ownerEmail: 'owner@beta.test',
            status: 'PAST_DUE',
          },
        },
        {
          id: 'inv-far',
          status: 'OPEN',
          number: 'INV-3',
          tenantId: 'tenant-3',
          total: 3000,
          currency: 'BDT',
          // Outside the 30-day renewal-notice window (E2/E3).
          dueAt: new Date(now + 31 * DAY_MS),
          periodStart: null,
          periodEnd: null,
          tenant: {
            id: 'tenant-3',
            name: 'Gamma',
            ownerEmail: 'owner@gamma.test',
            status: 'ACTIVE',
          },
        },
      ]);

      const result = await service.runJob('reminders');

      expect(result.counts).toEqual({ dueSoon: 1, overdue: 1 });
      expect(mail.sendInvoice).toHaveBeenCalledTimes(2);
      expect(prisma.invoiceReminder.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tenantId: 'tenant-1',
          kind: 'DUE_SOON',
          referenceId: 'inv-soon',
        }),
      });
      expect(prisma.invoiceReminder.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tenantId: 'tenant-2',
          kind: 'OVERDUE',
          referenceId: 'inv-overdue',
        }),
      });
    });
  });

  describe('grace-suspend', () => {
    it('suspends past-grace tenants and cancels long-suspended ones', async () => {
      const { service, prisma, tenants } = makeService();
      prisma.tenant.findMany
        .mockResolvedValueOnce([{ id: 'tenant-1', slug: 'acme' }])
        .mockResolvedValueOnce([{ id: 'tenant-2' }]);

      const result = await service.runJob('grace-suspend');

      expect(result.counts).toEqual({ suspended: 1, cancelled: 1 });
      expect(tenants.updateStatus).toHaveBeenCalledWith(
        'tenant-1',
        expect.objectContaining({ status: 'SUSPENDED' }),
        undefined,
        undefined,
        'billing-grace-suspend',
      );
      expect(tenants.updateStatus).toHaveBeenCalledWith(
        'tenant-2',
        expect.objectContaining({ status: 'CANCELLED' }),
        undefined,
        undefined,
        'billing-grace-suspend',
      );
    });
  });

  describe('cancel-at-period-end', () => {
    it('cancels subscriptions whose period ended and skips deleted tenants', async () => {
      const { service, prisma, audit } = makeService();
      prisma.subscription.findMany.mockResolvedValue([
        {
          id: 'sub-1',
          tenantId: 'tenant-1',
          tenant: { id: 'tenant-1', status: 'ACTIVE' },
        },
        {
          id: 'sub-2',
          tenantId: 'tenant-2',
          tenant: { id: 'tenant-2', status: 'DELETED' },
        },
      ]);

      const result = await service.runJob('cancel-at-period-end');

      expect(result.counts).toEqual({ cancelled: 1 });
      expect(prisma.subscription.update).toHaveBeenCalledTimes(1);
      expect(prisma.tenant.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'tenant-1' },
          data: { status: 'CANCELLED' },
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'billing.job.cancelled-at-period-end',
        }),
      );
    });
  });

  describe('runAll / status', () => {
    it('runs every job and records the last runs', async () => {
      const { service } = makeService();
      const results = await service.runAll();

      expect(results).toHaveLength(15);
      expect(results.map((r) => r.job)).toEqual([
        'trial-expiry',
        'renewal-invoices',
        'reminders',
        'grace-suspend',
        'cancel-at-period-end',
        'email-balance-expiry',
        'email-balance-reconcile',
        'sms-balance-expiry',
        'sms-balance-reconcile',
        'held-limit-snapshots',
        'ceiling-check',
        'margin-summary',
        'margin-alerts',
        'quote-expiry',
        'media-retention',
      ]);
      const status = service.status();
      expect(status.jobs).toHaveLength(15);
      expect(status.jobs.every((j) => j.lastRunAt !== null)).toBe(true);
    });
  });

  describe('scan bounds', () => {
    it('bounds every scan with take + an orderBy on the date column', async () => {
      const { service, prisma } = makeService();
      await service.runAll();

      const subScans = prisma.__sqlCalls.filter(
        (c: any) => c.sql.includes('FROM "Subscription"') && /LIMIT/i.test(c.sql),
      );
      expect(subScans.length).toBeGreaterThanOrEqual(5);
      for (const c of subScans) {
        expect(c.params).toContain(BILLING_JOB_BATCH_SIZE);
        expect(c.sql).toMatch(/ORDER BY/i);
      }
      expect(subScans.some((c: any) => /ORDER BY[^;]*trialEndsAt/i.test(c.sql))).toBe(true);
      expect(subScans.some((c: any) => /ORDER BY[^;]*currentPeriodEnd/i.test(c.sql))).toBe(true);

      const tenantScans = prisma.__sqlCalls.filter(
        (c: any) => c.sql.includes('FROM "Tenant"') && /LIMIT/i.test(c.sql),
      );
      expect(tenantScans.length).toBeGreaterThanOrEqual(2);
      expect(tenantScans.some((c: any) => /ORDER BY[^;]*graceEndsAt/i.test(c.sql))).toBe(true);
      expect(tenantScans.some((c: any) => /ORDER BY[^;]*suspendedAt/i.test(c.sql))).toBe(true);
    });

    it('pushes the dueAt window into the reminders query', async () => {
      const { service, prisma } = makeService();
      const before = Date.now();
      await service.runJob('reminders');
      const after = Date.now();

      const call = prisma.__sqlCalls.find(
        (c: any) => c.sql.includes('FROM "Invoice"') && c.sql.includes('dueAt'),
      );
      expect(call.sql).toMatch(/ORDER BY[^;]*dueAt/i);
      expect(call.params).toContain(BILLING_JOB_BATCH_SIZE);
      expect(call.params).toContain('OPEN');
      const lteParam = call.params.find(
        (v: any) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v),
      );
      const lte = new Date(lteParam + 'Z');
      expect(lte.getTime()).toBeGreaterThanOrEqual(before + 30 * DAY_MS - 1000);
      expect(lte.getTime()).toBeLessThanOrEqual(after + 30 * DAY_MS + 1000);
    });

    it('warns when a scan hits the batch cap', async () => {
      const { service, prisma } = makeService();
      const warn = jest.spyOn((service as any).logger, 'warn');
      const pastGrace = Array.from({ length: BILLING_JOB_BATCH_SIZE }, (_, i) => ({
        id: `tenant-${i}`,
        slug: `tenant-${i}`,
      }));
      prisma.tenant.findMany
        .mockResolvedValueOnce(pastGrace)
        .mockResolvedValueOnce([]);

      await service.runJob('grace-suspend');

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('hit the 500-row cap'),
      );
      warn.mockRestore();
    });

    it('does not warn when scans are under the cap', async () => {
      const { service } = makeService();
      const warn = jest.spyOn((service as any).logger, 'warn');
      await service.runAll();
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  describe('2C enforcement jobs', () => {
    it('held-limit-snapshots delegates to MaxHeldService and reports counts', async () => {
      const { service, maxHeld } = makeService();
      maxHeld.snapshotPricedLimits.mockResolvedValueOnce({
        tenantsChecked: 2,
        snapshotsRecorded: 3,
        errors: [],
      });
      const result = await service.runJob('held-limit-snapshots');
      expect(maxHeld.snapshotPricedLimits).toHaveBeenCalledTimes(1);
      expect(result.counts).toMatchObject({
        tenantsChecked: 2,
        snapshotsRecorded: 3,
        snapshotErrors: 0,
      });
      expect(result.errors).toEqual([]);
    });

    it('ceiling-check skips fixed plans, checks metered ones, counts breaches', async () => {
      const { service, prisma, ceilings } = makeService();
      const metered = {
        tenantId: 'tenant-1',
        tenant: { status: 'ACTIVE' },
        planVersion: {
          pricing: {
            baseFee: { amount: 1000, currency: 'BDT' },
            metering: { metric: 'orders_per_month', included: 0, ratePerUnit: 5, minimumMonthly: null },
          },
        },
      };
      const fixed = {
        tenantId: 'tenant-2',
        tenant: { status: 'ACTIVE' },
        planVersion: { pricing: { baseFee: { amount: 1000, currency: 'BDT' } } },
      };
      prisma.subscription.findMany.mockResolvedValueOnce([metered, fixed]);
      ceilings.checkTenant.mockResolvedValueOnce({
        tenantId: 'tenant-1',
        metric: 'orders_per_month',
        state: 'soft',
        runRateBdt: 1000,
        accruedBdt: 2500,
        ceilings: { runRateBdt: 1000, fixedTotalBdt: 0, softBdt: 2000, hardBdt: 10000 },
        postpaid: true,
        midCycleInvoiceId: 'inv-mid',
        midCycleInvoiceSkipped: null,
      });
      const result = await service.runJob('ceiling-check');
      expect(ceilings.checkTenant).toHaveBeenCalledTimes(1);
      expect(ceilings.checkTenant).toHaveBeenCalledWith('tenant-1');
      expect(result.counts).toMatchObject({
        checked: 1,
        softBreached: 1,
        midCycleInvoices: 1,
        hardBreached: 0,
      });
    });

    it('ceiling-check never pauses service: a hard breach only counts, no suspend call', async () => {
      const { service, prisma, ceilings, tenants } = makeService();
      prisma.subscription.findMany.mockResolvedValueOnce([
        {
          tenantId: 'tenant-1',
          tenant: { status: 'ACTIVE' },
          planVersion: {
            pricing: {
              baseFee: { amount: 1000, currency: 'BDT' },
              metering: { metric: 'orders_per_month', included: 0, ratePerUnit: 5, minimumMonthly: null },
            },
          },
        },
      ]);
      ceilings.checkTenant.mockResolvedValueOnce({
        tenantId: 'tenant-1',
        metric: 'orders_per_month',
        state: 'hard',
        runRateBdt: 1000,
        accruedBdt: 12000,
        ceilings: { runRateBdt: 1000, fixedTotalBdt: 0, softBdt: 2000, hardBdt: 10000 },
        postpaid: true,
        midCycleInvoiceId: null,
        midCycleInvoiceSkipped: null,
      });
      const result = await service.runJob('ceiling-check');
      expect(result.counts).toMatchObject({ hardBreached: 1 });
      expect(tenants.updateStatus).not.toHaveBeenCalled();
    });

    it('margin-summary runs once a day and mails operators', async () => {
      const { service, prisma, mail } = makeService();
      prisma.platformUser.findMany.mockResolvedValueOnce([
        { email: 'ops@example.com' },
      ]);
      const first = await service.runJob('margin-summary');
      expect(first.counts.summariesSent).toBe(1);
      expect(mail.sendOpsAlert).toHaveBeenCalledTimes(1);
      expect(mail.sendOpsAlert).toHaveBeenCalledWith(
        expect.objectContaining({ subject: 'EcoMate daily margin summary' }),
      );
      const second = await service.runJob('margin-summary');
      expect(second.counts.skipped).toBe(1);
      expect(mail.sendOpsAlert).toHaveBeenCalledTimes(1);
    });

    it('margin-alerts dedupes CRITICAL alerts once per tenant per day', async () => {
      const { service, prisma, margins, mail } = makeService();
      margins.getDashboard.mockResolvedValueOnce({
        generatedAt: new Date().toISOString(),
        summary: { tenantCount: 1, tenantsWithData: 1, lossMakingCount: 1, marginBreachCount: 0, totalRevenueBdt: 100, totalCostBdt: 200, fleetMarginPct: -100, minimumMarginPct: 30, rateCardVersion: 1, commercialConfigVersion: 1, windowDays: 30 },
        alerts: [
          { severity: 'CRITICAL', kind: 'LOSS_MAKING', tenantId: 'tenant-1', tenantName: 'Loss Co', message: 'Loss Co is loss-making (margin -100%).' },
        ],
        tenants: [],
        notes: [],
      });
      prisma.platformUser.findMany.mockResolvedValueOnce([
        { email: 'ops@example.com' },
      ]);
      const result = await service.runJob('margin-alerts');
      expect(result.counts.alertsSent).toBe(1);
      expect(prisma.invoiceReminder.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ kind: 'MARGIN_CRITICAL' }),
        }),
      );
      expect(mail.sendOpsAlert).toHaveBeenCalledTimes(1);
    });

    it('quote-expiry expires stale quotes', async () => {
      const { service, quotes } = makeService();
      quotes.expireDue.mockResolvedValueOnce(3);
      const result = await service.runJob('quote-expiry');
      expect(result.counts.quotesExpired).toBe(3);
    });

    it('metered renewal credits mid-cycle invoices and excludes them from the idempotency guard', async () => {
      const { service, prisma, invoices, maxHeld, pricing } = makeService();
      const now = new Date();
      const periodStart = new Date(now.getTime() - 30 * DAY_MS);
      const periodEnd = now;
      const sub = {
        id: 'sub-1',
        tenantId: 'tenant-1',
        status: 'ACTIVE',
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
        trialEndsAt: null,
        freePeriodsRemaining: 0,
        planVersionId: 'pv-1',
        pendingPlanVersionId: null,
        pendingPlanVersion: null,
        pendingPlanEffectiveAt: null,
        tenant: { id: 'tenant-1', name: 'Acme', slug: 'acme', ownerEmail: 'owner@acme.test', status: 'ACTIVE' },
        planVersion: {
          ...planVersion({
            pricing: {
              baseFee: { amount: 1000, currency: 'BDT' },
              metering: { metric: 'orders_per_month', included: 0, ratePerUnit: 5, minimumMonthly: null },
              pricedLimits: [{ limitKey: 'staff_users', included: 10, unitPrice: 50 }],
            },
            plan: { name: 'Growth' },
          }),
        },
      };
      prisma.subscription.findMany.mockResolvedValueOnce([sub]);
      pricing.fetchPeriodUsage.mockResolvedValueOnce({
        orders_per_month: 0,
        staff_users: 12,
      });
      prisma.invoice.findMany.mockResolvedValueOnce([{
        id: 'inv-mid',
        subscriptionId: 'sub-1',
        status: 'OPEN',
        kind: 'METERED',
        subtotal: 500,
        periodStart,
        metadata: { midCycle: true },
      }]);
      // No existing FINAL metered invoice for the period (mid-cycle is
      // excluded from the guard, so findFirst returns null).
      prisma.invoice.findFirst.mockResolvedValueOnce(null);
      maxHeld.maxHeldForBilling.mockResolvedValueOnce(12);
      const result = await service.runJob('renewal-invoices');
      expect(result.errors).toEqual([]);
      expect(invoices.createInvoice).toHaveBeenCalledTimes(1);
      const call = invoices.createInvoice.mock.calls[0][0];
      // Computed total: base 1000 + metered (usage {} → 0 orders → 0) +
      // priced-limit (12−10)×50 = 100 → 1100; mid-cycle credit 500.
      expect(call.discount).toBe(500);
      expect(call.metadata).toMatchObject({ midCycleCredit: 500 });
      expect(call.kind).toBe('METERED');
    });

    it('metered renewal fails closed when a priced limit has no held snapshot', async () => {
      const { service, prisma, invoices, maxHeld } = makeService();
      const now = new Date();
      const sub = {
        id: 'sub-1',
        tenantId: 'tenant-1',
        status: 'ACTIVE',
        currentPeriodStart: new Date(now.getTime() - 30 * DAY_MS),
        currentPeriodEnd: now,
        trialEndsAt: null,
        freePeriodsRemaining: 0,
        planVersionId: 'pv-1',
        pendingPlanVersionId: null,
        pendingPlanVersion: null,
        pendingPlanEffectiveAt: null,
        tenant: { id: 'tenant-1', name: 'Acme', slug: 'acme', ownerEmail: 'owner@acme.test', status: 'ACTIVE' },
        planVersion: {
          ...planVersion({
            pricing: {
              baseFee: { amount: 1000, currency: 'BDT' },
              metering: { metric: 'orders_per_month', included: 0, ratePerUnit: 5, minimumMonthly: null },
              pricedLimits: [{ limitKey: 'staff_users', included: 10, unitPrice: 50 }],
            },
            plan: { name: 'Growth' },
          }),
        },
      };
      prisma.subscription.findMany.mockResolvedValueOnce([sub]);
      prisma.invoice.findMany.mockResolvedValueOnce([]);
      maxHeld.maxHeldForBilling.mockResolvedValueOnce(null);
      const result = await service.runJob('renewal-invoices');
      expect(invoices.createInvoice).not.toHaveBeenCalled();
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('No held reading for priced limit');
    });
  });

  describe('media-retention (Slice 3)', () => {
    it('runs the platform media cleanup and reports its counts', async () => {
      const { service, retention } = makeService();
      const result = await service.runJob('media-retention');
      expect(retention.runPlatformMediaCleanup).toHaveBeenCalledTimes(1);
      expect(result.errors).toEqual([]);
      expect(result.counts).toMatchObject({
        mediaAssetsDeleted: 3,
        mediaAssetsSkippedReferenced: 1,
        mediaRetentionMonths: 12,
      });
    });

    it('reports an error when the retention service is not wired up', async () => {
      const { service } = makeService();
      (service as any).retention = undefined;
      const result = await service.runJob('media-retention');
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatch(/not wired up/);
    });
  });
});
