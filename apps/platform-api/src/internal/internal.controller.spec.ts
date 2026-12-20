import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InternalController } from './internal.controller';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const TENANT_ID = '11111111-1111-4111-8111-111111111111';
const HANDOFF_ID = '22222222-2222-4222-8222-222222222222';

function makeController() {
  const prisma: any = {
    tenant: {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
    },
    platformSetting: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    tenantDomain: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    inboxAccountBinding: (() => {
      const rows = new Map<string, any>();
      const keyOf = (channel: string, externalAccountId: string) =>
        `${channel}:${externalAccountId}`;
      return {
        rows,
        findUnique: jest.fn(async ({ where }: any) => {
          const key = where.channel_externalAccountId ?? where;
          return rows.get(keyOf(key.channel, key.externalAccountId)) ?? null;
        }),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: 'binding-1', status: 'ACTIVE', ...data };
          rows.set(keyOf(data.channel, data.externalAccountId), row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const key = where.channel_externalAccountId ?? where;
          const channel = key.channel ?? [...rows.values()].find((r: any) => r.id === where.id)?.channel;
          const externalAccountId = key.externalAccountId ?? [...rows.values()].find((r: any) => r.id === where.id)?.externalAccountId;
          const row = {
            ...rows.get(keyOf(channel, externalAccountId)),
            ...data,
          };
          rows.set(keyOf(channel, externalAccountId), row);
          return row;
        }),
        deleteMany: jest.fn(async ({ where }: any) => {
          const key = keyOf(where.channel, where.externalAccountId);
          const row = rows.get(key);
          if (!row || row.tenantId !== where.tenantId) return { count: 0 };
          rows.delete(key);
          return { count: 1 };
        }),
      };
    })(),
    auditLog: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
    paymentMethod: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  // SQL-path child delegates derive from the tenant fixtures the
  // tests install on tenant.findMany / findUnique.
  const fixtureTenants = async (): Promise<any[]> => {
    const many = await prisma.tenant.findMany().catch(() => []);
    if (Array.isArray(many) && many.length) return many;
    const one = await prisma.tenant.findUnique({ where: { id: TENANT_ID } }).catch(() => null);
    return one ? [one] : [];
  };
  prisma.tenantDomain.findMany = jest.fn(async () => {
    const tenants = await fixtureTenants();
    const rows = tenants.flatMap((t: any) =>
      (t.domains ?? []).map((d: any) => ({ tenantId: t.id, ...d })),
    );
    if (rows.length) return rows;
    const single = await prisma.tenantDomain.findUnique({ where: {} }).catch(() => null);
    return single ? [single] : [];
  });
  prisma.tenantDomain.findFirst = jest.fn(async ({ where }: any = {}) => {
    const rows = await prisma.tenantDomain.findMany();
    return rows.find((r: any) => !where?.host || r.host === where.host) ?? rows[0] ?? null;
  });
  prisma.subscriptionAddOn = {
    findMany: jest.fn(async () => {
      const tenants = await fixtureTenants();
      return tenants.flatMap((t: any) =>
        (t.subscription?.addOns ?? []).map((a: any) => ({
          tenantId: t.id,
          quantity: a.quantity ?? 1,
          startedAt: new Date(Date.now() - 86400000),
          endedAt: null,
          addOn: a.addOn,
          addOnSlug: a.addOn?.slug,
          addOnFeatures: a.addOn?.features,
          addOnLimits: a.addOn?.limits,
        })),
      );
    }),
  };
  prisma.tenantLimitOverride = {
    findMany: jest.fn(async () => {
      const tenants = await fixtureTenants();
      return tenants.flatMap((t: any) =>
        (t.limitOverrides ?? []).map((o: any) => ({ tenantId: t.id, note: null, ...o })),
      );
    }),
  };
  prisma.tenantPricingOverride = {
    findMany: jest.fn(async () => {
      const tenants = await fixtureTenants();
      return tenants.flatMap((t: any) =>
        (t.pricingOverrides ?? []).map((o: any) => ({ tenantId: t.id, ...o })),
      );
    }),
  };
  prisma.tenantPurchase = {
    findMany: jest.fn(async () => {
      const tenants = await fixtureTenants();
      return tenants.flatMap((t: any) =>
        (t.purchases ?? []).map((o: any) => ({ tenantId: t.id, status: 'APPLIED', ...o })),
      );
    }),
  };
  prisma.platformSetting.findFirst = jest.fn(async () =>
    prisma.platformSetting.findUnique({ where: { key: 'organization_limit' } }),
  );
  prisma.platformSetting.findMany = jest.fn(async () => {
    const row = await prisma.platformSetting.findUnique({ where: { key: 'organization_limit' } });
    return row ? [row] : [];
  });
  prisma.auditLog.findMany = jest.fn(async () => {
    const row = await prisma.auditLog.findFirst({ where: {} });
    return row ? [row] : [];
  });
  prisma.auditLog.create = jest.fn(async ({ data }: any) => ({ id: 'audit-1', ...data }));
  // Inbox binding stateful flat-where delegates.
  const bindingRows = prisma.inboxAccountBinding.rows as Map<string, any>;
  const bindingKey = (w: any) => `${w?.channel}:${w?.externalAccountId}`;
  prisma.inboxAccountBinding.findMany = jest.fn(async ({ where }: any = {}) =>
    [...bindingRows.values()].filter(
      (r: any) =>
        (where?.channel === undefined || r.channel === where.channel) &&
        (where?.externalAccountId === undefined || r.externalAccountId === where.externalAccountId) &&
        (where?.tenantId === undefined || r.tenantId === where.tenantId),
    ),
  );
  prisma.inboxAccountBinding.findFirst = jest.fn(async ({ where }: any = {}) => {
    const rows = await prisma.inboxAccountBinding.findMany({ where });
    return rows[0] ?? null;
  });
  const origBindingCreate = prisma.inboxAccountBinding.create;
  prisma.inboxAccountBinding.create = jest.fn(async ({ data }: any) => {
    const key = bindingKey(data);
    if (bindingRows.has(key)) {
      const e: any = new Error('Unique constraint failed');
      e.code = 'P2002';
      throw e;
    }
    return origBindingCreate({ data });
  });
  prisma.inboxAccountBinding.updateMany = jest.fn(async ({ where, data }: any) => {
    const row = [...bindingRows.values()].find(
      (r: any) => (where?.id ? r.id === where.id : bindingKey(r) === bindingKey(where)),
    );
    if (!row) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  });
  const domainConfig = {
    getConfig: jest.fn().mockReturnValue({
      primaryDomain: 'ecomate.bd',
      baseDomains: ['ecomate.bd'],
      landingUrl: 'https://www.ecomate.bd',
      adminUrl: 'https://console.em.commercians.com',
      customDomainCname: 'cname.ecomate.bd',
      allowExternalFallback: false,
      primaryHealthy: true,
      platformHosts: {
        landing: 'www.ecomate.bd',
        platformAdmin: 'console.em.commercians.com',
        platformApi: 'api.ecomate.bd',
        webhooks: 'api.ecomate.bd',
      },
    }),
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const platformMail = { sendAuthMail: jest.fn().mockResolvedValue({ delivered: true }) };
  const rateLimit = { assert: jest.fn().mockResolvedValue(undefined) };
  const emailBalance = { relaySend: jest.fn() };
  const smsBalance = {
    relaySend: jest.fn().mockResolvedValue({ sent: true, remaining: 9, segments: 1 }),
    tenantOrderSend: jest
      .fn()
      .mockResolvedValue({ sent: true, remaining: 9, segments: 1, messageId: 'mid-1' }),
    getInternalBalance: jest.fn().mockResolvedValue({ balance: 10 }),
    getAvailability: jest
      .fn()
      .mockResolvedValue({ gatewayConfigured: true, balance: 10, available: true }),
    createTopUp: jest.fn().mockResolvedValue({ id: 'topup-1' }),
  };
  const settings = {
    getOAuth: jest.fn().mockReturnValue({
      google: { enabled: true, clientId: 'g-id', clientSecret: 'g-secret' },
      github: { enabled: false, clientId: null, clientSecret: null },
      facebook: { enabled: false, clientId: null, clientSecret: null },
    }),
    getInboxChannelApps: jest.fn().mockReturnValue({
      meta: { enabled: true, appId: 'app', appSecret: 'secret' },
      whatsapp: { enabled: false, configId: null },
      tiktok: { enabled: false, clientId: null, clientSecret: null },
      stored: true,
    }),
    getMarketingAttributionApps: jest.fn().mockReturnValue({
      meta: { enabled: true, appId: 'app', appSecret: 'secret' },
      google: {
        enabled: false,
        clientId: null,
        clientSecret: null,
        developerToken: null,
        loginCustomerId: null,
      },
      tiktok: { enabled: false, appId: null, appSecret: null },
      stored: true,
    }),
    getBillingSettings: jest.fn().mockReturnValue({
      minDepositBdt: 2000,
      refundPolicy: { enabled: false, periodDays: null },
      posGraceOrders: 10,
    }),
  };
  const billingMode = {
    isPostpaid: jest.fn().mockResolvedValue(false),
    // Registry reads billing state in ONE batched call (audit P1 N+1).
    registryBillingState: jest.fn(async (ids: string[]) =>
      new Map(
        ids.map((id) => [
          id,
          {
            postpaid: false,
            trusted: {
              enabled: false,
              depositHeld: 0,
              peakMonthly: 0,
              requiredDeposit: 0,
              unpaidDepositDue: 0,
              currency: 'BDT',
              reason: null,
              grantedAt: null,
            },
          },
        ]),
      ),
    ),
    getTrustedStatus: jest.fn().mockResolvedValue({
      enabled: false,
      depositHeld: 0,
      peakMonthly: 0,
      requiredDeposit: 0,
      unpaidDepositDue: 0,
      currency: 'BDT',
      reason: null,
      grantedAt: null,
    }),
  };
  const retention = {
    resolveTenantRetention: jest.fn().mockResolvedValue({
      tenantId: TENANT_ID,
      days: 90,
      source: 'plan',
      tenantOverrideDays: null,
      planDays: 90,
    }),
  };
  return {
    prisma,
    domainConfig,
    audit,
    platformMail,
    rateLimit,
    emailBalance,
    smsBalance,
    settings,
    billingMode,
    retention,
    // Registry + entitlements only use prisma; the other services are
    // stubs (billing/invoices predate this spec; emailBalance is the
    // SMTP worker's param). Phase 4 removed the ImpersonationService
    // constructor param (the consume route is deleted), so the
    // positional args start at billing.
    controller: withActor(new InternalController(
      {} as any,
      billingMode as any,
      {} as any,
      emailBalance as any,
      smsBalance as any,
      domainConfig as any,
      audit as any,
      platformMail as any,
      rateLimit as any,
      settings as any,
      retention as any,
      undefined,
      attachSqlFake(prisma, audit) as any,
    )),
  };
}

