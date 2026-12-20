import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import BigNumber from 'bignumber.js';
import { PlansService } from './plans.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const prisma: any = {
  plan: {
    findMany: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  planVersion: {
    findMany: jest.fn().mockResolvedValue([]),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    create: jest.fn(),
    update: jest.fn().mockResolvedValue({}),
  },
  subscription: {
    findMany: jest.fn(),
    update: jest.fn().mockResolvedValue({}),
  },
  tenant: {
    update: jest.fn().mockResolvedValue({}),
  },
  // Handles both the array form (other methods) and the callback form
  // (setDefaultVersion): the callback receives the same mock as its tx client.
  $transaction: jest.fn(async (arg: any) =>
    typeof arg === 'function' ? arg(prisma) : Promise.all(arg),
  ),
  $executeRaw: jest.fn().mockResolvedValue(1),
};

const audit = { record: jest.fn() };
const settings = {
  getTrialDefaults: jest.fn().mockReturnValue({ trialDays: 30, graceDays: 10 }),
};
const refresh = {
  pushRefresh: jest.fn().mockResolvedValue({ ok: true }),
};
const service = withActor(new PlansService(audit as any, settings as any, refresh as any, attachSqlFake(prisma, audit) as any));

const basePlanDto = {
  slug: 'starter',
  name: 'Starter',
  price: 999,
  features: ['admin_products'],
  limits: { products: 100 },
};

/**
 * A valid E2 effective date: 00:00 Dhaka on the 1st of the month after
 * the month containing (now + 30 days) — always ≥30 days out and on a
 * month boundary.
 */
function futureMonthBoundary(): string {
  const t = Date.now() + 30 * 86_400_000;
  const dhaka = new Date(t + 6 * 3_600_000);
  const boundaryUtc = Date.UTC(
    dhaka.getUTCFullYear(),
    dhaka.getUTCMonth() + 1,
    1,
    0,
    0,
    0,
  );
  return new Date(boundaryUtc - 6 * 3_600_000).toISOString();
}

