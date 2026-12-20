import { attachSqlFake, installTenantContext } from '../testing/sql-fake';
installTenantContext();
import { TenantRegistryService } from './tenant-registry.service';
import { runWithTenant } from './tenant-context';
import { TenantEntitlementsService } from './tenant-entitlements.service';

describe('TenantEntitlementsService', () => {
  const originalEnv = { ...process.env };
  const registry = new TenantRegistryService();
  const prisma = {
    order: { count: jest.fn().mockResolvedValue(0) },
  };
  const service = new TenantEntitlementsService(registry, attachSqlFake(prisma as any), attachSqlFake(prisma as any) as never);
  const context = { tenantId: 'tenant-1', slug: 'acme' };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.NODE_ENV;
    registry.replace([]);
    prisma.order.count.mockReset().mockResolvedValue(0);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('opens the wildcard in dev when no platform snapshot exists', () => {
    process.env.NODE_ENV = 'development';
    const result = runWithTenant(context, () => ({
      canUse: service.canUse('admin_products'),
      features: service.getActiveFeatures(),
    }));
    expect(result.canUse).toBe(true);
    expect(result.features).toEqual(['*']);
  });

  it('uses the registry plan features and limits', () => {
    registry.replace([
      {
        id: context.tenantId,
        slug: context.slug,
        status: 'ACTIVE',
        hosts: [],
        features: ['admin_products', 'admin_orders'],
        limits: { products: 100 },
        planName: 'Growth',
        subscriptionStatus: 'ACTIVE',
      },
    ]);

    const result = runWithTenant(context, () => ({
      product: service.canUse('admin_products'),
      accounting: service.canUse('admin_accounting'),
      features: service.getActiveFeatures(),
      limits: service.getLimits(),
      plan: service.getPlanName(),
      access: service.getAccessState(),
    }));

    expect(result.product).toBe(true);
    expect(result.accounting).toBe(false);
    expect(result.features).toEqual(['admin_products', 'admin_orders']);
    expect(result.limits).toEqual({ products: 100 });
    expect(result.plan).toBe('Growth');
    expect(result.access).toBe('full');
  });

  it('exposes graceEndsAt in the snapshot (trial-ended banner)', () => {
    const graceEndsAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
    registry.replace([
      {
        id: context.tenantId,
        slug: context.slug,
        status: 'PAST_DUE',
        hosts: [],
        features: ['admin_products'],
        limits: {},
        planName: 'Trial',
        subscriptionStatus: 'PAST_DUE',
        graceEndsAt,
      },
    ]);
    const result = runWithTenant(context, () => service.getSnapshot());
    expect(result.graceEndsAt).toBe(graceEndsAt);
    expect(result.accessState).toBe('grace');
  });

  it('exposes trustedPostpaid in the snapshot, null when absent', () => {
    const trustedPostpaid = {
      enabled: true,
      depositHeld: 12000,
      peakMonthly: 12000,
      requiredDeposit: 15000,
      unpaidDepositDue: 3000,
      currency: 'BDT',
    };
    registry.replace([
      {
        id: context.tenantId,
        slug: context.slug,
        status: 'ACTIVE',
        hosts: [],
        features: ['admin_products'],
        trustedPostpaid,
      },
    ]);
    const withPostpaid = runWithTenant(context, () => service.getSnapshot());
    expect(withPostpaid.trustedPostpaid).toEqual(trustedPostpaid);
    expect(
      runWithTenant(context, () => service.getTrustedPostpaid()),
    ).toEqual(trustedPostpaid);

    registry.replace([
      {
        id: context.tenantId,
        slug: context.slug,
        status: 'ACTIVE',
        hosts: [],
        features: ['admin_products'],
      },
    ]);
    const without = runWithTenant(context, () => service.getSnapshot());
    expect(without.trustedPostpaid).toBeNull();
  });

  it('fails closed in production when no snapshot exists', () => {
    process.env.NODE_ENV = 'production';
    const result = runWithTenant(context, () => ({
      canUse: service.canUse('admin_products'),
      features: service.getActiveFeatures(),
      access: service.getAccessState(),
    }));
    expect(result.canUse).toBe(false);
    expect(result.features).toEqual([]);
    expect(result.access).toBe('read_only');
  });

  it('uses grace while past_due is inside the grace window, then read_only', () => {
    registry.replace([
      {
        id: context.tenantId,
        slug: context.slug,
        status: 'ACTIVE',
        hosts: [],
        features: ['admin_products'],
        subscriptionStatus: 'PAST_DUE',
        graceEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    ]);
    expect(runWithTenant(context, () => service.getAccessState())).toBe('grace');

    registry.replace([
      {
        id: context.tenantId,
        slug: context.slug,
        status: 'ACTIVE',
        hosts: [],
        features: ['admin_products'],
        subscriptionStatus: 'PAST_DUE',
        graceEndsAt: new Date(Date.now() - 86_400_000).toISOString(),
      },
    ]);
    expect(runWithTenant(context, () => service.getAccessState())).toBe(
      'read_only',
    );
  });

  it('payment_pending is its own state, not grace/read_only (Boss 2026-12-14)', () => {
    registry.replace([
      {
        id: context.tenantId,
        slug: context.slug,
        status: 'PAYMENT_PENDING',
        hosts: [],
        features: [],
        subscriptionStatus: 'PAYMENT_PENDING',
        graceEndsAt: null,
      },
    ]);
    const result = runWithTenant(context, () => ({
      access: service.getAccessState(),
      pending: service.isPaymentPending(),
      readOnly: service.isReadOnly(),
      canUse: service.canUse('storefront'),
    }));
    expect(result.access).toBe('payment_pending');
    expect(result.pending).toBe(true);
    expect(result.readOnly).toBe(false);
    expect(result.canUse).toBe(false);
  });

  it('suspends a tenant whose platform status is not ACTIVE', () => {
    registry.replace([
      {
        id: context.tenantId,
        slug: context.slug,
        status: 'SUSPENDED',
        hosts: [],
        features: ['admin_products'],
        subscriptionStatus: 'ACTIVE',
      },
    ]);
    expect(runWithTenant(context, () => service.getAccessState())).toBe(
      'suspended',
    );
  });

  it('gives a trial tenant full access (Phase 7: TRIAL is operating)', () => {
    registry.replace([
      {
        id: context.tenantId,
        slug: context.slug,
        status: 'TRIAL',
        hosts: [],
        features: ['admin_products'],
        subscriptionStatus: 'TRIAL',
      },
    ]);
    expect(runWithTenant(context, () => service.getAccessState())).toBe('full');
  });

  it('honours the grace window for a PAST_DUE tenant', () => {
    const base: any = {
      id: context.tenantId,
      slug: context.slug,
      status: 'PAST_DUE',
      hosts: [],
      features: ['admin_products'],
      subscriptionStatus: 'PAST_DUE',
    };
    registry.replace([
      {
        ...base,
        graceEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    ]);
    expect(runWithTenant(context, () => service.getAccessState())).toBe('grace');

    registry.replace([
      {
        ...base,
        graceEndsAt: new Date(Date.now() - 86_400_000).toISOString(),
      },
    ]);
    expect(runWithTenant(context, () => service.getAccessState())).toBe(
      'read_only',
    );
  });

  it('falls back to validUntil when graceEndsAt is absent', () => {
    registry.replace([
      {
        id: context.tenantId,
        slug: context.slug,
        status: 'PAST_DUE',
        hosts: [],
        features: ['admin_products'],
        subscriptionStatus: 'PAST_DUE',
        validUntil: new Date(Date.now() + 86_400_000).toISOString(),
      },
    ]);
    expect(runWithTenant(context, () => service.getAccessState())).toBe('grace');
  });

  it('treats an expired subscription as read-only', () => {
    registry.replace([
      {
        id: context.tenantId,
        slug: context.slug,
        status: 'ACTIVE',
        hosts: [],
        features: ['admin_products'],
        subscriptionStatus: 'EXPIRED',
      },
    ]);
    expect(runWithTenant(context, () => service.getAccessState())).toBe(
      'read_only',
    );
  });

  it('suspends on CANCELLED and CANCELED alike', () => {
    for (const subscriptionStatus of ['CANCELLED', 'CANCELED']) {
      registry.replace([
        {
          id: context.tenantId,
          slug: context.slug,
          status: 'ACTIVE',
          hosts: [],
          features: ['admin_products'],
          subscriptionStatus,
        },
      ]);
      expect(runWithTenant(context, () => service.getAccessState())).toBe(
        'suspended',
      );
    }
  });

  describe('getQuotaState (C2b)', () => {
    const periodStart = '2026-12-01T00:00:00.000Z';
    const periodEnd = '2026-12-31T00:00:00.000Z';

    // Fresh service per test: the quota count is cached 30s per tenant.
    const freshService = () =>
      new TenantEntitlementsService(registry, attachSqlFake(prisma as any), attachSqlFake(prisma as any) as never);

    function seedQuota(overrides: Record<string, unknown> = {}) {
      registry.replace([
        {
          id: context.tenantId,
          slug: context.slug,
          status: 'ACTIVE',
          hosts: [],
          features: [],
          limits: {},
          planName: 'Growth',
          subscriptionStatus: 'ACTIVE',
          quotaState: {
            included: 100,
            periodStart,
            periodEnd,
            posGraceOrders: 10,
            postpaid: false,
            ...overrides,
          },
        },
      ]);
    }

    it('returns null with no registry record or no quota state', async () => {
      const svc = freshService();
      expect(await runWithTenant(context, () => svc.getQuotaState())).toBe(
        null,
      );
      registry.replace([
        {
          id: context.tenantId,
          slug: context.slug,
          status: 'ACTIVE',
          hosts: [],
          features: [],
        },
      ]);
      expect(await runWithTenant(context, () => svc.getQuotaState())).toBe(
        null,
      );
    });

    it('counts non-trashed orders in the billing period', async () => {
      seedQuota();
      prisma.order.count.mockResolvedValue(42);
      const state = await runWithTenant(context, () =>
        freshService().getQuotaState(),
      );
      expect(state).toEqual({
        included: 100,
        used: 42,
        graceOrders: 10,
        graceRemaining: 10,
        exhausted: false,
        postpaid: false,
        periodStart,
        periodEnd,
      });
      expect(prisma.order.count).toHaveBeenCalledWith({
        where: {
          trashedAt: null,
          createdAt: {
            gte: new Date(periodStart),
            lt: new Date(periodEnd),
          },
        },
      });
    });

    it('computes grace remaining once the quota is exceeded', async () => {
      seedQuota();
      prisma.order.count.mockResolvedValue(107);
      const state = await runWithTenant(context, () =>
        freshService().getQuotaState(),
      );
      expect(state?.exhausted).toBe(true);
      expect(state?.graceRemaining).toBe(3);
    });

    it('never pauses a postpaid tenant and never counts orders for one', async () => {
      seedQuota({ postpaid: true });
      const state = await runWithTenant(context, () =>
        freshService().getQuotaState(),
      );
      expect(state?.exhausted).toBe(false);
      expect(state?.postpaid).toBe(true);
      expect(prisma.order.count).not.toHaveBeenCalled();
    });

    it('never pauses when the plan has no metering', async () => {
      seedQuota({ included: null });
      const state = await runWithTenant(context, () =>
        freshService().getQuotaState(),
      );
      expect(state?.exhausted).toBe(false);
      expect(state?.included).toBe(null);
      expect(prisma.order.count).not.toHaveBeenCalled();
    });

    it('caches the count briefly and clears on demand', async () => {
      seedQuota();
      prisma.order.count.mockResolvedValue(5);
      const svc = freshService();
      await runWithTenant(context, () => svc.getQuotaState());
      await runWithTenant(context, () => svc.getQuotaState());
      expect(prisma.order.count).toHaveBeenCalledTimes(1);
      svc.clearQuotaCache();
      await runWithTenant(context, () => svc.getQuotaState());
      expect(prisma.order.count).toHaveBeenCalledTimes(2);
    });

    it('marks CANCELLED / DELETED tenants as terminally closed', async () => {
      for (const status of ['CANCELLED', 'DELETED']) {
        registry.replace([
          {
            id: context.tenantId,
            slug: context.slug,
            status,
            hosts: [],
            features: [],
          },
        ]);
        expect(runWithTenant(context, () => service.isTerminallyClosed())).toBe(
          true,
        );
      }
      registry.replace([
        {
          id: context.tenantId,
          slug: context.slug,
          status: 'SUSPENDED',
          hosts: [],
          features: [],
        },
      ]);
      expect(runWithTenant(context, () => service.isTerminallyClosed())).toBe(
        false,
      );
    });
  });
});

describe('TenantEntitlementsService system tenant (console inbox)', () => {
  const registry = new TenantRegistryService();
  const service = new TenantEntitlementsService(registry, attachSqlFake({ order: { count: jest.fn().mockResolvedValue(0) } } as any), attachSqlFake({ order: { count: jest.fn().mockResolvedValue(0) } } as any) as never);
  const systemContext = { tenantId: 'system-1', slug: 'ecomate-support' };

  it('grants every inbox channel even when registry features omit them', () => {
    process.env.NODE_ENV = 'production';
    registry.replace([
      {
        id: systemContext.tenantId,
        slug: systemContext.slug,
        isSystem: true,
        status: 'ACTIVE',
        hosts: [],
        // The 2026-12-13 production payload: channel keys missing.
        features: ['admin_unified_inbox', 'storefront'],
        blockedAreas: ['inbox'],
      },
    ]);
    const result = runWithTenant(systemContext, () => ({
      whatsapp: service.canUse('inbox_whatsapp'),
      facebook: service.canUse('inbox_facebook'),
      instagram: service.canUse('inbox_instagram'),
      tiktok: service.canUse('inbox_tiktok'),
      website: service.canUse('inbox_website_chat'),
      inbox: service.canUse('admin_unified_inbox'),
      storefront: service.canUse('storefront'),
      // Scoped grant: no unrelated plan feature leaks through.
      accounting: service.canUse('admin_accounting'),
      features: service.getActiveFeatures(),
      blocked: service.getBlockedAreas(),
      access: service.getAccessState(),
    }));
    expect(result).toMatchObject({
      whatsapp: true,
      facebook: true,
      instagram: true,
      tiktok: true,
      website: true,
      inbox: true,
      storefront: true,
      accounting: false,
      blocked: [],
      access: 'full',
    });
    expect(result.features).toEqual(
      expect.arrayContaining(['inbox_whatsapp', 'inbox_website_chat']),
    );
  });

  it('grants via trusted context isSystem with NO registry record (sync gap)', () => {
    process.env.NODE_ENV = 'production';
    registry.replace([]);
    const result = runWithTenant(
      { ...systemContext, isSystem: true },
      () => ({
        whatsapp: service.canUse('inbox_whatsapp'),
        messengerAlias: service.canUse('inbox_messenger'),
        facebook: service.canUse('inbox_facebook'),
        instagram: service.canUse('inbox_instagram'),
        website: service.canUse('inbox_website_chat'),
        accounting: service.canUse('admin_accounting'),
        features: service.getActiveFeatures(),
        access: service.getAccessState(),
      }),
    );
    expect(result).toMatchObject({
      whatsapp: true,
      messengerAlias: true,
      facebook: true,
      instagram: true,
      website: true,
      accounting: false,
      access: 'full',
    });
    expect(result.features).toEqual(
      expect.arrayContaining(['inbox_facebook', 'inbox_whatsapp']),
    );
  });

  it('inbox_messenger alias follows the inbox_facebook plan grant', () => {
    process.env.NODE_ENV = 'production';
    registry.replace([
      {
        id: 'tenant-3',
        slug: 'beta',
        status: 'ACTIVE',
        hosts: [],
        features: ['admin_unified_inbox', 'inbox_facebook'],
      },
    ]);
    expect(
      runWithTenant({ tenantId: 'tenant-3', slug: 'beta' }, () =>
        service.canUse('inbox_messenger'),
      ),
    ).toBe(true);
    registry.replace([
      {
        id: 'tenant-3',
        slug: 'beta',
        status: 'ACTIVE',
        hosts: [],
        features: ['admin_unified_inbox'],
      },
    ]);
    expect(
      runWithTenant({ tenantId: 'tenant-3', slug: 'beta' }, () =>
        service.canUse('inbox_messenger'),
      ),
    ).toBe(false);
  });

  it('does not grant inbox channels to a normal tenant without them', () => {
    process.env.NODE_ENV = 'production';
    registry.replace([
      {
        id: 'tenant-2',
        slug: 'acme',
        status: 'ACTIVE',
        hosts: [],
        features: ['admin_unified_inbox', 'storefront'],
      },
    ]);
    const result = runWithTenant(
      { tenantId: 'tenant-2', slug: 'acme' },
      () => service.canUse('inbox_whatsapp'),
    );
    expect(result).toBe(false);
  });
});

describe('TenantEntitlementsService child-without-parent (catalogue closure)', () => {
  const registry = new TenantRegistryService();
  const service = new TenantEntitlementsService(registry, attachSqlFake({ order: { count: jest.fn().mockResolvedValue(0) } } as any), attachSqlFake({ order: { count: jest.fn().mockResolvedValue(0) } } as any) as never);
  const ctx = { tenantId: 'tenant-orphan', slug: 'orphan' };

  function seed(features: string[]) {
    process.env.NODE_ENV = 'production';
    registry.replace([
      {
        id: ctx.tenantId,
        slug: ctx.slug,
        status: 'ACTIVE',
        hosts: [],
        features,
      },
    ]);
  }

  it('denies a child present in the snapshot without its parent', () => {
    seed(['inbox_facebook']);
    const result = runWithTenant(ctx, () => ({
      facebook: service.canUse('inbox_facebook'),
      messengerAlias: service.canUse('inbox_messenger'),
      active: service.getActiveFeatures(),
    }));
    expect(result.facebook).toBe(false);
    expect(result.messengerAlias).toBe(false);
    expect(result.active).toEqual([]);
  });

  it('denies a child whose grandparent is missing, allows full ancestry', () => {
    // admin_inventory_valuation -> admin_inventory -> admin_products
    seed(['admin_inventory_valuation', 'admin_inventory']);
    expect(
      runWithTenant(ctx, () => service.canUse('admin_inventory_valuation')),
    ).toBe(false);
    seed(['admin_inventory_valuation', 'admin_inventory', 'admin_products']);
    expect(
      runWithTenant(ctx, () => service.canUse('admin_inventory_valuation')),
    ).toBe(true);
  });

  it('wildcard snapshot still satisfies every prerequisite', () => {
    seed(['*']);
    expect(
      runWithTenant(ctx, () => service.canUse('admin_inventory_valuation')),
    ).toBe(true);
  });
});