function tenantFixture(overrides: any[] = []) {
  return {
    id: TENANT_ID,
    slug: 'acme',
    status: 'ACTIVE',
    domains: [],
    subscription: {
      status: 'ACTIVE',
      trialEndsAt: null,
      currentPeriodStart: new Date('2026-12-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2026-12-31T00:00:00.000Z'),
    },
    planVersion: {
      id: 'pv-1',
      version: 1,
      price: 1000,
      currency: 'BDT',
      pricing: null,
      features: ['admin_products'],
      limits: { products: 100, staff_users: 5 },
      plan: { name: 'Growth' },
    },
    limitOverrides: overrides,
  };
}

describe('InternalController — registry domain config', () => {
  it('includes the live domain config in the registry payload', async () => {
    const { controller } = makeController();
    const result = await controller.registry();

    expect(result.domains).toMatchObject({
      primaryDomain: 'ecomate.bd',
      baseDomains: ['ecomate.bd'],
      customDomainCname: 'cname.ecomate.bd',
      platformHosts: {
        landing: 'www.ecomate.bd',
        platformAdmin: 'console.em.commercians.com',
      },
    });
  });
});

describe('InternalController — registry main/redirect hosts', () => {
  it('publishes only verified explicit redirect aliases', async () => {
    const { controller, prisma } = makeController();
    const tenant = tenantFixture();
    tenant.domains = [
      { host: 'acme.ecomate.bd', type: 'SUBDOMAIN', status: 'ACTIVE', isPrimary: false, role: 'STANDARD' },
      { host: 'example.com', type: 'CUSTOM', status: 'VERIFIED', isPrimary: false, role: 'REDIRECT' },
      { host: 'www.example.com', type: 'CUSTOM', status: 'VERIFIED', isPrimary: true, role: 'STANDARD' },
      { host: 'pending.example.com', type: 'CUSTOM', status: 'PENDING', isPrimary: false, role: 'REDIRECT' },
      { host: 'shop.example.com', type: 'CUSTOM', status: 'VERIFIED', isPrimary: false, role: 'STANDARD' },
    ];
    prisma.tenant.findMany.mockResolvedValue([tenant]);
    const result = await controller.registry();
    expect(result.tenants[0]).toMatchObject({
      mainHost: 'www.example.com',
      redirectHosts: ['example.com'],
    });
    expect(result.tenants[0].hosts).toContain('shop.example.com');
    expect(result.tenants[0].hosts).not.toContain('pending.example.com');
  });
});