describe('PlansService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.__sqlReset?.();
    audit.record.mockResolvedValue(undefined);
    prisma.planVersion.findFirst.mockResolvedValue(null);
    prisma.planVersion.findUnique.mockResolvedValue(null);
    prisma.planVersion.findMany.mockResolvedValue([]);
    prisma.subscription.findMany.mockResolvedValue([]);
    // PAYG safe-rate check (G9) reads all active plans on every
    // create/add-version — default to "no other plans".
    prisma.plan.findMany.mockResolvedValue([]);
  });

  it('lists plans with Decimal prices converted to JSON numbers', async () => {
    prisma.plan.findMany.mockResolvedValue([
      {
        id: 'plan-1',
        slug: 'growth',
        versions: [
          { id: 'v2', version: 2, price: new BigNumber('1500.50') },
          { id: 'v1', version: 1, price: new BigNumber('999') },
        ],
      },
    ]);

    prisma.planVersion.findMany.mockResolvedValue([
      { id: 'v2', planId: 'plan-1', version: 2, price: '1500.50' },
      { id: 'v1', planId: 'plan-1', version: 1, price: '999' },
    ]);
    const result = await service.list();

    expect(result[0].versions[0].price).toBe(1500.5);
    expect(typeof result[0].versions[0].price).toBe('number');
    expect(result[0].versions[1].price).toBe(999);
    expect(result[0].currentVersion.price).toBe(1500.5);
    expect(JSON.parse(JSON.stringify(result))[0].versions[0].price).toBe(
      1500.5,
    );
  });

  it('creates a plan with version 1 and writes an audit row', async () => {
    prisma.plan.findUnique.mockResolvedValue(null);
    prisma.plan.create.mockResolvedValue({
      id: 'plan-1',
      slug: 'starter',
      name: 'Starter',
      versions: [{ id: 'v1', version: 1 }],
    });

    const result = await service.create(basePlanDto as any);

    expect(prisma.plan.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ slug: 'starter' }),
      }),
    );
    expect(prisma.planVersion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          version: 1,
          features: ['admin_products'],
          limits: { products: 100 },
        }),
      }),
    );
    expect(Number(prisma.planVersion.create.mock.calls[0][0].data.price)).toBe(999);
    expect(result.id).toEqual(expect.any(String));
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'plan.create', entityId: result.id }),
    );
  });

  it('rejects a duplicate plan slug', async () => {
    prisma.plan.findUnique.mockResolvedValue({ id: 'existing' });

    await expect(
      service.create(basePlanDto as any),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('uses the platform trial defaults when the DTO omits trial/grace days', async () => {
    prisma.plan.findUnique.mockResolvedValue(null);
    prisma.plan.create.mockResolvedValue({
      id: 'plan-1',
      slug: 'starter',
      versions: [{ id: 'v1', version: 1 }],
    });

    await service.create(basePlanDto as any);

    const data = prisma.planVersion.create.mock.calls[0][0].data;
    expect(data.trialDays).toBe(30);
    expect(data.graceDays).toBe(10);
  });

  it('explicit DTO trial/grace days win over the platform defaults', async () => {
    prisma.plan.findUnique.mockResolvedValue(null);
    prisma.plan.create.mockResolvedValue({
      id: 'plan-1',
      slug: 'starter',
      versions: [{ id: 'v1', version: 1 }],
    });

    await service.create(
      { ...basePlanDto, trialDays: 5, graceDays: 3 } as any,
      'platform-user-1',
    );

    const data = prisma.planVersion.create.mock.calls[0][0].data;
    expect(data.trialDays).toBe(5);
    expect(data.graceDays).toBe(3);
  });

  it('falls back to the platform defaults for a new version without a previous value', async () => {
    prisma.plan.findUnique.mockResolvedValue({ id: 'plan-1', slug: 'starter' });
    prisma.planVersion.findFirst.mockResolvedValue({
      version: 2, price: 1499,
      currency: 'BDT',
      interval: 'MONTHLY',
      trialDays: undefined,
      graceDays: undefined,
      features: [],
      limits: {},
    });
    prisma.planVersion.create.mockResolvedValue({
      id: 'v3',
      version: 3,
      planId: 'plan-1',
    });

    await service.addVersion('plan-1', { price: 1499 } as any);

    const data = prisma.planVersion.create.mock.calls[0][0].data;
    expect(data.trialDays).toBe(30);
    expect(data.graceDays).toBe(10);
  });

  it('creates the next immutable version', async () => {
    prisma.plan.findUnique.mockResolvedValue({
      id: 'plan-1',
      slug: 'starter',
    });
    prisma.planVersion.findFirst.mockResolvedValue({
      version: 2, price: 1499,
      currency: 'BDT',
      interval: 'MONTHLY',
      trialDays: 14,
      features: ['admin_products'],
      limits: { products: 100 },
      graceDays: 7,
    });
    prisma.planVersion.create.mockResolvedValue({
      id: 'v3',
      version: 3,
      planId: 'plan-1',
    });

    const result = await service.addVersion(
      'plan-1',
      { price: 1499 } as any,
      'platform-user-1',
    );

    expect(prisma.planVersion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ planId: 'plan-1', version: 3 }),
      }),
    );
    expect(result.version).toBe(3);
  });

  describe('pricing', () => {
    const METERED_PRICING = {
      pricingVersion: 1,
      baseFee: { amount: 0, currency: 'BDT' },
      billingCycle: 'MONTHLY',
      metering: {
        metric: 'orders_per_month',
        included: 50,
        ratePerUnit: 10,
        minimumMonthly: 500,
      },
      freeMonths: 1,
    };

    it('derives price and interval from a supplied pricing document', async () => {
      prisma.plan.findUnique.mockResolvedValue(null);
      prisma.plan.create.mockResolvedValue({
        id: 'plan-1',
        slug: 'starter',
        versions: [{ id: 'v1', version: 1 }],
      });

      await service.create(
        {
          ...basePlanDto,
          price: 999,
          pricing: {
            ...METERED_PRICING,
            baseFee: { amount: 1200, currency: 'BDT' },
            billingCycle: 'YEARLY',
          },
        } as any,
        'platform-user-1',
      );

      const version = prisma.planVersion.create.mock.calls[0][0].data;
      // The document wins over the legacy price/interval fields.
      expect(Number(version.price)).toBe(1200);
      expect(version.interval).toBe('YEARLY');
      expect(version.pricing).toMatchObject({
        pricingVersion: 1,
        baseFee: { amount: 1200, currency: 'BDT' },
        billingCycle: 'YEARLY',
        metering: expect.objectContaining({ ratePerUnit: 10 }),
        freeMonths: 1,
      });
    });

    it('builds a fixed-price document when no pricing is supplied', async () => {
      prisma.plan.findUnique.mockResolvedValue(null);
      prisma.plan.create.mockResolvedValue({
        id: 'plan-1',
        slug: 'starter',
        versions: [{ id: 'v1', version: 1 }],
      });

      await service.create(basePlanDto as any);

      const version = prisma.planVersion.create.mock.calls[0][0].data;
      expect(Number(version.price)).toBe(999);
      expect(version.pricing).toEqual({
        pricingVersion: 1,
        baseFee: { amount: 999, currency: 'BDT' },
        billingCycle: 'MONTHLY',
      });
    });

    it('rejects an invalid pricing document', async () => {
      prisma.plan.findUnique.mockResolvedValue(null);

      await expect(
        service.create(
          {
            ...basePlanDto,
            pricing: {
              pricingVersion: 1,
              baseFee: { amount: 0, currency: 'BDT' },
              billingCycle: 'MONTHLY',
              metering: {
                metric: 'teleportations',
                included: 0,
                ratePerUnit: 10,
              },
            },
          } as any,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.plan.create).not.toHaveBeenCalled();
    });

    it('rejects a billingCycle that conflicts with the explicit interval', async () => {
      prisma.plan.findUnique.mockResolvedValue(null);

      await expect(
        service.create(
          {
            ...basePlanDto,
            interval: 'MONTHLY',
            pricing: { ...METERED_PRICING, billingCycle: 'YEARLY' },
          } as any,
        ),
      ).rejects.toThrow('conflicts with the supplied interval');
    });

    it('maps WEEKLY_7D to a 7-day custom interval', async () => {
      prisma.plan.findUnique.mockResolvedValue(null);
      prisma.plan.create.mockResolvedValue({
        id: 'plan-1',
        slug: 'starter',
        versions: [{ id: 'v1', version: 1 }],
      });

      await service.create(
        {
          ...basePlanDto,
          pricing: { ...METERED_PRICING, billingCycle: 'WEEKLY_7D' },
        } as any,
        'platform-user-1',
      );

      const version = prisma.planVersion.create.mock.calls[0][0].data;
      expect(version.interval).toBe('CUSTOM');
      expect(version.intervalDays).toBe(7);
    });

    it('inherits the previous pricing on add-version, re-pointing the base fee', async () => {
      prisma.plan.findUnique.mockResolvedValue({
        id: 'plan-1',
        slug: 'starter',
      });
      prisma.planVersion.findFirst.mockResolvedValue({
        version: 1,
        price: 1000,
        currency: 'BDT',
        interval: 'MONTHLY',
        intervalDays: null,
        trialDays: 14,
        graceDays: 7,
        features: ['admin_products'],
        limits: { products: 100 },
        pricing: METERED_PRICING,
      });
      prisma.planVersion.create.mockResolvedValue({
        id: 'v2',
        version: 2,
        planId: 'plan-1',
      });

      await service.addVersion(
        'plan-1',
        { price: 1500, effectiveFrom: futureMonthBoundary() } as any,
      );

      const data = prisma.planVersion.create.mock.calls[0][0].data;
      expect(Number(data.price)).toBe(1500);
      // Metering + free months carry over; the base fee follows the price.
      expect(data.pricing.metering).toEqual(METERED_PRICING.metering);
      expect(data.pricing.freeMonths).toBe(1);
      expect(data.pricing.baseFee).toEqual({
        amount: 1500,
        currency: 'BDT',
      });
    });

    it('replaces inherited pricing when a new document is supplied', async () => {
      prisma.plan.findUnique.mockResolvedValue({
        id: 'plan-1',
        slug: 'starter',
      });
      prisma.planVersion.findFirst.mockResolvedValue({
        version: 1,
        price: 0,
        currency: 'BDT',
        interval: 'MONTHLY',
        intervalDays: null,
        trialDays: 14,
        graceDays: 7,
        features: [],
        limits: {},
        pricing: METERED_PRICING,
      });
      prisma.planVersion.create.mockResolvedValue({
        id: 'v2',
        version: 2,
        planId: 'plan-1',
      });

      await service.addVersion(
        'plan-1',
        {
          price: 2000,
          effectiveFrom: futureMonthBoundary(),
          pricing: {
            pricingVersion: 1,
            baseFee: { amount: 2000, currency: 'BDT' },
            billingCycle: 'MONTHLY',
          },
        } as any,
      );

      const data = prisma.planVersion.create.mock.calls[0][0].data;
      expect(Number(data.price)).toBe(2000);
      expect(data.pricing.metering).toBeUndefined();
      expect(data.pricing.freeMonths).toBeUndefined();
    });
  });

  describe('E2 rate-change notice + G9 PAYG safe rates', () => {
    const meteredLatest = {
      version: 1,
      price: 1000,
      currency: 'BDT',
      interval: 'MONTHLY',
      intervalDays: null,
      trialDays: 14,
      graceDays: 7,
      features: ['admin_products'],
      limits: {},
      pricing: {
        pricingVersion: 1,
        baseFee: { amount: 1000, currency: 'BDT' },
        billingCycle: 'MONTHLY',
        metering: {
          metric: 'orders_per_month',
          included: 0,
          ratePerUnit: 10,
          minimumMonthly: null,
        },
      },
    };

    function mockLatest(prismaOverrides: Record<string, unknown> = {}) {
      prisma.plan.findUnique.mockResolvedValue({
        id: 'plan-1',
        slug: 'starter',
      });
      prisma.planVersion.findFirst.mockResolvedValue({
        ...meteredLatest,
        ...prismaOverrides,
      });
      prisma.planVersion.create.mockResolvedValue({
        id: 'v2',
        version: 2,
        planId: 'plan-1',
      });
    }

    it('a price change without an effective date is a 400', async () => {
      mockLatest();
      await expect(
        service.addVersion('plan-1', { price: 1500 } as any),
      ).rejects.toThrow('set an effective date at least 30 days out');
    });

    it('an effective date under 30 days out is a 400', async () => {
      mockLatest();
      const soon = new Date(Date.now() + 10 * 86_400_000).toISOString();
      await expect(
        service.addVersion(
          'plan-1',
          { price: 1500, effectiveFrom: soon } as any,
          ),
      ).rejects.toThrow("30 days' notice");
    });

    it('an effective date off the month boundary is a 400', async () => {
      mockLatest();
      // Mid-month (the 15th, 00:00 Dhaka) but always past the 30-day
      // notice window: 14 days after a valid month boundary. Deriving
      // the 15th from now+40d breaks in the second half of a month,
      // when that 15th lands under 30 days out and the notice check
      // fires before the boundary check.
      const midMonthUtc =
        new Date(futureMonthBoundary()).getTime() + 14 * 86_400_000;
      await expect(
        service.addVersion(
          'plan-1',
          {
            price: 1500,
            effectiveFrom: new Date(midMonthUtc).toISOString(),
          } as any,
          ),
      ).rejects.toThrow('month boundary');
    });

    it('a valid notice date stores effectiveFrom on the version', async () => {
      mockLatest();
      await service.addVersion(
        'plan-1',
        { price: 1500, effectiveFrom: futureMonthBoundary() } as any,
      );
      const data = prisma.planVersion.create.mock.calls[0][0].data;
      expect(new Date(data.effectiveFrom).toISOString()).toBe(futureMonthBoundary());
    });

    it('an unchanged rate needs no notice date', async () => {
      mockLatest();
      await service.addVersion('plan-1', { price: 1000 } as any);
      const data = prisma.planVersion.create.mock.calls[0][0].data;
      expect(data.effectiveFrom).toBeDefined();
    });

    it('a PAYG version must price above every other plan', async () => {
      prisma.plan.findUnique.mockImplementation(async ({ where }: any) =>
        where?.id ? { id: 'plan-payg', slug: 'payg' } : null,
      );
      prisma.planVersion.findFirst.mockResolvedValue(null);
      prisma.plan.findMany.mockResolvedValue([
        {
          slug: 'growth', isActive: true,
          latestPricing: {
            metering: {
              metric: 'orders_per_month', included: 0,
              ratePerUnit: 10, minimumMonthly: null,
            },
          },
          versions: [
            {
              pricing: {
                metering: {
                  metric: 'orders_per_month',
                  included: 0,
                  ratePerUnit: 10,
                  minimumMonthly: null,
                },
              },
            },
          ],
        },
      ]);
      prisma.planVersion.create.mockResolvedValue({
        id: 'v1',
        version: 1,
        planId: 'plan-payg',
      });
      // PAYG at ৳10 ties Growth — not higher, so it is refused.
      await expect(
        service.addVersion(
          'plan-payg',
          {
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
          } as any,
          ),
      ).rejects.toThrow('must be higher than every other plan');
      // PAYG at ৳15 passes.
      await service.addVersion(
        'plan-payg',
        {
          price: 0,
          pricing: {
            pricingVersion: 1,
            baseFee: { amount: 0, currency: 'BDT' },
            billingCycle: 'MONTHLY',
            metering: {
              metric: 'orders_per_month',
              included: 0,
              ratePerUnit: 15,
              minimumMonthly: null,
            },
          },
        } as any,
      );
      expect(prisma.planVersion.create).toHaveBeenCalledTimes(1);
    });

    it('a non-PAYG version may not price at or above the PAYG rate', async () => {
      prisma.plan.findUnique.mockImplementation(async ({ where }: any) =>
        where?.id ? { id: 'plan-1', slug: 'growth' } : null,
      );
      prisma.planVersion.findFirst.mockResolvedValue({
        ...meteredLatest,
        price: 1000,
      });
      prisma.plan.findMany.mockResolvedValue([
        {
          slug: 'payg', isActive: true,
          latestPricing: {
            metering: {
              metric: 'orders_per_month', included: 0,
              ratePerUnit: 12, minimumMonthly: null,
            },
          },
          versions: [
            {
              pricing: {
                metering: {
                  metric: 'orders_per_month',
                  included: 0,
                  ratePerUnit: 12,
                  minimumMonthly: null,
                },
              },
            },
          ],
        },
      ]);
      await expect(
        service.addVersion(
          'plan-1',
          {
            price: 1000,
            effectiveFrom: futureMonthBoundary(),
            pricing: {
              pricingVersion: 1,
              baseFee: { amount: 1000, currency: 'BDT' },
              billingCycle: 'MONTHLY',
              metering: {
                metric: 'orders_per_month',
                included: 0,
                ratePerUnit: 12,
                minimumMonthly: null,
              },
            },
          } as any,
          ),
      ).rejects.toThrow('must stay below the PAYG rate');
    });

    it('plan create leaves freeMonths unset unless explicitly given (default OFF)', async () => {
      prisma.plan.findUnique.mockResolvedValue(null);
      prisma.plan.create.mockResolvedValue({
        id: 'plan-1',
        slug: 'starter',
        name: 'Starter',
        versions: [{ id: 'v1', version: 1 }],
      });

      await service.create(basePlanDto as any);

      const data = prisma.planVersion.create.mock.calls[0][0].data;
      expect(data.pricing.freeMonths).toBeUndefined();
    });
  });

  describe('applyVersion', () => {
    const version = {
      id: 'v2',
      version: 2,
      planId: 'plan-1',
      archivedAt: null,
      features: ['admin_products'],
      limits: { products: 500 },
      plan: { id: 'plan-1', name: 'Growth' },
    };
    const affected = [
      {
        id: 'sub-1',
        tenantId: 'tenant-1',
        planVersionId: 'v1',
        status: 'ACTIVE',
        tenant: { id: 'tenant-1', name: 'Acme', slug: 'acme' },
      },
      {
        id: 'sub-2',
        tenantId: 'tenant-2',
        planVersionId: 'v1',
        status: 'TRIAL',
        tenant: { id: 'tenant-2', name: 'Beta', slug: 'beta' },
      },
    ];

    it('dry-run reports the affected tenants without changing anything', async () => {
      prisma.planVersion.findUnique.mockResolvedValue(version);
      prisma.subscription.findMany.mockResolvedValue(affected);

      const result = await service.applyVersion(
        'plan-1',
        'v2',
        { dryRun: true },
      );

      expect(result).toMatchObject({
        dryRun: true,
        affected: 2,
        version: 2,
      });
      expect(result.tenants[0]).toMatchObject({
        tenantSlug: 'acme',
        fromVersionId: 'v1',
        status: 'ACTIVE',
      });
      expect(prisma.subscription.update).not.toHaveBeenCalled();
      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect(refresh.pushRefresh).not.toHaveBeenCalled();
    });

    it('moves every affected subscription and refreshes entitlements', async () => {
      prisma.planVersion.findUnique.mockResolvedValue(version);
      prisma.subscription.findMany.mockResolvedValue(affected);

      const result = await service.applyVersion(
        'plan-1',
        'v2',
        { dryRun: false },
      );

      expect(result.affected).toBe(2);
      expect(prisma.subscription.update).toHaveBeenCalledTimes(2);
      expect(prisma.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'sub-1' },
          data: expect.objectContaining({ planVersionId: 'v2' }),
        }),
      );
      expect(prisma.tenant.update).toHaveBeenCalledTimes(2);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'tenant.plan.version.apply',
          tenantId: 'tenant-1',
        }),
      );
      expect(refresh.pushRefresh).toHaveBeenCalledWith('*');
    });

    it('refuses a version from another plan or an archived version', async () => {
      prisma.planVersion.findUnique.mockResolvedValue({
        ...version,
        planId: 'other-plan',
      });
      await expect(
        service.applyVersion('plan-1', 'v2', { dryRun: true }),
      ).rejects.toThrow('Plan version not found');

      prisma.planVersion.findUnique.mockResolvedValue({
        ...version,
        archivedAt: new Date(),
      });
      await expect(
        service.applyVersion('plan-1', 'v2', { dryRun: true }),
      ).rejects.toThrow('This plan version is archived');
    });
  });

  describe('setDefaultVersion', () => {
    const versionRow = {
      id: 'v2',
      planId: 'plan-1',
      version: 2,
      archivedAt: null,
      plan: { id: 'plan-1', name: 'Starter', isActive: true },
    };

    it('flips the default in one locked transaction and audits the previous default', async () => {
      prisma.planVersion.findUnique.mockResolvedValue(versionRow);
      prisma.planVersion.findFirst.mockImplementation(async ({ where }: any) =>
        where?.id === 'v2' ? versionRow : { id: 'v1', planId: 'plan-1', isDefault: true },
      );

      const result = await service.setDefaultVersion(
        'plan-1',
        'v2',
        'actor-1',
      );

      expect(result).toEqual({
        id: 'v2',
        planId: 'plan-1',
        version: 2,
        isDefault: true,
      });
      // One transaction: advisory lock, clear-all, then set the new default.
      // A single UPDATE flipping every row at once violates the partial
      // unique index (Postgres checks it per row — found live 2026-11-17).
      const sql = prisma.__sqlCalls.map((c: any) => c.sql).join('\n');
      expect(sql).toContain('pg_advisory_xact_lock');
      expect(sql).toContain('SET "isDefault" = false');
      expect(prisma.planVersion.update).toHaveBeenCalledWith({
        where: { id: 'v2' },
        data: { isDefault: true },
      });
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          actorId: SQL_FAKE_ACTOR.id,
          action: 'plan.version.setDefault',
          entity: 'PlanVersion',
          entityId: 'v2',
          before: { previousDefaultId: 'v1' },
          after: { planId: 'plan-1', version: 2, isDefault: true },
        }),
      );
    });

    it('maps a concurrent-flip unique violation to a 409, not a 500', async () => {
      prisma.planVersion.findUnique.mockResolvedValue(versionRow);
      prisma.planVersion.findFirst.mockImplementation(async ({ where }: any) =>
        where?.id === 'v2' ? versionRow : { id: 'v1', planId: 'plan-1', isDefault: true },
      );
      prisma.planVersion.update.mockRejectedValueOnce(
        new Error(
          'duplicate key value violates unique constraint "PlanVersion_single_default_idx"',
        ),
      );
      await expect(
        service.setDefaultVersion('plan-1', 'v2'),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('refuses a missing version, a foreign version, an archived version and an inactive plan', async () => {
      prisma.planVersion.findUnique.mockResolvedValue(null);
      await expect(
        service.setDefaultVersion('plan-1', 'ghost'),
      ).rejects.toBeInstanceOf(NotFoundException);

      prisma.planVersion.findUnique.mockResolvedValue({
        ...versionRow,
        planId: 'other-plan',
      });
      await expect(
        service.setDefaultVersion('plan-1', 'v2'),
      ).rejects.toBeInstanceOf(NotFoundException);

      prisma.planVersion.findUnique.mockResolvedValue({
        ...versionRow,
        archivedAt: new Date(),
      });
      await expect(
        service.setDefaultVersion('plan-1', 'v2'),
      ).rejects.toBeInstanceOf(BadRequestException);

      prisma.planVersion.findUnique.mockResolvedValue({
        ...versionRow,
        plan: { ...versionRow.plan, isActive: false },
      });
      await expect(
        service.setDefaultVersion('plan-1', 'v2'),
      ).rejects.toThrow('inactive');
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });
  });
});

