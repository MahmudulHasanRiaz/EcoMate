import { ConflictException } from '@nestjs/common';
import { ProvisioningService } from './provisioning.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const signup = {
  id: 'signup-1',
  status: 'VERIFIED',
  intent: 'trial',
  planSlug: 'trial',
  billingMonths: null,
  modules: [],
  couponCode: null,
  slug: 'acme',
  tenantName: 'Acme Store',
  ownerEmail: 'owner@example.com',
  ownerPhone: '+8801700000000',
  passwordHash: '$2b$12$hash',
};

const tenant = {
  id: 'tenant-1',
  slug: 'acme',
  name: 'Acme Store',
  ownerEmail: 'owner@example.com',
};

const planVersion = {
  id: 'pv-1',
  features: ['*'],
  limits: { products: 100 },
  trialDays: 14,
  archivedAt: null,
  effectiveFrom: new Date('2026-01-01T00:00:00Z'),
  price: 0,
  interval: 'MONTHLY',
  intervalDays: null,
  pricing: {},
  plan: {
    id: 'plan-trial',
    slug: 'trial',
    name: 'Trial',
    isActive: true,
    isPublic: false,
    isFree: true,
  },
};

function makeService() {
  const prisma: any = {
    signupRequest: { findUnique: jest.fn().mockResolvedValue(signup) },
    provisioningJob: {
      findUnique: jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValue({
          id: 'job-1',
          tenantId: 'tenant-1',
          signupId: 'signup-1',
          status: 'RUNNING',
          step: 'seeding',
          tenant,
        }),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn(),
    },
    tenant: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue(tenant),
      update: jest.fn().mockResolvedValue(tenant),
    },
    tenantDomain: {
      create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'dom-1', ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    subscription: {
      create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'sub-1', ...data })),
      findUnique: jest.fn().mockResolvedValue({
        id: 'sub-1',
        status: 'PAYMENT_PENDING',
        currentPeriodStart: new Date('2026-01-01T00:00:00Z'),
        currentPeriodEnd: new Date('2026-01-01T00:00:00Z'),
      }),
    },
    invoice: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'inv-1', ...data })),
      update: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'inv-1', ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    invoiceLine: {
      create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'line-1', ...data })),
      findMany: jest.fn().mockResolvedValue([]),
    },
    creditNote: { findMany: jest.fn().mockResolvedValue([]) },
    payment: { findMany: jest.fn().mockResolvedValue([]) },
    couponRedemption: {
      create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'red-1', ...data })),
      findMany: jest.fn().mockResolvedValue([]),
    },
    coupon: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'coupon-1',
        code: 'SAVE10',
        isActive: true,
        expiresAt: null,
        maxRedemptions: null,
        redeemedCount: 0,
        planIds: [],
        type: 'PERCENT',
        value: 10,
      }),
    },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
    addOn: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    subscriptionAddOn: {
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
      upsert: jest.fn().mockResolvedValue({ id: 'sao-1' }),
    },
    planVersion: {
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(planVersion),
    },
    platformSetting: { findUnique: jest.fn().mockResolvedValue(null) },
  };
  prisma.provisioningJob.create.mockResolvedValue({
    id: 'job-1',
    tenantId: 'tenant-1',
    signupId: 'signup-1',
    status: 'PENDING',
    step: 'tenant_created',
    tenant,
  });
  prisma.provisioningJob.update.mockImplementation(async ({ data }: any) => ({
    id: 'job-1',
    tenantId: 'tenant-1',
    signupId: 'signup-1',
    ...data,
  }));

  const domainConfig = {
    getConfig: () => ({ primaryDomain: 'ecomate.bd' }),
    canonicalHost: (slug: string) => `${slug}.ecomate.bd`,
    absoluteUrl: (slug: string, path: string) =>
      `https://${slug}.ecomate.bd${path}`,
  };
  const mail = {
    sendVerification: jest.fn(),
    sendWelcome: jest.fn().mockResolvedValue({ delivered: true }),
  };
  const smsBalance = {
    grantFreeAllowance: jest.fn().mockResolvedValue(undefined),
  };
  const emailBalance = {
    grantFreeAllowance: jest.fn().mockResolvedValue(undefined),
  };
  const settings = {
    getTax: jest.fn().mockReturnValue({ ratePercent: 0, label: '', inclusive: false }),
    getSaasSmtp: jest.fn().mockReturnValue({ ratePerEmail: 0, freeAllowance: 0, expiry: { mode: 'never' } }),
    getSaasSms: jest.fn().mockReturnValue({ ratePerSms: 0, freeAllowance: 0, expiry: { mode: 'never' } }),
    getTrialDefaults: jest.fn().mockReturnValue({
      trialDays: 14,
      graceDays: 7,
      trialAddOnSlugs: null,
      trialEndPolicy: 'grace_then_suspend',
    }),
  };
  const billing = {
    applyPaidInvoiceEffects: jest.fn().mockResolvedValue({
      purchaseApplied: null,
      extended: {
        currentPeriodStart: new Date('2026-01-01T00:00:00Z'),
        currentPeriodEnd: new Date('2026-02-01T00:00:00Z'),
      },
      reactivated: false,
    }),
  };
  const invoices = {
    createInvoice: jest.fn().mockResolvedValue({
      id: 'inv-1',
      number: 'INV-2601-0001',
      kind: 'SUBSCRIPTION',
      status: 'OPEN',
      total: 38467,
    }),
  };
  const centralAuth = {
    getCentralUserByEmail: jest.fn().mockResolvedValue({
      id: 'central-1',
      email: 'owner@example.com',
      emailVerified: true,
    }),
    createCentralUser: jest.fn(),
    updateCentralUser: jest.fn(),
    provisionOrganization: jest
      .fn()
      .mockResolvedValue({ id: 'tenant-1', name: 'Acme Store', slug: 'acme' }),
  };
  const offers = {
    validateCoupon: jest.fn(),
    recordRedemption: jest.fn().mockResolvedValue(undefined),
  };
  return {
    prisma,
    domainConfig,
    mail,
    settings,
    billing,
    invoices,
    offers,
    centralAuth,
    service: withActor(new ProvisioningService(
      domainConfig as any,
      mail as any,
      emailBalance as any,
      smsBalance as any,
      settings as any,
      billing as any,
      invoices as any,
      offers as any,
      centralAuth as any,
      attachSqlFake(prisma) as any,
    )),
  };
}