describe('InternalController — effective limits', () => {
  it('applies per-tenant overrides to the registry limits', async () => {
    const { controller, prisma } = makeController();
    prisma.tenant.findMany.mockResolvedValue([
      tenantFixture([
        { key: 'products', value: 250 },
        { key: 'storage_mb', value: 2048 },
      ]),
    ]);

    const result = await controller.registry();

    expect(result.tenants[0].plan?.limits).toEqual({
      products: 250,
      staff_users: 5,
      storage_mb: 2048,
    });
  });

  it('keeps plan limits for tenants without overrides', async () => {
    const { controller, prisma } = makeController();
    prisma.tenant.findMany.mockResolvedValue([tenantFixture()]);

    const result = await controller.registry();

    expect(result.tenants[0].plan?.limits).toEqual({
      products: 100,
      staff_users: 5,
    });
  });

  it('applies overrides to the entitlement snapshot used by tenant refresh', async () => {
    const { controller, prisma } = makeController();
    prisma.tenant.findUnique.mockResolvedValue({
      ...tenantFixture([{ key: 'products', value: 7 }]),
      subscription: {
        status: 'ACTIVE',
        trialEndsAt: null,
        currentPeriodStart: new Date('2026-12-01T00:00:00.000Z'),
        currentPeriodEnd: new Date('2026-12-31T00:00:00.000Z'),
        planVersion: {
          id: 'pv-1',
          version: 1,
          features: ['admin_products'],
          limits: { products: 100, staff_users: 5 },
          trialDays: 14,
          graceDays: 7,
          plan: { name: 'Growth' },
        },
      },
      planVersion: null,
      trialEndsAt: null,
      graceEndsAt: null,
    });

    const result = await controller.entitlements(TENANT_ID);

    expect(result.plan?.limits).toEqual({ products: 7, staff_users: 5 });
    expect(result.overrides).toEqual([
      { key: 'products', value: 7, note: null },
    ]);
  });
});

describe('InternalController — media-retention (Slice 3)', () => {
  it('returns the resolved tenant retention for the backend cleanup job', async () => {
    const { controller, retention } = makeController();
    const result = await controller.mediaRetention(TENANT_ID);
    expect(retention.resolveTenantRetention).toHaveBeenCalledWith(TENANT_ID);
    expect(result).toEqual({
      tenantId: TENANT_ID,
      days: 90,
      source: 'plan',
      tenantOverrideDays: null,
      planDays: 90,
    });
  });
});

describe('InternalController — organization-limit (Phase 3, D12)', () => {
  it('returns the stored setting row when present', async () => {
    const { controller, prisma } = makeController();
    prisma.platformSetting.findUnique.mockResolvedValue({
      key: 'organization_limit',
      value: { limit: 3 },
    });

    const result = await controller.organizationLimit();

    expect(
      prisma.__sqlCalls.some(
        (c: any) => c.sql.includes('"PlatformSetting"') && c.params.includes('organization_limit'),
      ),
    ).toBe(true);
    expect(result).toEqual({ limit: 3, source: 'setting' });
  });

  it('accepts a bare JSON number as the stored value', async () => {
    const { controller, prisma } = makeController();
    prisma.platformSetting.findUnique.mockResolvedValue({
      key: 'organization_limit',
      value: 7,
    });

    expect(await controller.organizationLimit()).toEqual({
      limit: 7,
      source: 'setting',
    });
  });

  it('returns the D12 default (5) when no row exists', async () => {
    const { controller } = makeController();
    expect(await controller.organizationLimit()).toEqual({
      limit: 5,
      source: 'default',
    });
  });

  it('returns the default for a malformed row and clamps out-of-range values', async () => {
    const { controller, prisma } = makeController();
    prisma.platformSetting.findUnique.mockResolvedValue({
      key: 'organization_limit',
      value: { limit: 'abc' },
    });
    expect(await controller.organizationLimit()).toEqual({
      limit: 5,
      source: 'default',
    });

    prisma.platformSetting.findUnique.mockResolvedValue({
      key: 'organization_limit',
      value: { limit: 0 },
    });
    expect(await controller.organizationLimit()).toEqual({
      limit: 1,
      source: 'setting',
    });

    prisma.platformSetting.findUnique.mockResolvedValue({
      key: 'organization_limit',
      value: { limit: 2000 },
    });
    expect(await controller.organizationLimit()).toEqual({
      limit: 1000,
      source: 'setting',
    });
  });
});

describe('InternalController — oauth settings (console OAuth UI)', () => {
  it('returns the full stored OAuth config (secrets included) for the auth service', async () => {
    const { controller, settings } = makeController();
    const result = await controller.oauthSettings();
    expect(settings.getOAuth).toHaveBeenCalled();
    expect(result).toEqual({
      google: { enabled: true, clientId: 'g-id', clientSecret: 'g-secret' },
      github: { enabled: false, clientId: null, clientSecret: null },
      facebook: { enabled: false, clientId: null, clientSecret: null },
    });
  });
});