describe('PlansService feature-key validation (gap 11)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.__sqlReset?.();
    audit.record.mockResolvedValue(undefined);
    prisma.plan.findMany.mockResolvedValue([]);
  });

  it('rejects unknown feature keys on plan create', async () => {
    prisma.plan.findUnique.mockResolvedValue(null);

    await expect(
      service.create(
        { ...basePlanDto, features: ['admin_products', 'typo_key'] } as any,
      ),
    ).rejects.toThrow('Unknown feature key(s): typo_key');
    expect(prisma.plan.create).not.toHaveBeenCalled();
  });

  it('rejects unknown feature keys on add-version', async () => {
    prisma.plan.findUnique.mockResolvedValue({ id: 'plan-1', slug: 'starter' });

    await expect(
      service.addVersion(
        'plan-1',
        { price: 1499, features: ['nope'] } as any,
      ),
    ).rejects.toThrow('Unknown feature key(s): nope');
    expect(prisma.planVersion.create).not.toHaveBeenCalled();
  });

  it('allows catalogue keys and the * wildcard', async () => {
    prisma.plan.findUnique.mockResolvedValue(null);
    prisma.plan.create.mockResolvedValue({
      id: 'plan-1',
      slug: 'starter',
      versions: [],
    });

    await service.create(
      { ...basePlanDto, features: ['admin_products', '*'] } as any,
      'u1',
    );

    expect(prisma.plan.create).toHaveBeenCalled();
  });
  it('rejects a plan whose features are not dependency-closed', async () => {
    prisma.plan.findUnique.mockResolvedValue(null);
    await expect(
      service.create(
        { ...basePlanDto, features: ['storefront_reviews'] } as any,
      ),
    ).rejects.toThrow(/missing required feature dependencies: storefront/);
    expect(prisma.plan.create).not.toHaveBeenCalled();
  });

  it('rejects unknown/negative plan limits', async () => {
    prisma.plan.findUnique.mockResolvedValue(null);
    await expect(
      service.create(
        { ...basePlanDto, limits: { inbox_accounts: 5 } } as any,
      ),
    ).rejects.toThrow('Unknown limit key: inbox_accounts');
    await expect(
      service.create(
        { ...basePlanDto, limits: { products: -1 } } as any,
      ),
    ).rejects.toThrow('non-negative');
    expect(prisma.plan.create).not.toHaveBeenCalled();
  });
});
