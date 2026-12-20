import { BadRequestException, ConflictException } from '@nestjs/common';
import { TenantsService } from './tenants.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const TENANT_ID = '33333333-3333-4333-8333-333333333333';
const prisma: any = {
  tenant: {
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
    groupBy: jest.fn(),
  },
  planVersion: {
    findUnique: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
  },
  tenantDomain: {
    findMany: jest.fn().mockResolvedValue([]),
    findUnique: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'dom-1', ...data })),
    update: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  invoice: {
    findUnique: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'inv-1', ...data })),
    update: jest.fn().mockResolvedValue({}),
  },
  invoiceLine: {
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'line-1', ...data })),
  },
  payment: { findMany: jest.fn().mockResolvedValue([]) },
  subscription: {
    findUnique: jest.fn(),
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'sub-1', ...data })),
    update: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn(),
  },
  subscriptionAddOn: {
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  creditNote: {
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockResolvedValue({ id: 'note-1' }),
    update: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  signupRequest: {
    create: jest.fn(),
  },
  provisioningJob: {
    findFirst: jest.fn(),
  },
  $queryRawUnsafe: jest.fn(async () => [{ id: 'sub-1' }]),
  // Array form (batch) and callback form (interactive tx; the callback
  // receives this same fake as tx, so tx.* assertions hit these mocks).
  $transaction: jest.fn(async (arg: any) =>
    Array.isArray(arg) ? Promise.all(arg) : arg(prisma),
  ),
};

const domainConfig = {
  getConfig: () => ({ primaryDomain: 'ecomate.bd' }),
};
const audit = { record: jest.fn() };
const settings = {
  getTax: jest.fn().mockReturnValue({ ratePercent: 0, label: 'VAT', inclusive: false }),
  getTrialDefaults: jest.fn().mockReturnValue({ trialDays: 30, graceDays: 10 }),
};
const invoices = {
  createInvoice: jest
    .fn()
    .mockResolvedValue({ id: 'inv-1', number: 'INV-2611-0001' }),
};
const mail = {
  sendSuspension: jest.fn().mockResolvedValue({ delivered: false }),
  sendReactivation: jest.fn().mockResolvedValue({ delivered: false }),
};
const refresh = {
  pushRefresh: jest.fn().mockResolvedValue({ ok: true }),
};
const provisioning = {
  startForSignup: jest.fn(),
  retry: jest.fn(),
};
// Pricing resolution mirrors the real service's price-column fallback.
const pricing = {
  resolveForSubscription: jest.fn(
    async (_subscriptionId: string, version: any) => {
      const doc = version?.pricing ?? {};
      return {
        pricing: {
          ...doc,
          baseFee: doc.baseFee ?? {
            amount: Number(version?.price ?? 0),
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
// SMTP worker's service; create() grants the free email allowance.
const emailBalance = {
  grantFreeAllowance: jest.fn().mockResolvedValue(undefined),
};
const smsBalance = {
  grantFreeAllowance: jest.fn().mockResolvedValue(undefined),
};

const service = withActor(new TenantsService(domainConfig as any, audit as any, settings as any, invoices as any, mail as any, refresh as any, provisioning as any, pricing as any, emailBalance as any, smsBalance as any, undefined, attachSqlFake(prisma, audit) as any));

const baseTenantDto = {
  slug: 'acme',
  name: 'Acme Store',
  ownerEmail: 'owner@acme.test',
  planVersionId: 'pv-1',
};

describe('TenantsService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.__sqlReset?.();
    if (prisma.provisioningJob.findMany) prisma.provisioningJob.findMany.mockResolvedValue([]);
    // clearAllMocks keeps implementations, but a per-test override of the
    // usage read would leak into later tests — reset it explicitly.
    pricing.fetchPeriodUsage.mockResolvedValue({});
    audit.record.mockResolvedValue(undefined);
    prisma.subscription.updateMany.mockResolvedValue({ count: 1 });
    // PlanVersion reads are by id (new version + current version):
    // answer with the configured row under the requested id.
    let pvRow: any = null;
    prisma.planVersion.findUnique.mockImplementation(async ({ where }: any) => {
      if (!pvRow) return null;
      if (where?.id && where.id !== pvRow.id) {
        const sub = await prisma.subscription.findUnique({
          where: { tenantId: TENANT_ID },
        });
        if (sub?.planVersion)
          return { ...sub.planVersion, id: where.id };
      }
      return { ...pvRow, id: where?.id ?? pvRow.id };
    });
    const pvSet = prisma.planVersion.findUnique.mockResolvedValue.bind(
      prisma.planVersion.findUnique,
    );
    prisma.planVersion.findUnique.mockResolvedValue = (row: any) => {
      pvRow = row;
      return prisma.planVersion.findUnique;
    };
    prisma.subscription.findMany.mockImplementation(async () => {
      const row = await prisma.subscription.findUnique({
        where: { tenantId: TENANT_ID },
      });
      return row ? [row] : [];
    });
    prisma.tenant.update.mockImplementation(async ({ data }: any) => ({
      id: TENANT_ID,
      status: data.status ?? 'TRIAL',
      ...data,
    }));
  });

  it('creates a trial tenant, primary subdomain and subscription', async () => {
    prisma.tenant.findUnique.mockResolvedValue(null);
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'pv-1',
      version: 1,
      trialDays: 14,
      features: ['admin_products'],
      limits: { products: 100 },
    });
    prisma.tenant.create.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      name: 'Acme Store',
      status: 'TRIAL',
    });

    const result = await service.create(baseTenantDto as any);

    expect(prisma.tenant.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ slug: 'acme', status: 'TRIAL' }),
      }),
    );
    expect(prisma.tenantDomain.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ host: 'acme.ecomate.bd', isPrimary: true }),
      }),
    );
    expect(prisma.subscription.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ planVersionId: 'pv-1', status: 'TRIAL' }),
      }),
    );
    expect(result.id).toEqual(expect.any(String));
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'tenant.create', tenantId: result.id }),
    );
  });

  it('uses the platform trial default when the plan version has no trial days', async () => {
    prisma.tenant.findUnique.mockResolvedValue(null);
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'pv-1',
      version: 1,
      trialDays: undefined,
      features: [],
      limits: {},
    });
    prisma.tenant.create.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      status: 'TRIAL',
    });

    await service.create(baseTenantDto as any);

    const data = prisma.tenant.create.mock.calls[0][0].data;
    const expected = Date.now() + 30 * 86_400_000;
    expect(Math.abs(data.trialEndsAt.getTime() - expected)).toBeLessThan(
      60_000,
    );
  });

  it('explicit DTO trial days win over the platform default', async () => {
    prisma.tenant.findUnique.mockResolvedValue(null);
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'pv-1',
      version: 1,
      trialDays: 14,
      features: [],
      limits: {},
    });
    prisma.tenant.create.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      status: 'TRIAL',
    });

    await service.create(
      { ...baseTenantDto, trialDays: 5 } as any,
      'platform-user-1',
    );

    const data = prisma.tenant.create.mock.calls[0][0].data;
    const expected = Date.now() + 5 * 86_400_000;
    expect(Math.abs(data.trialEndsAt.getTime() - expected)).toBeLessThan(
      60_000,
    );
  });

  it('rejects a reserved slug', async () => {
    await expect(
      service.create({ ...baseTenantDto, slug: 'admin' } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a duplicate slug', async () => {
    prisma.tenant.findUnique.mockResolvedValue({ id: 'existing' });

    await expect(
      service.create(baseTenantDto as any),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('sets suspendedAt when a tenant is suspended', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      status: 'ACTIVE',
    });

    await service.updateStatus(
      TENANT_ID,
      { status: 'SUSPENDED' } as any,
    );

    expect(prisma.tenant.update).toHaveBeenCalledWith({
      where: { id: TENANT_ID },
      data: expect.objectContaining({
        status: 'SUSPENDED',
        suspendedAt: expect.any(Date),
      }),
    });
  });

  it('restores a suspended trial subscription when the tenant returns to TRIAL', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      status: 'SUSPENDED',
      suspendedAt: new Date(),
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'SUSPENDED',
    });

    await service.updateStatus(TENANT_ID, { status: 'TRIAL' } as any);

    expect(prisma.tenant.update).toHaveBeenCalledWith({
      where: { id: TENANT_ID },
      data: expect.objectContaining({
        status: 'TRIAL',
        suspendedAt: null,
        graceEndsAt: null,
      }),
    });
    expect(
      prisma.subscription.update.mock.calls.length +
        prisma.subscription.updateMany.mock.calls.length,
    ).toBeGreaterThan(0);
  });

  it('leaves a non-suspended subscription alone on a TRIAL restore', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      status: 'TRIAL',
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'TRIAL',
    });

    await service.updateStatus(TENANT_ID, { status: 'TRIAL' } as any);

    expect(prisma.subscription.update).not.toHaveBeenCalled();
  });

  it('extends a trial from the later of now and the current end', async () => {
    const future = new Date(Date.now() + 86_400_000);
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      trialEndsAt: future,
    });
    prisma.subscription.findUnique.mockResolvedValue({ id: 'sub-1' });

    await service.extendTrial(TENANT_ID, 7);

    const update = prisma.tenant.update.mock.calls[0][0];
    expect(update.data.trialEndsAt.getTime()).toBe(
      future.getTime() + 7 * 86_400_000,
    );
    expect(prisma.subscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId: TENANT_ID },
      }),
    );
  });

  it('changes the plan and refreshes the subscription snapshot', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      planVersionId: 'old',
    });
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'new-version',
      features: ['admin_products'],
      limits: { products: 500 },
      price: 2000,
      currency: 'BDT',
      interval: 'MONTHLY',
      intervalDays: null,
      planName: 'Growth', plan: { name: 'Growth' },
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'ACTIVE',
      currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2026-12-01T00:00:00.000Z'),
      planVersion: {
        price: 1000,
        currency: 'BDT',
        planName: 'Starter', plan: { name: 'Starter' },
      },
    });

    await service.changePlan(
      TENANT_ID,
      { planVersionId: 'new-version' } as any,
    );

    expect(prisma.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'sub-1' },
        data: expect.objectContaining({
          planVersionId: 'new-version',
          entitlementsSnapshot: expect.objectContaining({
            features: ['admin_products'],
            limits: { products: 500 },
          }),
        }),
      }),
    );
    // Paid plan change: a new invoice is issued for the new plan price.
    expect(prisma.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tenantId: TENANT_ID }),
      }),
    );
  });

  it('plan change is atomic: invoice failure propagates with no audit or refresh', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      planVersionId: 'old',
    });
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'new-version',
      features: [],
      limits: {},
      price: 2000,
      currency: 'BDT',
      interval: 'MONTHLY',
      intervalDays: null,
      planName: 'Growth', plan: { name: 'Growth' },
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'ACTIVE',
      planVersionId: 'old',
      currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2026-12-01T00:00:00.000Z'),
      planVersion: { price: 1000, currency: 'BDT', planName: 'Starter', plan: { name: 'Starter' } },
    });
    prisma.invoice.create.mockRejectedValueOnce(new Error('invoice boom'));

    await expect(
      service.changePlan(TENANT_ID, { planVersionId: 'new-version' } as any),
    ).rejects.toThrow('invoice boom');
    // Everything ran inside one interactive transaction (the DB rolls the
    // credit + switch back with the failed invoice); post-commit effects
    // never fired.
    expect(
      prisma.__sqlCalls.some(
        (c: any) => c.sql.includes('FOR UPDATE') && c.params.includes('sub-1'),
      ),
    ).toBe(true);
    expect(audit.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'tenant.plan.change' }),
    );
    expect(refresh.pushRefresh).not.toHaveBeenCalled();
  });

  it('plan change conflicts when the subscription changed under it (no double credit/invoice)', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      planVersionId: 'old',
    });
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'new-version',
      features: [],
      limits: {},
      price: 2000,
      currency: 'BDT',
      interval: 'MONTHLY',
      intervalDays: null,
      planName: 'Growth', plan: { name: 'Growth' },
    });
    const snapshot = {
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'ACTIVE',
      planVersionId: 'old',
      currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2026-12-01T00:00:00.000Z'),
      planVersion: { price: 1000, currency: 'BDT', planName: 'Starter', plan: { name: 'Starter' } },
    };
    prisma.subscription.findUnique
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(snapshot)
      // Re-read under the row lock: a concurrent change already switched.
      .mockResolvedValue({ ...snapshot, planVersionId: 'new-version' });

    await expect(
      service.changePlan(TENANT_ID, { planVersionId: 'new-version' } as any),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.creditNote.create).not.toHaveBeenCalled();
    expect(prisma.tenant.update).not.toHaveBeenCalled();
    expect(prisma.invoice.create).not.toHaveBeenCalled();
  });

  it('schedules a next-period plan change instead of applying it now', async () => {
    const periodEnd = new Date('2026-12-01T00:00:00.000Z');
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      planVersionId: 'old',
    });
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'new-version',
      features: [],
      limits: {},
      planName: 'Growth', plan: { name: 'Growth' },
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'ACTIVE',
      currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'),
      currentPeriodEnd: periodEnd,
    });

    const result = await service.changePlan(
      TENANT_ID,
      { planVersionId: 'new-version', effectiveAt: 'next_period' } as any,
    );

    expect(prisma.subscription.update).toHaveBeenCalledWith({
      where: { id: 'sub-1' },
      data: {
        pendingPlanVersionId: 'new-version',
        pendingPlanEffectiveAt: periodEnd,
      },
    });
    expect((result as any).pendingPlanVersionId).toBe('new-version');
    expect(prisma.invoice.create).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'tenant.plan.change.scheduled' }),
    );
  });

  it('switches a trial subscription without invoicing or proration', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      planVersionId: 'old',
    });
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'new-version',
      features: ['admin_products'],
      limits: {},
      price: 2000,
      currency: 'BDT',
      interval: 'MONTHLY',
      intervalDays: null,
      planName: 'Growth', plan: { name: 'Growth' },
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'TRIAL',
      currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2026-11-15T00:00:00.000Z'),
      planVersion: {
        price: 1000,
        currency: 'BDT',
        planName: 'Starter', plan: { name: 'Starter' },
      },
    });

    await service.changePlan(
      TENANT_ID,
      { planVersionId: 'new-version' } as any,
    );

    expect(prisma.creditNote.create).not.toHaveBeenCalled();
    expect(prisma.invoice.create).not.toHaveBeenCalled();
    // Trial dates are kept: no new period on the subscription update.
    const data = prisma.subscription.update.mock.calls[0][0].data;
    expect(data.currentPeriodStart).toBeUndefined();
    expect(data.currentPeriodEnd).toBeUndefined();
  });

  it('applies a trial add-on selection on conversion: confirms kept, ends dropped, invoices kept', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      planVersionId: 'old',
    });
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'new-version',
      features: ['admin_products'],
      limits: { products: 500 },
      price: 2000,
      currency: 'BDT',
      interval: 'MONTHLY',
      intervalDays: null,
      planName: 'Growth', plan: { name: 'Growth' },
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'PAST_DUE',
      currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2026-11-15T00:00:00.000Z'),
      planVersion: {
        price: 0,
        currency: 'BDT',
        planName: 'Trial', plan: { name: 'Trial' },
      },
    });
    prisma.subscriptionAddOn.findMany.mockResolvedValue([
      {
        addOnId: 'addon-keep',
        confirmedAt: null,
        addOn: {
          id: 'addon-keep',
          name: 'Storefront',
          price: 999,
          currency: 'BDT',
        },
      },
      {
        addOnId: 'addon-drop',
        confirmedAt: null,
        addOn: {
          id: 'addon-drop',
          name: 'POS System',
          price: 499,
          currency: 'BDT',
        },
      },
    ]);

    const result = await service.changePlan(
      TENANT_ID,
      { planVersionId: 'new-version', keepAddOnIds: ['addon-keep'] } as any,
    );

    // Kept: confirmed. Dropped: ended.
    expect(prisma.subscriptionAddOn.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          subscriptionId: 'sub-1',
          confirmedAt: null,
        }),
        data: { confirmedAt: expect.any(Date) },
      }),
    );
    expect(prisma.subscriptionAddOn.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          subscriptionId: 'sub-1',
          endedAt: null,
        }),
        data: { endedAt: expect.any(Date) },
      }),
    );
    // The conversion invoice is exactly what the tenant reviewed:
    // base fee + the kept add-on's fee (the dropped one is not billed).
    expect(prisma.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: TENANT_ID,
          subscriptionId: 'sub-1',
        }),
      }),
    );
    const lineData = prisma.invoiceLine.create.mock.calls.map((c: any) => c[0].data);
    expect(lineData).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          description: 'Growth subscription — plan change',
        }),
        expect.objectContaining({
          description: 'Storefront add-on — monthly',
        }),
      ]),
    );
    expect(lineData.map((d: any) => Number(d.unitPrice))).toEqual(
      expect.arrayContaining([2000, 999]),
    );
    expect((result as any).keptAddOns).toEqual([
      { id: 'addon-keep', name: 'Storefront', price: 999, currency: 'BDT' },
    ]);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'tenant.plan.change' }),
    );
  });

  it('invoices kept add-ons even when the new plan is free', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      planVersionId: 'old',
    });
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'new-version',
      features: ['admin_products'],
      limits: {},
      price: 0,
      currency: 'BDT',
      interval: 'MONTHLY',
      intervalDays: null,
      planName: 'Free', plan: { name: 'Free' },
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'PAST_DUE',
      currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2026-11-15T00:00:00.000Z'),
      planVersion: { price: 0, currency: 'BDT', planName: 'Trial', plan: { name: 'Trial' } },
    });
    prisma.subscriptionAddOn.findMany.mockResolvedValue([
      {
        addOnId: 'addon-keep',
        confirmedAt: null,
        addOn: {
          id: 'addon-keep',
          name: 'Storefront',
          price: 999,
          currency: 'BDT',
        },
      },
    ]);

    await service.changePlan(
      TENANT_ID,
      { planVersionId: 'new-version', keepAddOnIds: ['addon-keep'] } as any,
    );

    const lineData = prisma.invoiceLine.create.mock.calls.map((c: any) => c[0].data);
    expect(lineData).toHaveLength(1);
    expect(lineData[0].description).toBe('Storefront add-on — monthly');
    expect(Number(lineData[0].unitPrice)).toBe(999);
  });

  it('applies a trial add-on selection during a trial switch, with no invoice', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      planVersionId: 'old',
    });
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'new-version',
      features: ['admin_products'],
      limits: {},
      price: 2000,
      currency: 'BDT',
      interval: 'MONTHLY',
      intervalDays: null,
      planName: 'Growth', plan: { name: 'Growth' },
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'TRIAL',
      currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2026-11-15T00:00:00.000Z'),
      planVersion: { price: 0, currency: 'BDT', planName: 'Trial', plan: { name: 'Trial' } },
    });
    prisma.subscriptionAddOn.findMany.mockResolvedValue([
      {
        addOnId: 'addon-keep',
        confirmedAt: null,
        addOn: {
          id: 'addon-keep',
          name: 'Storefront',
          price: 999,
          currency: 'BDT',
        },
      },
      {
        addOnId: 'addon-drop',
        confirmedAt: null,
        addOn: {
          id: 'addon-drop',
          name: 'POS System',
          price: 499,
          currency: 'BDT',
        },
      },
    ]);

    await service.changePlan(
      TENANT_ID,
      { planVersionId: 'new-version', keepAddOnIds: ['addon-keep'] } as any,
    );

    expect(prisma.subscriptionAddOn.updateMany).toHaveBeenCalledTimes(2);
    expect(prisma.invoice.create).not.toHaveBeenCalled();
  });

  it('leaves trial add-ons untouched on a plain plan change (no selection)', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      planVersionId: 'old',
    });
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'new-version',
      features: ['admin_products'],
      limits: {},
      price: 2000,
      currency: 'BDT',
      interval: 'MONTHLY',
      intervalDays: null,
      planName: 'Growth', plan: { name: 'Growth' },
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'ACTIVE',
      currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2026-12-01T00:00:00.000Z'),
      planVersion: { price: 1000, currency: 'BDT', planName: 'Starter', plan: { name: 'Starter' } },
    });

    await service.changePlan(
      TENANT_ID,
      { planVersionId: 'new-version' } as any,
    );

    expect(prisma.subscriptionAddOn.findMany).not.toHaveBeenCalled();
    expect(prisma.subscriptionAddOn.updateMany).not.toHaveBeenCalled();
  });

  it('closes out a metered plan on change: prorated minimum, standalone invoice', async () => {
    // Freeze "now" mid-period: 15 of 30 days used, so the ৳500 minimum
    // prorates to ৳250.
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-16T00:00:00.000Z'));
    try {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: 'acme',
        planVersionId: 'old',
      });
      prisma.planVersion.findUnique.mockResolvedValue({
        id: 'new-version',
        features: ['admin_products'],
        limits: { products: 500 },
        price: 2000,
        currency: 'BDT',
        interval: 'MONTHLY',
        intervalDays: null,
        planName: 'Growth', plan: { name: 'Growth' },
      });
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
        status: 'ACTIVE',
        currentPeriodStart: new Date('2026-11-01T00:00:00.000Z'),
        currentPeriodEnd: new Date('2026-12-01T00:00:00.000Z'),
        freePeriodsRemaining: 2,
        planVersion: {
          price: 0,
          currency: 'BDT',
          planName: 'Metered', plan: { name: 'Metered' },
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
        },
      });
      pricing.fetchPeriodUsage.mockResolvedValue({ orders_per_month: 20 });

      const result = await service.changePlan(
        TENANT_ID,
        { planVersionId: 'new-version' } as any,
        );

      expect(pricing.fetchPeriodUsage).toHaveBeenCalledWith(
        TENANT_ID,
        'acme',
        new Date('2026-11-01T00:00:00.000Z'),
        new Date('2026-11-16T00:00:00.000Z'),
      );
      // Two invoices: the new plan (SUBSCRIPTION) + the close-out (METERED).
      expect(prisma.invoice.create).toHaveBeenCalledTimes(2);
      const invData = prisma.invoice.create.mock.calls.map((c: any) => c[0].data);
      const newPlan = invData.find((d: any) => d.kind === 'SUBSCRIPTION');
      expect(newPlan.subscriptionId).toBe('sub-1');
      const closeOut = invData.find((d: any) => d.kind === 'METERED');
      expect(closeOut).toBeDefined();
      expect(closeOut.subscriptionId ?? null).toBeNull();
      expect(new Date(closeOut.periodStart).getTime()).toBe(
        new Date('2026-11-01T00:00:00.000Z').getTime(),
      );
      expect(new Date(closeOut.periodEnd).getTime()).toBe(
        new Date('2026-11-16T00:00:00.000Z').getTime(),
      );
      const total = prisma.invoiceLine.create.mock.calls
        .map((c: any) => c[0].data)
        .filter((d: any) => d.invoiceId === closeOut.id)
        .reduce((sum: number, line: any) => sum + Number(line.unitPrice) * line.quantity, 0);
      expect(total).toBe(250);
      expect((result as any).usageInvoice).toBeDefined();
      // Free months belong to the subscription, not the version: untouched.
      for (const call of prisma.subscription.update.mock.calls) {
        expect(call[0].data).not.toHaveProperty('freePeriodsRemaining');
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('aborts a metered plan change when the usage fetch fails', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      planVersionId: 'old',
    });
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'new-version',
      features: [],
      limits: {},
      price: 2000,
      currency: 'BDT',
      interval: 'MONTHLY',
      intervalDays: null,
      planName: 'Growth', plan: { name: 'Growth' },
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'ACTIVE',
      currentPeriodStart: new Date(Date.now() - 10 * 86_400_000),
      currentPeriodEnd: new Date(Date.now() + 20 * 86_400_000),
      planVersion: {
        price: 0,
        currency: 'BDT',
        planName: 'Metered', plan: { name: 'Metered' },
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
      },
    });
    pricing.fetchPeriodUsage.mockRejectedValue(new Error('backend down'));

    await expect(
      service.changePlan(TENANT_ID, { planVersionId: 'new-version' } as any),
    ).rejects.toThrow('backend down');

    // The close-out read happens BEFORE any write — nothing moved.
    expect(prisma.tenant.update).not.toHaveBeenCalled();
    expect(prisma.subscription.update).not.toHaveBeenCalled();
    expect(prisma.invoice.create).not.toHaveBeenCalled();
    expect(prisma.creditNote.create).not.toHaveBeenCalled();
  });

  it('cancels at period end by default and immediately when asked', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      status: 'ACTIVE',
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'ACTIVE',
      cancelAtPeriodEnd: false,
    });

    await service.cancel(TENANT_ID, {} as any);
    expect(prisma.subscription.update).toHaveBeenCalledWith({
      where: { id: 'sub-1' },
      data: { cancelAtPeriodEnd: true },
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'tenant.cancel' }),
    );

    jest.clearAllMocks();
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      status: 'ACTIVE',
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1', tenantId: TENANT_ID, planVersionId: 'old',
      status: 'ACTIVE',
      cancelAtPeriodEnd: false,
    });
    await service.cancel(TENANT_ID, { atPeriodEnd: false } as any);
    expect(prisma.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'sub-1' },
        data: expect.objectContaining({ status: 'CANCELLED' }),
      }),
    );
    expect(prisma.tenant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: TENANT_ID },
        data: expect.objectContaining({ status: 'CANCELLED' }),
      }),
    );
  });

  it('provisions immediately when an owner password is given', async () => {
    prisma.tenant.findUnique.mockImplementation(async ({ where }: any) =>
      where?.slug
        ? null
        : {
            id: where?.id ?? TENANT_ID,
            slug: 'acme',
            status: 'TRIAL',
            provisioningJobs: [
              { id: 'job-1', status: 'SUCCEEDED', step: 'completed' },
            ],
          },
    );
    prisma.provisioningJob.findMany = jest.fn().mockResolvedValue([
      { id: 'job-1', status: 'SUCCEEDED', step: 'completed' },
    ]);
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'pv-1',
      version: 1,
      trialDays: 14,
      features: ['admin_products'],
      limits: { products: 100 },
    });
    prisma.tenant.create.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      name: 'Acme Store',
      ownerEmail: 'owner@acme.test',
      ownerPhone: null,
      status: 'PROVISIONING',
    });
    prisma.signupRequest.create.mockResolvedValue({ id: 'signup-1' });
    provisioning.startForSignup.mockResolvedValue({
      id: 'job-1',
      status: 'SUCCEEDED',
      step: 'completed',
      error: null,
    });

    const result = await service.create(
      { ...baseTenantDto, ownerPassword: 'OwnerPass123' } as any,
      'platform-user-1',
    );

    // The tenant starts PROVISIONING — the run flips it to TRIAL.
    expect(prisma.tenant.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'PROVISIONING' }),
      }),
    );
    // A synthetic VERIFIED signup carries the hashed owner password.
    expect(prisma.signupRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          slug: 'acme',
          ownerEmail: 'owner@acme.test',
          status: 'VERIFIED',
        }),
      }),
    );
    const hash = prisma.signupRequest.create.mock.calls[0][0].data
      .passwordHash as string;
    expect(hash).not.toBe('OwnerPass123');
    expect(hash.startsWith('$2')).toBe(true);
    expect(provisioning.startForSignup).toHaveBeenCalledWith(
      expect.any(String),
      'OwnerPass123',
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.provisioning',
        tenantId: expect.any(String),
      }),
    );
    // The caller sees the post-run state, not the pre-run snapshot.
    expect(result.status).toBe('TRIAL');
    expect((result as any).provisioningJobs[0].status).toBe('SUCCEEDED');
  });

  it('does not provision without an owner password', async () => {
    prisma.tenant.findUnique.mockResolvedValue(null);
    prisma.planVersion.findUnique.mockResolvedValue({
      id: 'pv-1',
      version: 1,
      trialDays: 14,
      features: [],
      limits: {},
    });
    prisma.tenant.create.mockResolvedValue({
      id: TENANT_ID,
      slug: 'acme',
      status: 'TRIAL',
    });

    await service.create(baseTenantDto as any);

    expect(prisma.signupRequest.create).not.toHaveBeenCalled();
    expect(provisioning.startForSignup).not.toHaveBeenCalled();
  });

  it('retries a failed provisioning job and audits it', async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      status: 'PROVISIONING',
    });
    prisma.provisioningJob.findFirst.mockResolvedValue({
      id: 'job-1',
      status: 'FAILED',
    });
    provisioning.retry.mockResolvedValue({
      id: 'job-1',
      status: 'SUCCEEDED',
      step: 'completed',
    });

    const result = await service.retryProvisioning(TENANT_ID);

    expect(provisioning.retry).toHaveBeenCalledWith('job-1');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'tenant.provisioning.retry',
        tenantId: TENANT_ID,
      }),
    );
    expect(result?.status).toBe('SUCCEEDED');
  });

  it('retry returns a succeeded job without re-running it', async () => {
    prisma.tenant.findUnique.mockResolvedValue({ id: TENANT_ID });
    prisma.provisioningJob.findFirst.mockResolvedValue({
      id: 'job-1',
      status: 'SUCCEEDED',
    });

    const result = await service.retryProvisioning(TENANT_ID);

    expect(provisioning.retry).not.toHaveBeenCalled();
    expect(result?.status).toBe('SUCCEEDED');
  });

  it('retry with no job fails with a clear error', async () => {
    prisma.tenant.findUnique.mockResolvedValue({ id: TENANT_ID });
    prisma.provisioningJob.findFirst.mockResolvedValue(null);

    await expect(service.retryProvisioning(TENANT_ID)).rejects.toThrow(
      'no provisioning job',
    );
    expect(provisioning.retry).not.toHaveBeenCalled();
  });

  it('redacts domain verificationToken on Prisma list/detail/summary (run94 parity)', async () => {
    const tenant = {
      id: TENANT_ID,
      domains: [
        { id: 'dom-1', host: 'acme.example', verificationToken: 'SECRET-1' },
        { id: 'dom-2', host: 'old.example', verificationToken: null },
      ],
    };
    prisma.tenant.findMany.mockResolvedValue([tenant]);
    prisma.tenant.count.mockResolvedValue(1);
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.tenantDomain.findMany.mockResolvedValue(
      tenant.domains.map((d: any) => ({ ...d, tenantId: TENANT_ID })),
    );
    prisma.tenant.groupBy.mockResolvedValue([
      { status: 'ACTIVE', _count: { _all: 1 } },
    ]);

    const list = await service.list({});
    expect(list.data[0].domains.map((d: any) => d.verificationToken)).toEqual([null, null]);
    const detail: any = await service.detail(TENANT_ID);
    expect(detail.domains.map((d: any) => d.verificationToken)).toEqual([null, null]);
    const summary = await service.summary();
    expect(summary.recent[0].domains.map((d: any) => d.verificationToken)).toEqual([null, null]);
    expect(JSON.stringify({ list, detail, summary })).not.toContain('SECRET-1');
  });
});