describe('InternalController — impersonations/consumed (Phase 3, D8)', () => {
  const body = {
    handoffId: HANDOFF_ID,
    organizationId: TENANT_ID,
    targetUserId: 'user_target-central-id',
    adminUserId: 'user_admin-central-id',
    consumedAt: new Date().toISOString(),
  };

  it('records the consumption as an audit row and returns recorded:true', async () => {
    const { controller, prisma, audit } = makeController();
    prisma.tenant.findUnique.mockResolvedValue({ id: TENANT_ID });

    const result = await controller.impersonationConsumed(body);

    expect(result).toEqual({ ok: true, recorded: true });
    expect(audit.record).toHaveBeenCalledWith({
      actorId: null,
      before: undefined,
      tenantId: TENANT_ID,
      action: 'tenant.impersonate.consumed',
      entity: 'Tenant',
      entityId: TENANT_ID,
      after: {
        handoffId: HANDOFF_ID,
        targetUserId: 'user_target-central-id',
        adminUserId: 'user_admin-central-id',
        consumedAt: body.consumedAt,
      },
    });
    // The central admin id is recorded in `after`, never as actorId
    // (AuditLog.actorId FKs to PlatformUser, which has no such row).
    expect(audit.record.mock.calls[0][0].actorId).toBeNull();
  });

  it('is idempotent: a retried callback with the same handoffId writes no second row', async () => {
    const { controller, prisma, audit } = makeController();
    prisma.tenant.findUnique.mockResolvedValue({ id: TENANT_ID });
    prisma.auditLog.findFirst.mockResolvedValue({ id: 'audit-1' });

    const result = await controller.impersonationConsumed(body);

    expect(result).toEqual({ ok: true, recorded: false, duplicate: true });
    expect(audit.record).not.toHaveBeenCalled();
    expect(
      prisma.__sqlCalls.some(
        (c: any) =>
          c.sql.includes('"AuditLog"') &&
          c.params.includes('tenant.impersonate.consumed') &&
          c.params.includes(HANDOFF_ID),
      ),
    ).toBe(true);
  });

  it('404s for an unknown tenant (no audit row)', async () => {
    const { controller, audit } = makeController();
    await expect(controller.impersonationConsumed(body)).rejects.toThrow(
      'Tenant not found',
    );
    expect(audit.record).not.toHaveBeenCalled();
  });
});