describe('ProvisioningService', () => {
  const OLD_ENV = { ...process.env };

  beforeEach(() => {
    process.env = { ...OLD_ENV };
    process.env.INTERNAL_SERVICE_SECRET = 'platform-secret';
    process.env.TENANT_BACKEND_URL = 'http://tenant-api:4000/api';
    delete process.env.DEFAULT_PLAN_VERSION_ID;
    (global as any).fetch = jest.fn(async (url: string) => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () =>
        String(url).includes('/api/tenants/resolve')
          ? '{"slug":"acme","canonicalHost":"acme.ecomate.bd"}'
          : '{"ok":true}',
    }));
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
    delete (global as any).fetch;
  });

  it('creates tenant rows, bootstraps the tenant and finishes the job', async () => {
    const { service, prisma, mail } = makeService();

    const job = await service.startForSignup('signup-1');

    expect(prisma.tenant.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        slug: 'acme',
        name: 'Acme Store',
        ownerEmail: 'owner@example.com',
        status: 'PROVISIONING',
        planVersionId: 'pv-1',
      }),
    });
    expect(prisma.tenantDomain.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        host: 'acme.ecomate.bd',
        type: 'SUBDOMAIN',
        isPrimary: true,
        status: 'PENDING',
      }),
    });
    expect(prisma.subscription.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: 'TRIAL',
        planVersionId: 'pv-1',
        entitlementsSnapshot: expect.objectContaining({
          features: ['*'],
          limits: { products: 100 },
        }),
      }),
    });

    expect(global.fetch).toHaveBeenCalledWith(
      'http://tenant-api:4000/api/internal/provisioning',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-platform-service-token': 'platform-secret',
        }),
      }),
    );
    const body = JSON.parse(
      (global.fetch as jest.Mock).mock.calls[0][1].body,
    );
    expect(body).toMatchObject({
      tenantId: 'tenant-1',
      slug: 'acme',
      ownerEmail: 'owner@example.com',
      passwordHash: signup.passwordHash,
      canonicalDomain: 'https://acme.ecomate.bd',
    });

    expect(prisma.tenant.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'TRIAL' }) }),
    );
    expect(prisma.tenantDomain.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'ACTIVE' }) }),
    );
    expect(mail.sendWelcome).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'owner@example.com',
        adminUrl: 'https://acme.ecomate.bd/admin/',
        storefrontUrl: 'https://acme.ecomate.bd/',
      }),
    );
    expect(job).toMatchObject({ status: 'SUCCEEDED', step: 'completed' });
  });

  it('pushes a registry refresh to the backend after provisioning succeeds', async () => {
    const { service } = makeService();

    await service.startForSignup('signup-1');

    // Bootstrap, registry refresh, then the warm-up probe: resolve +
    // storefront + admin, then a second warm pass (resolve + / +
    // /admin/). Mock shells reference no assets.
    expect(global.fetch).toHaveBeenCalledTimes(8);
    expect((global.fetch as jest.Mock).mock.calls[1]).toEqual([
      'http://tenant-api:4000/api/internal/tenants/registry/refresh',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'x-platform-service-token': 'platform-secret',
        }),
      }),
    ]);
  });

  it('still succeeds provisioning when the registry refresh push fails', async () => {
    const { service } = makeService();
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => '{"ok":true}',
    });
    (global.fetch as jest.Mock).mockRejectedValueOnce(
      new Error('backend unreachable'),
    );

    const job = await service.startForSignup('signup-1');

    expect(job).toMatchObject({ status: 'SUCCEEDED', step: 'completed' });
  });

  it('is idempotent once the job succeeded', async () => {
    const { service, prisma } = makeService();
    prisma.provisioningJob.findUnique.mockReset();
    prisma.provisioningJob.findUnique.mockResolvedValue({
      id: 'job-1',
      status: 'SUCCEEDED',
      tenant,
    });

    const job = await service.startForSignup('signup-1');
    expect(job).toMatchObject({ status: 'SUCCEEDED' });
    expect(prisma.tenant.create).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('reuses a tenant already created for the same owner', async () => {
    const { service, prisma } = makeService();
    prisma.tenant.findUnique.mockResolvedValue(tenant);
    prisma.provisioningJob.findUnique.mockResolvedValue(null);

    await service.startForSignup('signup-1');
    expect(prisma.tenant.create).not.toHaveBeenCalled();
    expect(prisma.provisioningJob.create).toHaveBeenCalled();
  });

  it('refuses a tenant slug owned by someone else', async () => {
    const { service, prisma } = makeService();
    prisma.tenant.findUnique.mockResolvedValue({
      ...tenant,
      ownerEmail: 'someone-else@example.com',
    });

    await expect(service.startForSignup('signup-1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.tenant.create).not.toHaveBeenCalled();
  });

  it('marks the job failed and rolls back the partial tenant seed', async () => {
    const { service, prisma } = makeService();
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => 'boom',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '{}',
      });

    const job = await service.startForSignup('signup-1');

    expect(job).toMatchObject({ status: 'FAILED', step: 'failed' });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect((global.fetch as jest.Mock).mock.calls[1][0]).toBe(
      'http://tenant-api:4000/api/internal/provisioning/rollback',
    );
    expect(prisma.provisioningJob.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          error: expect.stringContaining('partial tenant seed rolled back'),
        }),
      }),
    );
    expect(prisma.tenant.update).not.toHaveBeenCalled();
    expect(prisma.tenantDomain.updateMany).not.toHaveBeenCalled();
  });

  it('sweeps stale RUNNING jobs into a retryable FAILED state', async () => {
    const { service, prisma } = makeService();
    prisma.provisioningJob.updateMany.mockResolvedValue({ count: 2 });
    prisma.provisioningJob.update = undefined;
    prisma.provisioningJob.findUnique.mockReset();
    prisma.provisioningJob.findUnique.mockResolvedValue({
      id: 'job-1', tenantId: 'tenant-1', signupId: 'signup-1',
      status: 'RUNNING', step: 'seeding',
      updatedAt: new Date('2025-12-31T00:00:00Z'),
    });
    prisma.provisioningJob.findMany = jest.fn().mockResolvedValue([
      { id: 'job-1', status: 'RUNNING', updatedAt: new Date('2025-12-31T00:00:00Z') },
      { id: 'job-2', status: 'RUNNING', updatedAt: new Date('2025-12-31T00:00:00Z') },
    ]);

    const swept = await service.sweepStaleJobs(Date.parse('2026-01-01T12:00:00Z'));

    expect(swept).toBe(2);
    const call = prisma.provisioningJob.updateMany.mock.calls.at(-1)[0];
    expect(call.data).toMatchObject({ status: 'FAILED', step: 'failed' });
    const sweepCall = prisma.__sqlCalls.find((c: any) => c.sql.includes('UPDATE "ProvisioningJob"'));
    expect(sweepCall.sql).toContain("status = 'RUNNING'");
    expect(sweepCall.sql).toContain('"updatedAt" < $1');
  });

  it('fails closed when the trial package is not available', async () => {
    const { service, prisma } = makeService();
    prisma.planVersion.findFirst.mockResolvedValue(null);

    await expect(service.startForSignup('signup-1')).rejects.toThrow(
      'trial package "trial" is not available',
    );
    expect(prisma.tenant.create).not.toHaveBeenCalled();
  });

  it('trial uses the chosen free package latest version features/limits/duration from console config', async () => {
    const { service, prisma } = makeService();
    prisma.planVersion.findFirst.mockResolvedValue({
      ...planVersion,
      id: 'pv-trial-v3',
      features: ['core_admin', 'products'],
      limits: { products: 50, staff_users: 2 },
      trialDays: 7,
    });

    const job = await service.startForSignup('signup-1');

    expect(job).toMatchObject({ status: 'SUCCEEDED' });
    // Latest usable version of the trial package — never an isDefault
    // or newest-plan fallback overriding the package choice.
    const pvCall = prisma.__sqlCalls.find((c: any) => c.sql.includes('"PlanVersion"'));
    expect(pvCall.sql).toContain('"archivedAt" IS NULL');
    expect(pvCall.sql).toContain('ORDER BY');
    expect(pvCall.params).toContain('trial');
    const create = prisma.tenant.create.mock.calls[0][0].data;
    expect(create.planVersionId).toBe('pv-trial-v3');
    const subCreate = prisma.subscription.create.mock.calls[0][0].data;
    expect(subCreate.entitlementsSnapshot).toMatchObject({
      features: ['core_admin', 'products'],
      limits: { products: 50, staff_users: 2 },
    });
    const days =
      (new Date(subCreate.trialEndsAt).getTime() -
        new Date(subCreate.currentPeriodStart).getTime()) /
      86_400_000;
    expect(days).toBe(7);
  });

  it('rejects a paid plan taken as a trial', async () => {
    const { service, prisma } = makeService();
    prisma.planVersion.findFirst.mockResolvedValue({
      ...planVersion,
      price: 2499,
      plan: {
        id: 'plan-growth',
        slug: 'growth',
        name: 'Growth',
        isActive: true,
        isPublic: true,
        isFree: false,
      },
    });
    prisma.signupRequest.findUnique.mockResolvedValue({
      ...signup,
      planSlug: 'growth',
    });

    await expect(service.startForSignup('signup-1')).rejects.toThrow(
      'paid package',
    );
    expect(prisma.tenant.create).not.toHaveBeenCalled();
  });

  it('fails closed without the internal service secret', async () => {
    const { service } = makeService();
    delete process.env.INTERNAL_SERVICE_SECRET;

    const job = await service.startForSignup('signup-1');
    expect(job).toMatchObject({ status: 'FAILED' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('does not provision an unverified signup', async () => {
    const { service, prisma } = makeService();
    prisma.signupRequest.findUnique.mockResolvedValue({
      ...signup,
      status: 'PENDING_EMAIL',
    });
    await expect(service.startForSignup('signup-1')).resolves.toBeNull();
    expect(prisma.tenant.create).not.toHaveBeenCalled();
  });

  it('attaches nothing when trial add-ons are not console-configured (no hardcoded full-product attach)', async () => {
    const { service, prisma } = makeService();
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1',
      status: 'TRIAL',
      planVersion: { plan: { slug: 'trial' } },
    });
    prisma.addOn.findMany.mockResolvedValue([{ id: 'a1', slug: 'storefront', isActive: true }, { id: 'a2', slug: 'pos-system', isActive: true }]);

    await service.startForSignup('signup-1');

    expect(prisma.addOn.findMany).not.toHaveBeenCalled();
    expect(prisma.subscriptionAddOn.createMany).not.toHaveBeenCalled();
  });

  it('attaches only the configured trial add-on slugs when set', async () => {
    const { service, prisma, settings } = makeService();
    settings.getTrialDefaults.mockReturnValue({
      trialDays: 14,
      graceDays: 7,
      trialAddOnSlugs: ['storefront', 'pos-system'],
      trialEndPolicy: 'grace_then_suspend',
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1',
      status: 'TRIAL',
      planVersion: { plan: { slug: 'trial' } },
    });
    prisma.addOn.findMany.mockResolvedValue([{ id: 'a1', slug: 'storefront', isActive: true }]);

    await service.startForSignup('signup-1');

    const addOnCall = prisma.__sqlCalls.find((c: any) => c.sql.includes('FROM "AddOn"'));
    expect(addOnCall).toBeDefined();
    expect(JSON.stringify(addOnCall.params)).toContain('storefront');
    const saoCalls = [
      ...prisma.subscriptionAddOn.createMany.mock.calls,
      ...(prisma.subscriptionAddOn.create?.mock.calls ?? []),
      ...prisma.subscriptionAddOn.upsert.mock.calls,
    ];
    expect(JSON.stringify(saoCalls)).toContain('a1');
    expect(JSON.stringify(saoCalls)).toContain('trialGranted');
  });

  it('honours an explicit console trial add-on list exactly, including custom-domain', async () => {
    const { service, prisma, settings } = makeService();
    settings.getTrialDefaults.mockReturnValue({
      trialDays: 14,
      graceDays: 7,
      trialAddOnSlugs: ['storefront', 'custom-domain'],
      trialEndPolicy: 'grace_then_suspend',
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1',
      status: 'TRIAL',
      planVersion: { plan: { slug: 'trial' } },
    });
    prisma.addOn.findMany.mockResolvedValue([]);

    await service.startForSignup('signup-1');

    const addOnCall = prisma.__sqlCalls.find((c: any) => c.sql.includes('FROM "AddOn"'));
    expect(addOnCall).toBeDefined();
    expect(JSON.stringify(addOnCall.params)).toContain('storefront');
  });

  it('attaches nothing when the configured trial add-on list is empty', async () => {
    const { service, prisma, settings } = makeService();
    settings.getTrialDefaults.mockReturnValue({
      trialDays: 14,
      graceDays: 7,
      trialAddOnSlugs: [],
      trialEndPolicy: 'grace_then_suspend',
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1',
      status: 'TRIAL',
      planVersion: { plan: { slug: 'trial' } },
    });

    await service.startForSignup('signup-1');

    expect(prisma.addOn.findMany).not.toHaveBeenCalled();
    expect(prisma.subscriptionAddOn.createMany).not.toHaveBeenCalled();
  });

  it('honours external-stores when the console trial list includes it', async () => {
    const { service, prisma, settings } = makeService();
    settings.getTrialDefaults.mockReturnValue({
      trialDays: 14,
      graceDays: 7,
      trialAddOnSlugs: ['storefront', 'external-stores'],
      trialEndPolicy: 'grace_then_suspend',
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1',
      status: 'TRIAL',
      planVersion: { plan: { slug: 'trial' } },
    });
    prisma.addOn.findMany.mockResolvedValue([]);

    await service.startForSignup('signup-1');

    const addOnCall = prisma.__sqlCalls.find((c: any) => c.sql.includes('FROM "AddOn"'));
    expect(addOnCall).toBeDefined();
    expect(JSON.stringify(addOnCall.params)).toContain('storefront');
  });

  it('does not attach add-ons when the subscription is not a trial', async () => {
    const { service, prisma, settings } = makeService();
    settings.getTrialDefaults.mockReturnValue({
      trialDays: 14,
      graceDays: 7,
      trialAddOnSlugs: ['storefront'],
      trialEndPolicy: 'grace_then_suspend',
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1',
      status: 'ACTIVE',
      planVersion: { plan: { slug: 'trial' } },
    });
    prisma.addOn.findMany.mockResolvedValue([{ id: 'a1', slug: 'storefront', isActive: true }]);

    await service.startForSignup('signup-1');

    expect(prisma.subscriptionAddOn.createMany).not.toHaveBeenCalled();
  });

  it('attaches console-listed add-ons to any free-package trial', async () => {
    const { service, prisma, settings } = makeService();
    settings.getTrialDefaults.mockReturnValue({
      trialDays: 14,
      graceDays: 7,
      trialAddOnSlugs: ['storefront'],
      trialEndPolicy: 'grace_then_suspend',
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1',
      status: 'TRIAL',
    });
    prisma.addOn.findMany.mockResolvedValue([{ id: 'a1', slug: 'storefront', isActive: true }]);

    await service.startForSignup('signup-1');

    const saoCalls = [
      ...prisma.subscriptionAddOn.createMany.mock.calls,
      ...(prisma.subscriptionAddOn.create?.mock.calls ?? []),
      ...prisma.subscriptionAddOn.upsert.mock.calls,
    ];
    expect(JSON.stringify(saoCalls)).toContain('a1');
    expect(JSON.stringify(saoCalls)).toContain('trialGranted');
  });

  it('still provisions when the trial add-on attach fails (best-effort)', async () => {
    const { service, prisma, settings } = makeService();
    settings.getTrialDefaults.mockReturnValue({
      trialDays: 14,
      graceDays: 7,
      trialAddOnSlugs: ['storefront'],
      trialEndPolicy: 'grace_then_suspend',
    });
    prisma.subscription.findUnique.mockResolvedValue({
      id: 'sub-1',
      status: 'TRIAL',
      planVersion: { plan: { slug: 'trial' } },
    });
    prisma.addOn.findMany.mockRejectedValue(new Error('db down'));

    const job = await service.startForSignup('signup-1');

    expect(job).toMatchObject({ status: 'SUCCEEDED' });
    expect(prisma.subscriptionAddOn.createMany).not.toHaveBeenCalled();
  });

  describe('direct purchase signup', () => {
    const growthVersion = {
      id: 'pv-growth',
      price: 2499,
      interval: 'MONTHLY',
      intervalDays: null,
      trialDays: 14,
      features: ['core_admin', 'storefront'],
      limits: { products: 1000 },
      pricing: {},
      archivedAt: null,
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      plan: {
        id: 'plan-growth',
        slug: 'growth',
        name: 'Growth',
        isActive: true,
        isPublic: true,
        isFree: false,
      },
    };
    const inboxAddOn = {
      id: 'addon-inbox',
      slug: 'admin-unified-inbox',
      name: 'Unified Inbox',
      price: 499,
      interval: 'MONTHLY',
      intervalDays: null,
      features: ['admin_unified_inbox'],
      limits: {},
    };
    const storefrontAddOn = {
      id: 'addon-storefront',
      slug: 'storefront',
      name: 'Storefront',
      price: 499,
      interval: 'MONTHLY',
      intervalDays: null,
      features: ['storefront'],
      limits: {},
    };

    function purchaseSetup(overrides: Record<string, unknown> = {}) {
      const ctx = makeService();
      ctx.prisma.signupRequest.findUnique.mockResolvedValue({
        ...signup,
        intent: 'purchase',
        planSlug: 'growth',
        billingMonths: 12,
        modules: [
          { id: 'addon-inbox', quantity: 2 },
          { id: 'addon-storefront', quantity: 1 },
        ],
        couponCode: null,
        ...overrides,
      });
      ctx.prisma.planVersion.findFirst.mockResolvedValue(growthVersion);
      ctx.prisma.addOn.findMany.mockResolvedValue([
        inboxAddOn,
        storefrontAddOn,
      ]);
      return ctx;
    }

    it('provisions PAYMENT_PENDING pending payment with quantity modules and an advance-discount invoice (no fake trial)', async () => {
      const { service, prisma, invoices, billing } = purchaseSetup();

      const job = await service.startForSignup('signup-1');

      expect(job).toMatchObject({ status: 'SUCCEEDED' });
      const create = prisma.tenant.create.mock.calls[0][0].data;
      expect(create.trialEndsAt).toBeNull();
      expect(prisma.subscription.create.mock.calls[0][0].data).toMatchObject({
        planVersionId: 'pv-growth',
        status: 'PAYMENT_PENDING',
        trialEndsAt: null,
        // 12 months prepaid: first period paid by the invoice, the
        // other 11 roll free at renewal (quota resets monthly).
        freePeriodsRemaining: 11,
      });
      // Modules confirmed with quantity, never trial-granted.
      expect(prisma.subscriptionAddOn.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            addOnId: 'addon-inbox',
            quantity: 2,
            trialGranted: false,
            confirmedAt: expect.any(Date),
          }),
        }),
      );
      // Invoice: gross plan+inbox for 12 months, storefront included
      // in the plan at 0, discount = 1 free month of plan+inbox.
      const invoiceInput = prisma.invoice.create.mock.calls[0][0].data;
      expect(invoiceInput.kind).toBe('SUBSCRIPTION');
      expect(Number(invoiceInput.discount)).toBe(2499 + 499 * 2);
      const linePrices = prisma.invoiceLine.create.mock.calls.map((c: any) => Number(c[0].data.unitPrice));
      expect(linePrices).toEqual(expect.arrayContaining([2499 * 12, 499 * 2 * 12, 0]));
      expect(invoiceInput.metadata).toMatchObject({
        directPurchaseSignupId: 'signup-1',
        directPurchaseBillingMonths: 12,
      });
      // OPEN invoice: no activation until the manual proof is approved.
      expect(billing.applyPaidInvoiceEffects).not.toHaveBeenCalled();
      expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('UPDATE "Tenant"') && (c.sql+JSON.stringify(c.params)).includes('PAYMENT_PENDING'))).toBe(true);
    });

    it('applies a coupon after the advance discount and records the redemption', async () => {
      const { service, prisma, offers } = purchaseSetup({
        couponCode: 'SAVE10',
      });
      offers.validateCoupon.mockResolvedValue({
        id: 'coupon-1',
        code: 'SAVE10',
        type: 'PERCENT',
        value: 10,
      });

      await service.startForSignup('signup-1');

      // Coupon validated for this tenant + plan; base = subtotal
      // 41964 - advance discount 3497 = 38467, 10% = 3846.7.
      const invoiceInput = prisma.invoice.create.mock.calls[0][0].data;
      expect(Number(invoiceInput.discount)).toBe(3497 + 3846.7);
      expect(invoiceInput.metadata).toMatchObject({
        couponCode: 'SAVE10',
        couponDiscount: 3846.7,
      });
      expect(prisma.couponRedemption.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ couponId: 'coupon-1' }),
      });
    });

    it('a 100% coupon settles zero-total and activates immediately', async () => {
      const { service, prisma, invoices, offers, billing } = purchaseSetup({
        couponCode: 'FREE100',
      });
      offers.validateCoupon.mockResolvedValue({
        id: 'coupon-1',
        code: 'FREE100',
        type: 'PERCENT',
        value: 100,
      });
      prisma.coupon.findUnique.mockResolvedValue({
        id: 'coupon-1', code: 'FREE100', isActive: true, expiresAt: null,
        maxRedemptions: null, redeemedCount: 0, planIds: [],
        type: 'PERCENT', value: 100,
      });
      prisma.subscription.findUnique.mockResolvedValue({
        id: 'sub-1',
        status: 'ACTIVE',
        currentPeriodStart: new Date('2026-01-01T00:00:00Z'),
        currentPeriodEnd: new Date('2026-02-01T00:00:00Z'),
      });

      const job = await service.startForSignup('signup-1');

      expect(job).toMatchObject({ status: 'SUCCEEDED' });
      // Advance 3497 + 100% coupon on 38467 = full subtotal 41964.
      expect(Number(prisma.invoice.create.mock.calls[0][0].data.discount)).toBe(41964);
      expect(Number(prisma.invoice.create.mock.calls[0][0].data.total)).toBe(0);
      expect(prisma.__sqlCalls.some((c: any) => c.sql.includes('UPDATE "Tenant"') && (c.sql+JSON.stringify(c.params)).includes('ACTIVE'))).toBe(true);
    });

    it('retry reuses the existing purchase invoice instead of double-billing', async () => {
      const { service, prisma, invoices } = purchaseSetup();
      prisma.tenant.findUnique.mockResolvedValue(tenant);
      prisma.invoice.findFirst.mockResolvedValue({ id: 'inv-1', tenantId: 'tenant-1', metadata: { directPurchaseSignupId: 'signup-1' } });
      prisma.invoice.findMany.mockResolvedValue([{ id: 'inv-1', tenantId: 'tenant-1', metadata: { directPurchaseSignupId: 'signup-1' } }]);

      await service.startForSignup('signup-1');

      expect(prisma.tenant.create).not.toHaveBeenCalled();
      expect(prisma.invoice.create).not.toHaveBeenCalled();
    });
  });
});