describe('InternalController — registry pricing + blocking', () => {
  const PAST = new Date(Date.now() - 86_400_000);
  const FUTURE = new Date(Date.now() + 86_400_000);

  function registryFixture(overrides: Record<string, unknown> = {}): any {
    return {
      ...tenantFixture(),
      graceEndsAt: null,
      blockingOverride: null,
      pricingOverrides: [],
      purchases: [],
      planVersion: {
        ...tenantFixture().planVersion,
        price: 0,
        currency: 'BDT',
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
      ...overrides,
    };
  }

  it('blocks the plan areas once a PAST_DUE tenant is past grace', async () => {
    const { controller, prisma } = makeController();
    const fixture = registryFixture({
      status: 'PAST_DUE',
      graceEndsAt: PAST,
      subscription: {
        status: 'PAST_DUE',
        trialEndsAt: null,
        currentPeriodStart: new Date('2026-12-01T00:00:00.000Z'),
        currentPeriodEnd: new Date('2026-12-31T00:00:00.000Z'),
      },
    });
    fixture.planVersion.pricing.blocking = {
      mode: 'grace_then_block',
      blockedAreas: ['products', 'pos'],
    };
    prisma.tenant.findMany.mockResolvedValue([fixture]);

    const result = await controller.registry();

    expect(result.tenants[0].blockedAreas).toEqual(['products', 'pos']);
  });

  it('does not block a PAST_DUE tenant still inside grace (grace_then_block)', async () => {
    const { controller, prisma } = makeController();
    const fixture = registryFixture({
      status: 'PAST_DUE',
      graceEndsAt: FUTURE,
      subscription: {
        status: 'PAST_DUE',
        trialEndsAt: null,
        currentPeriodStart: new Date('2026-12-01T00:00:00.000Z'),
        currentPeriodEnd: new Date('2026-12-31T00:00:00.000Z'),
      },
    });
    fixture.planVersion.pricing.blocking = {
      mode: 'grace_then_block',
      blockedAreas: ['products', 'pos'],
    };
    prisma.tenant.findMany.mockResolvedValue([fixture]);

    const result = await controller.registry();

    expect(result.tenants[0].blockedAreas).toEqual([]);
  });

  it('lets a per-tenant blocking override win over the plan config', async () => {
    const { controller, prisma } = makeController();
    const fixture = registryFixture({
      status: 'PAST_DUE',
      graceEndsAt: FUTURE,
      subscription: {
        status: 'PAST_DUE',
        trialEndsAt: null,
        currentPeriodStart: new Date('2026-12-01T00:00:00.000Z'),
        currentPeriodEnd: new Date('2026-12-31T00:00:00.000Z'),
      },
      blockingOverride: {
        mode: 'block_immediately',
        blockedAreas: ['products'],
      },
    });
    fixture.planVersion.pricing.blocking = {
      mode: 'grace_then_block',
      blockedAreas: ['products', 'pos'],
    };
    prisma.tenant.findMany.mockResolvedValue([fixture]);

    const result = await controller.registry();

    // block_immediately applies even inside the grace window.
    expect(result.tenants[0].blockedAreas).toEqual(['products']);
  });

  it('never blocks an ACTIVE tenant', async () => {
    const { controller, prisma } = makeController();
    const fixture = registryFixture();
    fixture.planVersion.pricing.blocking = {
      mode: 'block_immediately',
      blockedAreas: ['products', 'pos'],
    };
    prisma.tenant.findMany.mockResolvedValue([fixture]);

    const result = await controller.registry();

    expect(result.tenants[0].blockedAreas).toEqual([]);
  });

  it('carries the C2b quota state (included, period, grace, postpaid)', async () => {
    const { controller, prisma } = makeController();
    const periodStart = new Date('2026-12-01T00:00:00.000Z');
    const periodEnd = new Date('2026-12-31T00:00:00.000Z');
    const fixture = registryFixture({
      subscription: {
        status: 'ACTIVE',
        trialEndsAt: null,
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
      },
    });
    prisma.tenant.findMany.mockResolvedValue([fixture]);

    const result = await controller.registry();

    // metering included 0 (fixture) + settings default grace 10 + prepaid.
    expect(result.tenants[0].quotaState).toEqual({
      included: 0,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      posGraceOrders: 10,
      postpaid: false,
    });
  });

  it('lets the plan posGraceOrders override the settings default', async () => {
    const { controller, prisma } = makeController();
    const fixture = registryFixture();
    fixture.planVersion.pricing.blocking = {
      mode: 'grace_then_block',
      blockedAreas: ['products'],
      posGraceOrders: 25,
    };
    prisma.tenant.findMany.mockResolvedValue([fixture]);

    const result = await controller.registry();

    expect(result.tenants[0].quotaState.posGraceOrders).toBe(25);
  });

  it('marks a postpaid orders grant in the quota state', async () => {
    const { controller, prisma, billingMode } = makeController();
    billingMode.registryBillingState.mockResolvedValue(
      new Map([
        [
          TENANT_ID,
          {
            postpaid: true,
            trusted: {
              enabled: false,
              depositHeld: 0,
              peakMonthly: 0,
              requiredDeposit: 0,
              unpaidDepositDue: 0,
              currency: 'BDT',
              reason: null,
              grantedAt: null,
            },
          },
        ],
      ]),
    );
    prisma.tenant.findMany.mockResolvedValue([registryFixture()]);

    const result = await controller.registry();

    expect(result.tenants[0].quotaState.postpaid).toBe(true);
    // One batched call for all tenants, never per-tenant queries.
    expect(billingMode.registryBillingState).toHaveBeenCalledTimes(1);
    expect(billingMode.registryBillingState).toHaveBeenCalledWith(
      [TENANT_ID],
      'orders_per_month',
    );
    expect(billingMode.isPostpaid).not.toHaveBeenCalled();
  });

  it('publishes trusted postpaid status beside quotaState, null when never enabled', async () => {
    const { controller, prisma, billingMode } = makeController();
    prisma.tenant.findMany.mockResolvedValue([registryFixture()]);

    const result = await controller.registry();
    expect(result.tenants[0].trustedPostpaid).toBeNull();

    billingMode.registryBillingState.mockResolvedValue(
      new Map([
        [
          TENANT_ID,
          {
            postpaid: true,
            trusted: {
              enabled: true,
              depositHeld: 1200,
              peakMonthly: 1200,
              requiredDeposit: 1200,
              unpaidDepositDue: 0,
              currency: 'BDT',
              reason: 'Key client',
              grantedAt: new Date('2026-12-16T00:00:00.000Z'),
            },
          },
        ],
      ]),
    );
    const trusted = await controller.registry();
    expect(trusted.tenants[0].trustedPostpaid).toMatchObject({
      enabled: true,
      depositHeld: 1200,
      requiredDeposit: 1200,
    });
  });

  it('resolves effective pricing: override beats purchase beats plan', async () => {
    const { controller, prisma } = makeController();
    prisma.tenant.findMany.mockResolvedValue([
      registryFixture({
        id: 'tenant-pricing-1',
        pricingOverrides: [{ key: 'per_order_rate', value: 2 }],
        purchases: [
          {
            type: 'RATE_TIER',
            feeKey: 'lifetime-pro',
            effect: { type: 'rate_tier', perOrderRate: 1.5 },
          },
        ],
      }),
      registryFixture({
        id: 'tenant-pricing-2',
        purchases: [
          {
            type: 'RATE_TIER',
            feeKey: 'lifetime-pro',
            effect: { type: 'rate_tier', perOrderRate: 1.5 },
          },
        ],
      }),
      registryFixture({ id: 'tenant-pricing-3' }),
    ]);

    const result = await controller.registry();

    expect(result.tenants[0].effectivePricing).toEqual({
      baseFee: 0,
      ratePerUnit: 2,
      minimumMonthly: 500,
      currency: 'BDT',
    });
    expect(result.tenants[1].effectivePricing.ratePerUnit).toBe(1.5);
    expect(result.tenants[2].effectivePricing.ratePerUnit).toBe(10);
  });

  it('unions add-on + unlock features and merges add-on limits with max()', async () => {
    const { controller, prisma } = makeController();
    const fixture = registryFixture();
    fixture.subscription = {
      status: 'ACTIVE',
      trialEndsAt: null,
      currentPeriodStart: new Date('2026-12-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2026-12-31T00:00:00.000Z'),
      addOns: [
        {
          addOn: {
            features: ['inbox'],
            limits: { products: 500, inbox_accounts: 5 },
          },
        },
      ],
    };
    fixture.purchases = [
      {
        type: 'FEATURE_UNLOCK',
        feeKey: 'unlock-analytics',
        effect: { type: 'feature_unlock', features: ['analytics'] },
      },
    ];
    fixture.limitOverrides = [{ key: 'products', value: 250 }];
    prisma.tenant.findMany.mockResolvedValue([fixture]);

    const result = await controller.registry();

    expect(result.tenants[0].plan?.features).toEqual(
      expect.arrayContaining(['admin_products', 'inbox', 'analytics']),
    );
    // Plan 100, override 250, add-on 500 → the max wins (500). The
    // unknown inbox_accounts key is dropped, never merged.
    expect(result.tenants[0].plan?.limits).toEqual({
      products: 500,
      staff_users: 5,
    });
  });

  it('an add-on grant never caps an unlimited (absent) plan limit', async () => {
    const { controller, prisma } = makeController();
    const fixture = registryFixture();
    fixture.planVersion.limits = { staff_users: 5 }; // products absent = unlimited
    fixture.subscription = {
      status: 'ACTIVE',
      trialEndsAt: null,
      currentPeriodStart: new Date('2026-12-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2026-12-31T00:00:00.000Z'),
      addOns: [
        { addOn: { features: [], limits: { products: 500, staff_users: 2 } } },
      ],
    };
    prisma.tenant.findMany.mockResolvedValue([fixture]);

    const result = await controller.registry();

    expect(result.tenants[0].plan?.limits).toEqual({ staff_users: 5 });
  });

  it('prunes a feature whose dependency is not in the effective set', async () => {
    const { controller, prisma } = makeController();
    const fixture = registryFixture();
    fixture.planVersion.features = ['admin_products', 'admin_orders'];
    fixture.subscription = {
      status: 'ACTIVE',
      trialEndsAt: null,
      currentPeriodStart: new Date('2026-12-01T00:00:00.000Z'),
      currentPeriodEnd: new Date('2026-12-31T00:00:00.000Z'),
      // admin_discount_campaigns needs admin_coupons, which nobody granted.
      addOns: [
        { addOn: { features: ['admin_discount_campaigns'], limits: {} } },
      ],
    };
    prisma.tenant.findMany.mockResolvedValue([fixture]);

    const result = await controller.registry();

    expect(result.tenants[0].plan?.features).toEqual([
      'admin_products',
      'admin_orders',
    ]);
  });
});

describe('InternalController — auth-mail/send (Option 2, 2026-11-27)', () => {
  // Domain config for the auth-mail tests: staging-shaped — the auth
  // host derives as auth.<appDomain> and tenant hosts live under faah.net.
  const AUTH_DOMAINS = {
    primaryDomain: 'faah.net',
    appDomain: 'staging.em.commercians.com',
    baseDomains: ['faah.net'],
    landingUrl: 'https://www.ecomate.bd',
    adminUrl: 'https://saas.staging.em.commercians.com',
    customDomainCname: 'cname.faah.net',
    allowExternalFallback: false,
    primaryHealthy: true,
    platformHosts: {
      landing: 'www.ecomate.bd',
      platformAdmin: 'saas.staging.em.commercians.com',
      platformApi: 'api.staging.em.commercians.com',
      webhooks: 'api.staging.em.commercians.com',
    },
  };

  function authMailController() {
    const ctx = makeController();
    ctx.domainConfig.getConfig.mockReturnValue(AUTH_DOMAINS);
    return ctx;
  }

  it('sends an OTP sign-in mail: templates + audit, no balance consume', async () => {
    const { controller, platformMail, rateLimit, audit, emailBalance } =
      authMailController();

    const result = await controller.authMailSend({
      to: 'owner@test.com',
      kind: 'otp-sign-in',
      otp: '123456',
    } as any);

    expect(result).toEqual({ delivered: true });
    expect(platformMail.sendAuthMail).toHaveBeenCalledWith({
      to: 'owner@test.com',
      kind: 'otp-sign-in',
      otp: '123456',
      url: undefined,
    });
    // Rate limits: per-recipient (lowercased) then global, 20 / 200 per minute.
    expect(rateLimit.assert).toHaveBeenNthCalledWith(
      1,
      'auth-mail:to:owner@test.com',
      20,
      60_000,
      expect.any(String),
    );
    expect(rateLimit.assert).toHaveBeenNthCalledWith(
      2,
      'auth-mail:global',
      200,
      60_000,
      expect.any(String),
    );
    // Audit carries only {to, kind, sent} — never the OTP or a URL.
    expect(audit.record).toHaveBeenCalledWith({
      action: 'platform.auth_mail.send',
      entity: 'AuthMail',
      after: { to: 'owner@test.com', kind: 'otp-sign-in', sent: true },
    });
    // Platform auth mail is platform cost: the tenant relay is untouched.
    expect(emailBalance.relaySend).not.toHaveBeenCalled();
  });

  it('accepts the other OTP kinds and lowercases the per-recipient key', async () => {
    const { controller, platformMail, rateLimit } = authMailController();

    await controller.authMailSend({
      to: 'Owner@Test.com',
      kind: 'otp-forget-password',
      otp: '123456',
    } as any);
    await controller.authMailSend({
      to: 'owner@test.com',
      kind: 'otp-email-verification',
      otp: '123456',
    } as any);

    expect(platformMail.sendAuthMail).toHaveBeenNthCalledWith(1, {
      to: 'Owner@Test.com',
      kind: 'otp-forget-password',
      otp: '123456',
      url: undefined,
    });
    expect(rateLimit.assert).toHaveBeenCalledWith(
      'auth-mail:to:owner@test.com',
      20,
      60_000,
      expect.any(String),
    );
  });

  it('accepts verification/reset links on the auth host and tenant hosts', async () => {
    const { controller, platformMail } = authMailController();

    await controller.authMailSend({
      to: 'owner@test.com',
      kind: 'verification',
      url: 'https://auth.staging.em.commercians.com/verify?token=test-token',
    } as any);
    await controller.authMailSend({
      to: 'owner@test.com',
      kind: 'reset',
      url: 'https://auth.staging.em.commercians.com/reset?token=test-token',
    } as any);

    expect(platformMail.sendAuthMail).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['OTP kind without an OTP', { to: 'a@b.co', kind: 'otp-sign-in' }],
    ['OTP too short', { to: 'a@b.co', kind: 'otp-sign-in', otp: '12345' }],
    ['OTP too long', { to: 'a@b.co', kind: 'otp-sign-in', otp: '1234567' }],
    ['OTP non-numeric', { to: 'a@b.co', kind: 'otp-sign-in', otp: '12345a' }],
    [
      'OTP kind with a URL',
      { to: 'a@b.co', kind: 'otp-sign-in', otp: '123456', url: 'https://auth.staging.em.commercians.com/x' },
    ],
    ['verification without a URL', { to: 'a@b.co', kind: 'verification' }],
    [
      'verification with an OTP',
      { to: 'a@b.co', kind: 'verification', otp: '123456', url: 'https://auth.staging.em.commercians.com/x' },
    ],
    ['reset without a URL', { to: 'a@b.co', kind: 'reset' }],
    [
      'http link (not https)',
      { to: 'a@b.co', kind: 'reset', url: 'http://auth.staging.em.commercians.com/x' },
    ],
    [
      'unrelated host',
      { to: 'a@b.co', kind: 'reset', url: 'https://evil.example.com/reset?token=test-token' },
    ],
    [
      'bare tenant base domain is not a tenant host',
      { to: 'a@b.co', kind: 'reset', url: 'https://faah.net/reset?token=test-token' },
    ],
    [
      'credentials in the URL',
      { to: 'a@b.co', kind: 'reset', url: 'https://user:pass@auth.staging.em.commercians.com/reset?token=test-token' },
    ],
    ['not a URL at all', { to: 'a@b.co', kind: 'reset', url: 'not-a-url' }],
  ])('rejects %s with 400 and sends nothing', async (_label, body) => {
    const { controller, platformMail, rateLimit, audit } = authMailController();

    await expect(controller.authMailSend(body as any)).rejects.toThrow(
      BadRequestException,
    );
    expect(platformMail.sendAuthMail).not.toHaveBeenCalled();
    expect(rateLimit.assert).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('maps SMTP-unconfigured to 503 and audits platform_smtp_unconfigured', async () => {
    const { controller, platformMail, audit } = authMailController();
    platformMail.sendAuthMail.mockRejectedValue(
      new ServiceUnavailableException(
        'Email delivery is not configured. Set SMTP settings first.',
      ),
    );

    await expect(
      controller.authMailSend({
        to: 'owner@test.com',
        kind: 'otp-sign-in',
        otp: '123456',
      } as any),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);

    expect(audit.record).toHaveBeenCalledWith({
      action: 'platform.auth_mail.send',
      entity: 'AuthMail',
      after: {
        to: 'owner@test.com',
        kind: 'otp-sign-in',
        sent: false,
        reason: 'platform_smtp_unconfigured',
      },
    });
  });

  it('maps transport failures to 502 (not 503) and audits send_failed', async () => {
    const { controller, platformMail, audit } = authMailController();
    platformMail.sendAuthMail.mockRejectedValue(
      new Error('535 Incorrect authentication data'),
    );

    await expect(
      controller.authMailSend({
        to: 'owner@test.com',
        kind: 'otp-sign-in',
        otp: '123456',
      } as any),
    ).rejects.toBeInstanceOf(BadGatewayException);

    expect(audit.record).toHaveBeenCalledWith({
      action: 'platform.auth_mail.send',
      entity: 'AuthMail',
      after: {
        to: 'owner@test.com',
        kind: 'otp-sign-in',
        sent: false,
        reason: 'send_failed',
      },
    });
  });

  it('propagates the 429 and never sends when rate-limited', async () => {
    const { controller, platformMail, rateLimit, audit } = authMailController();
    rateLimit.assert.mockRejectedValueOnce(
      new HttpException('Too many requests.', HttpStatus.TOO_MANY_REQUESTS),
    );

    await expect(
      controller.authMailSend({
        to: 'owner@test.com',
        kind: 'otp-sign-in',
        otp: '123456',
      } as any),
    ).rejects.toThrow('Too many requests.');

    expect(platformMail.sendAuthMail).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
});

describe('InternalController — SMS relay', () => {
  it('saas-sms/send rate-limits then relays via the SMS balance', async () => {
    const { controller, smsBalance, rateLimit } = makeController();
    const dto = {
      tenantId: TENANT_ID,
      to: '01712345678',
      message: 'Your EcoMate code is 123456',
      reference: 'otp-req-1',
    };
    const result = await controller.saasSmsSend(dto);
    expect(result).toEqual({ sent: true, remaining: 9, segments: 1 });
    expect(rateLimit.assert).toHaveBeenCalledTimes(2);
    // Recipient bucket keyed by the normalized number, so 01... and
    // +880... spellings share one limit.
    expect(rateLimit.assert).toHaveBeenCalledWith(
      'saas-sms:to:8801712345678',
      20,
      60_000,
      expect.any(String),
    );
    expect(smsBalance.relaySend).toHaveBeenCalledWith(dto);
  });

  it('tenant-sms/send rate-limits per recipient, tenant, and global, then sends', async () => {
    const { controller, smsBalance, rateLimit } = makeController();
    const dto = {
      tenantId: TENANT_ID,
      to: '+8801712345678',
      message: 'Your order #1042 is confirmed.',
      reference: 'order-1042:confirmed',
    };
    const result = await controller.tenantSmsSend(dto);
    expect(result).toEqual({
      sent: true,
      remaining: 9,
      segments: 1,
      messageId: 'mid-1',
    });
    expect(rateLimit.assert).toHaveBeenCalledTimes(3);
    expect(rateLimit.assert).toHaveBeenCalledWith(
      `tenant-sms:to:${TENANT_ID}:8801712345678`,
      10,
      60_000,
      expect.any(String),
    );
    expect(rateLimit.assert).toHaveBeenCalledWith(
      `tenant-sms:tenant:${TENANT_ID}`,
      180,
      60_000,
      expect.any(String),
    );
    expect(rateLimit.assert).toHaveBeenCalledWith(
      'tenant-sms:global',
      900,
      60_000,
      expect.any(String),
    );
    expect(smsBalance.tenantOrderSend).toHaveBeenCalledWith(dto);
  });

  it('tenant-sms/send does not send when a rate limit trips', async () => {
    const { controller, smsBalance, rateLimit } = makeController();
    rateLimit.assert.mockRejectedValueOnce(new Error('Too many order SMS'));
    await expect(
      controller.tenantSmsSend({
        tenantId: TENANT_ID,
        to: '01712345678',
        message: 'Your order is confirmed.',
        reference: 'order-1:confirmed',
      }),
    ).rejects.toThrow('Too many order SMS');
    expect(smsBalance.tenantOrderSend).not.toHaveBeenCalled();
  });

  it('sms-balance delegates to getInternalBalance', async () => {
    const { controller, smsBalance } = makeController();
    await controller.tenantSmsBalance(TENANT_ID);
    expect(smsBalance.getInternalBalance).toHaveBeenCalledWith(TENANT_ID);
  });

  it('sms-availability delegates to getAvailability', async () => {
    const { controller, smsBalance } = makeController();
    const result = await controller.smsAvailability(TENANT_ID);
    expect(result).toEqual({
      gatewayConfigured: true,
      balance: 10,
      available: true,
    });
    expect(smsBalance.getAvailability).toHaveBeenCalledWith(TENANT_ID);
  });

  it('tenants/:id/sms-topups delegates to createTopUp', async () => {
    const { controller, smsBalance } = makeController();
    await controller.createTenantSmsTopUp(TENANT_ID, { amountBDT: 500 });
    expect(smsBalance.createTopUp).toHaveBeenCalledWith(TENANT_ID, 500);
  });
});

describe('InternalController — inbox channel apps + bindings', () => {
  const claim = {
    channel: 'Messenger',
    externalAccountId: 'page-123',
    tenantId: TENANT_ID,
    connectionId: 'conn-1',
  };

  it('settings/inbox-channel-apps returns the full stored config', async () => {
    const { controller, settings } = makeController();
    const result = await controller.inboxChannelAppsSettings();
    expect(settings.getInboxChannelApps).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ stored: true });
  });

  it('settings/marketing-attribution-apps returns the full stored config', async () => {
    const { controller, settings } = makeController();
    const result = await controller.marketingAttributionAppsSettings();
    expect(settings.getMarketingAttributionApps).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ stored: true });
  });

  it('claim creates, re-claim by same tenant is idempotent', async () => {
    const { controller } = makeController();
    await expect(controller.claimInboxBinding(claim)).resolves.toEqual({
      channel: 'messenger',
      externalAccountId: 'page-123',
      tenantId: TENANT_ID,
      connectionId: 'conn-1',
      status: 'ACTIVE',
    });
    await expect(
      controller.claimInboxBinding({ ...claim, connectionId: 'conn-2' }),
    ).resolves.toMatchObject({ connectionId: 'conn-2', status: 'ACTIVE' });
  });

  it('claim by another tenant conflicts (409) without owner data', async () => {
    const { controller } = makeController();
    await controller.claimInboxBinding(claim);
    const err = await controller
      .claimInboxBinding({ ...claim, tenantId: 'other-tenant' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getStatus()).toBe(409);
    expect(err.message).not.toContain(TENANT_ID);
  });

  it('resolve returns owner, 404 when unbound, 400 when params missing', async () => {
    const { controller } = makeController();
    await expect(
      controller.resolveInboxBinding('messenger', 'page-123'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await controller.claimInboxBinding(claim);
    await expect(
      controller.resolveInboxBinding('messenger', 'page-123'),
    ).resolves.toEqual({
      tenantId: TENANT_ID,
      connectionId: 'conn-1',
      status: 'ACTIVE',
    });
    await expect(controller.resolveInboxBinding()).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('release only by the owning tenant; then the account is claimable', async () => {
    const { controller } = makeController();
    await controller.claimInboxBinding(claim);
    await expect(
      controller.releaseInboxBinding({
        channel: 'messenger',
        externalAccountId: 'page-123',
        tenantId: 'other-tenant',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.releaseInboxBinding({
        channel: 'messenger',
        externalAccountId: 'page-123',
        tenantId: TENANT_ID,
      }),
    ).resolves.toMatchObject({ released: true });
    await expect(
      controller.claimInboxBinding({ ...claim, tenantId: 'other-tenant' }),
    ).resolves.toMatchObject({ tenantId: 'other-tenant' });
  });
});

describe('InternalController — tenants/resolve-host (Go courier intake)', () => {
  function withTenant(prisma: any, tenant: any) {
    prisma.tenant.findUnique.mockImplementation(async ({ where }: any) =>
      tenant && where.slug === tenant.slug ? tenant : null,
    );
  }

  it('resolves a slug subdomain (case/port normalised)', async () => {
    const { controller, prisma } = makeController();
    withTenant(prisma, { id: TENANT_ID, slug: 'acme', status: 'ACTIVE' });
    await expect(controller.resolveTenantHost('ACME.ecomate.bd:443')).resolves.toEqual({
      tenantId: TENANT_ID,
      slug: 'acme',
      status: 'ACTIVE',
    });
  });

  it('resolves a slug on an alias base domain', async () => {
    const { controller, prisma, domainConfig } = makeController();
    domainConfig.getConfig.mockReturnValue({
      ...domainConfig.getConfig(),
      baseDomains: ['ecomate.bd', 'staging.ecomate.bd'],
    });
    withTenant(prisma, { id: TENANT_ID, slug: 'acme', status: 'ACTIVE' });
    await expect(
      controller.resolveTenantHost('acme.staging.ecomate.bd'),
    ).resolves.toMatchObject({ tenantId: TENANT_ID, slug: 'acme' });
  });

  it('suspended tenant still resolves with its status (processing decides)', async () => {
    const { controller, prisma } = makeController();
    withTenant(prisma, { id: TENANT_ID, slug: 'acme', status: 'SUSPENDED' });
    await expect(controller.resolveTenantHost('acme.ecomate.bd')).resolves.toEqual({
      tenantId: TENANT_ID,
      slug: 'acme',
      status: 'SUSPENDED',
    });
  });

  it('resolves verified custom domains and redirect aliases', async () => {
    const { controller, prisma } = makeController();
    prisma.tenantDomain.findUnique.mockResolvedValue({
      type: 'CUSTOM',
      status: 'VERIFIED',
      tenant: { id: TENANT_ID, slug: 'acme', status: 'ACTIVE' },
    });
    await expect(controller.resolveTenantHost('shop.example.com')).resolves.toEqual({
      tenantId: TENANT_ID,
      slug: 'acme',
      status: 'ACTIVE',
    });
    expect(
      prisma.__sqlCalls.some(
        (c: any) => c.sql.includes('"TenantDomain"') && c.params.includes('shop.example.com'),
      ),
    ).toBe(true);
  });

  it('404s pending custom domains (registry hosts rule)', async () => {
    const { controller, prisma } = makeController();
    prisma.tenantDomain.findUnique.mockResolvedValue({
      type: 'CUSTOM',
      status: 'PENDING',
      tenant: { id: TENANT_ID, slug: 'acme', status: 'ACTIVE' },
    });
    await expect(controller.resolveTenantHost('shop.example.com')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('404s platform, reserved, unknown-slug, dotted and cname hosts', async () => {
    const { controller, prisma } = makeController();
    withTenant(prisma, { id: TENANT_ID, slug: 'acme', status: 'ACTIVE' });
    for (const host of [
      'www.ecomate.bd',
      'ecomate.bd',
      'console.em.commercians.com',
      'api.ecomate.bd',
      'cname.ecomate.bd',
      'admin.ecomate.bd',
      'unknown-shop.ecomate.bd',
      'foo.bar.ecomate.bd',
      'no-such.example.org',
    ]) {
      await expect(controller.resolveTenantHost(host)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    }
  });

  it('404s DELETED tenants on slug and custom hosts', async () => {
    const { controller, prisma } = makeController();
    withTenant(prisma, { id: TENANT_ID, slug: 'acme', status: 'DELETED' });
    await expect(controller.resolveTenantHost('acme.ecomate.bd')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    prisma.tenantDomain.findUnique.mockResolvedValue({
      type: 'CUSTOM',
      status: 'ACTIVE',
      tenant: { id: TENANT_ID, slug: 'acme', status: 'DELETED' },
    });
    await expect(controller.resolveTenantHost('shop.example.com')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('400s a missing host', async () => {
    const { controller } = makeController();
    await expect(controller.resolveTenantHost()).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(controller.resolveTenantHost('  ')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('InternalController — system tenant internal entitlements', () => {
  it('publishes every inbox channel feature for the system tenant, no plan needed', async () => {
    const { controller, prisma } = makeController();
    prisma.tenant.findMany.mockResolvedValue([
      {
        id: 'system-1',
        slug: 'ecomate-support',
        name: 'EcoMate Support',
        isSystem: true,
        status: 'ACTIVE',
        trialEndsAt: null,
        graceEndsAt: null,
        domains: [],
        subscription: null,
        planVersion: null,
        limitOverrides: [],
        blockingOverride: null,
        pricingOverrides: [],
        purchases: [],
      },
    ]);

    const result = await controller.registry();

    expect(result.tenants[0].isSystem).toBe(true);
    expect(result.tenants[0].plan?.name).toBe('EcoMate Support');
    expect(result.tenants[0].plan?.features).toEqual(
      expect.arrayContaining([
        'admin_unified_inbox',
        'storefront',
        'inbox_facebook',
        'inbox_instagram',
        'inbox_whatsapp',
        'inbox_tiktok',
        'inbox_website_chat',
      ]),
    );
    expect(result.tenants[0].blockedAreas).toEqual([]);
    expect(result.tenants[0].quotaState).toMatchObject({
      included: null,
      postpaid: true,
    });
  });
  it('tenant-facing payment methods are active + PUBLIC only, with QR', async () => {
    const { controller, prisma } = makeController();

    await controller.paymentMethods();

    const call = prisma.__sqlCalls.find((c: any) => c.sql.includes('"PaymentMethod"'));
    expect(call.sql).toContain('qrMediaUrl');
    expect(call.sql).toMatch(/isActive.*true/i);
    expect(call.sql).toContain('PUBLIC');
    expect(call.sql).toMatch(/ORDER BY.*sortOrder.*name/is);
  });
});
