import { BadRequestException } from '@nestjs/common';
import {
  BASKET_REVIEW_STALE_DAYS,
  ProviderBasketService,
  checkDrift,
  findStaleProviders,
  suggestTargetedRate,
} from './provider-basket.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const ACTOR = '11111111-1111-4111-8111-111111111111';

function makeService() {
  const prisma = {
    providerPrice: {
      create: jest.fn().mockImplementation(async ({ data }: any) => ({
        id: 'price-1',
        ...data,
        fetchedAt: new Date('2026-12-01T00:00:00+06:00'),
      })),
      findMany: jest.fn().mockResolvedValue([]),
    },
  } as any;
  const audit = { record: jest.fn().mockResolvedValue(undefined) } as any;
  const service = withActor(new ProviderBasketService(audit as any, undefined as any, attachSqlFake(prisma, audit) as any));
  return { service, prisma, audit };
}

describe('suggestTargetedRate (median — suggest-only)', () => {
  it('returns the median for an odd count', () => {
    expect(
      suggestTargetedRate([
        { amountBdt: 500 },
        { amountBdt: 700 },
        { amountBdt: 600 },
      ]),
    ).toBe(600);
  });

  it('returns the mean of the middle two for an even count', () => {
    expect(
      suggestTargetedRate([
        { amountBdt: 500 },
        { amountBdt: 700 },
        { amountBdt: 600 },
        { amountBdt: 800 },
      ]),
    ).toBe(650);
  });

  it('returns null for an empty basket and ignores non-positive rows', () => {
    expect(suggestTargetedRate([])).toBeNull();
    expect(suggestTargetedRate([{ amountBdt: 0 }, { amountBdt: -5 }])).toBeNull();
    expect(suggestTargetedRate([{ amountBdt: 0 }, { amountBdt: 400 }])).toBe(400);
  });

  it('is pure: suggesting writes nothing and there is no apply path', async () => {
    const { service, prisma } = makeService();
    prisma.providerPrice.findMany.mockResolvedValue([
      {
        provider: 'hetzner',
        specKey: 'vps-2vcpu-4gb',
        amountBdt: 500,
        currency: 'BDT',
        source: 'MANUAL',
        fetchedAt: new Date(),
      },
    ]);
    const suggested = await service.suggestTargetedRateForSpec('vps-2vcpu-4gb');
    expect(suggested).toBe(500);
    expect(prisma.providerPrice.create).not.toHaveBeenCalled();
    // The engine suggests only (A2): no method applies a suggestion.
    expect((service as any).applySuggestion).toBeUndefined();
    expect((service as any).applyTargetedRate).toBeUndefined();
  });
});

describe('checkDrift', () => {
  it('flags erosion when actual exceeds targeted', () => {
    const drift = checkDrift({ targetedBdt: 500, actualBdt: 600 });
    expect(drift.driftPct).toBe(20);
    expect(drift.eroding).toBe(true);
  });

  it('does not flag when actual is at or below targeted', () => {
    expect(checkDrift({ targetedBdt: 500, actualBdt: 450 }).eroding).toBe(false);
    expect(checkDrift({ targetedBdt: 500, actualBdt: 500 }).eroding).toBe(false);
    expect(checkDrift({ targetedBdt: 500, actualBdt: 450 }).driftPct).toBe(-10);
  });

  it('rejects a non-positive targeted rate', () => {
    expect(() => checkDrift({ targetedBdt: 0, actualBdt: 100 })).toThrow(
      BadRequestException,
    );
  });
});

describe('findStaleProviders', () => {
  const now = new Date('2026-12-01T00:00:00+06:00');
  const fresh = new Date('2026-11-25T00:00:00+06:00');
  const stale = new Date('2026-10-01T00:00:00+06:00');

  it('flags manual entries older than the review window', () => {
    const found = findStaleProviders(
      [{ provider: 'contabo', source: 'MANUAL', fetchedAt: stale }],
      ['contabo'],
      now,
      BASKET_REVIEW_STALE_DAYS,
    );
    expect(found).toEqual(['contabo']);
  });

  it('does not flag fresh manual entries or API-fetched rows', () => {
    const found = findStaleProviders(
      [
        { provider: 'contabo', source: 'MANUAL', fetchedAt: fresh },
        { provider: 'hetzner', source: 'API', fetchedAt: stale },
      ],
      ['contabo', 'hetzner'],
      now,
      BASKET_REVIEW_STALE_DAYS,
    );
    expect(found).toEqual([]);
  });

  it('flags listed providers with no price at all', () => {
    const found = findStaleProviders([], ['hetzner', 'ovh'], now);
    expect(found).toEqual(['hetzner', 'ovh']);
  });
});

describe('ProviderBasketService.recordPrice', () => {
  it('stores a renewal price and audits it', async () => {
    const { service, prisma, audit } = makeService();
    const row = await service.recordPrice(
      {
        provider: 'contabo',
        specKey: 'vps-2vcpu-4gb',
        amountBdt: 550,
        source: 'MANUAL',
        notes: 'renewal price from panel',
      },
      ACTOR,
    );
    expect(Number(row.amountBdt)).toBe(550);
    expect(row.isRenewalPrice).toBe(true);
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'pricing.provider_price_recorded' }),
    );
    expect(prisma.providerPrice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ provider: 'contabo', amountBdt: 550 }),
      }),
    );
  });

  it('rejects promo (non-renewal) prices outright', async () => {
    const { service } = makeService();
    await expect(
      service.recordPrice({
        provider: 'hostinger',
        specKey: 'vps-2vcpu-4gb',
        amountBdt: 299,
        source: 'MANUAL',
        isRenewalPrice: false,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects non-positive amounts and unknown sources', async () => {
    const { service } = makeService();
    await expect(
      service.recordPrice({
        provider: 'ovh',
        specKey: 'vps-2vcpu-4gb',
        amountBdt: 0,
        source: 'MANUAL',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.recordPrice({
        provider: 'ovh',
        specKey: 'vps-2vcpu-4gb',
        amountBdt: 100,
        source: 'SCRAPED' as any,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ProviderBasketService.fetchFromApis', () => {
  it('stores a Vultr price from the public API and converts with the FX rate', async () => {
    const { service, prisma } = makeService();
    const fetchFn = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        plans: [{ id: 'vc2-2c-4gb', price_per_month: 20 }],
      }),
    });
    const { results } = await service.fetchFromApis(
      { vultr: { planId: 'vc2-2c-4gb', specKey: 'vps-2vcpu-4gb', fxRateBdtPerUsd: 121 } },
      ACTOR,
      fetchFn as any,
    );
    expect(results).toEqual([{ provider: 'vultr', ok: true, amountBdt: 2420 }]);
    expect(prisma.providerPrice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          provider: 'vultr',
          amountBdt: 2420,
          currency: 'BDT',
          source: 'API',
        }),
      }),
    );
  });

  it('reports a failed provider instead of throwing, and keeps going', async () => {
    const { service, prisma } = makeService();
    const fetchFn = jest.fn().mockImplementation(async (url: string) => {
      if (url.includes('hetzner')) {
        return { ok: false, status: 401, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ plans: [{ id: 'vc2-2c-4gb', price_per_month: 20 }] }),
      };
    });
    const { results } = await service.fetchFromApis(
      {
        hetzner: {
          token: 'bad-token',
          serverType: 'cx22',
          specKey: 'vps-2vcpu-4gb',
          fxRateBdtPerEur: 140,
        },
        vultr: { planId: 'vc2-2c-4gb', specKey: 'vps-2vcpu-4gb', fxRateBdtPerUsd: 121 },
      },
      ACTOR,
      fetchFn as any,
    );
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual(
      expect.objectContaining({ provider: 'hetzner', ok: false }),
    );
    expect(results[0].error).toMatch(/401/);
    expect(results[1]).toEqual(
      expect.objectContaining({ provider: 'vultr', ok: true }),
    );
    expect(prisma.providerPrice.create).toHaveBeenCalledTimes(1);
  });

  it('skips a provider when no FX rate is supplied (fail-closed)', async () => {
    const { service, prisma } = makeService();
    const fetchFn = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ plans: [{ id: 'vc2-2c-4gb', price_per_month: 20 }] }),
    });
    const { results } = await service.fetchFromApis(
      {
        vultr: {
          planId: 'vc2-2c-4gb',
          specKey: 'vps-2vcpu-4gb',
          fxRateBdtPerUsd: 0,
        },
      },
      ACTOR,
      fetchFn as any,
    );
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/no FX rate/);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(prisma.providerPrice.create).not.toHaveBeenCalled();
  });
});

describe('ProviderBasketService.getOverview (2B)', () => {
  it('returns latest prices, per-spec medians and the stale set', async () => {
    const { service, prisma } = makeService();
    prisma.providerPrice.findMany.mockResolvedValue([
      { provider: 'hetzner', specKey: 'vps-2vcpu-4gb', amountBdt: 500, currency: 'BDT', source: 'API', fetchedAt: new Date('2026-12-01T00:00:00Z') },
      { provider: 'digitalocean', specKey: 'vps-2vcpu-4gb', amountBdt: 700, currency: 'BDT', source: 'API', fetchedAt: new Date('2026-12-01T00:00:00Z') },
      { provider: 'vultr', specKey: 'vps-2vcpu-4gb', amountBdt: 600, currency: 'BDT', source: 'API', fetchedAt: new Date('2026-12-01T00:00:00Z') },
    ]);
    const overview = await service.getOverview(new Date('2026-12-01T00:00:00Z'));
    expect(overview.targetedBySpec['vps-2vcpu-4gb']).toBe(600);
    // linode/contabo/ovh/hostinger have no price at all → stale.
    expect(overview.stale).toEqual(expect.arrayContaining(['linode', 'contabo', 'ovh', 'hostinger']));
    expect(overview.stale).not.toContain('hetzner');
  });
});

describe('ProviderBasketService.sendStaleReminders (2B, D2b)', () => {
  function makeReminderService() {
    const prisma = {
      providerPrice: {
        create: jest.fn(),
        findMany: jest.fn().mockResolvedValue([
          { provider: 'linode', specKey: 'vps-2vcpu-4gb', amountBdt: 650, currency: 'BDT', source: 'MANUAL', fetchedAt: new Date('2026-10-01T00:00:00Z') },
        ]),
      },
      platformUser: {
        findMany: jest.fn().mockResolvedValue([
          { email: 'ops@example.com' },
          { email: 'boss@example.com' },
        ]),
      },
    } as any;
    const audit = { record: jest.fn().mockResolvedValue(undefined) } as any;
    const mail = { sendOpsAlert: jest.fn().mockResolvedValue({ delivered: true }) } as any;
    const service = withActor(new ProviderBasketService(audit as any, mail as any, attachSqlFake(prisma, audit) as any));
    return { service, prisma, audit, mail };
  }

  it('emails every ACTIVE superadmin about stale providers and audits it', async () => {
    const { service, mail, audit } = makeReminderService();
    const result = await service.sendStaleReminders(ACTOR);
    expect(result.stale).toContain('linode');
    expect(result.delivered).toBe(true);
    expect(mail.sendOpsAlert).toHaveBeenCalledTimes(2);
    expect(mail.sendOpsAlert).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'ops@example.com' }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'pricing.basket_reminder_sent' }),
    );
  });

  it('reports per-recipient failures instead of throwing', async () => {
    const { service, mail } = makeReminderService();
    mail.sendOpsAlert
      .mockResolvedValueOnce({ delivered: true })
      .mockRejectedValueOnce(new Error('SMTP down'));
    const result = await service.sendStaleReminders(ACTOR);
    expect(result.delivered).toBe(false);
    expect(result.emailedTo).toEqual(['ops@example.com']);
    expect(result.failures).toHaveLength(1);
  });

  it('reports undelivered (never silently dropped) when mail is not configured', async () => {
    const { service } = makeService(); // no mail injected
    const result = await service.sendStaleReminders(ACTOR);
    expect(result.delivered).toBe(false);
    expect(result.failures).toEqual(['email delivery is not configured']);
  });

  it('sends nothing when nothing is stale', async () => {
    const { service, prisma, mail } = makeReminderService();
    prisma.providerPrice.findMany.mockResolvedValue([
      { provider: 'hetzner', specKey: 'vps-2vcpu-4gb', amountBdt: 500, currency: 'BDT', source: 'API', fetchedAt: new Date() },
      { provider: 'digitalocean', specKey: 'vps-2vcpu-4gb', amountBdt: 700, currency: 'BDT', source: 'API', fetchedAt: new Date() },
      { provider: 'vultr', specKey: 'vps-2vcpu-4gb', amountBdt: 600, currency: 'BDT', source: 'API', fetchedAt: new Date() },
      { provider: 'linode', specKey: 'vps-2vcpu-4gb', amountBdt: 650, currency: 'BDT', source: 'API', fetchedAt: new Date() },
      { provider: 'contabo', specKey: 'vps-2vcpu-4gb', amountBdt: 550, currency: 'BDT', source: 'API', fetchedAt: new Date() },
      { provider: 'ovh', specKey: 'vps-2vcpu-4gb', amountBdt: 620, currency: 'BDT', source: 'API', fetchedAt: new Date() },
      { provider: 'hostinger', specKey: 'vps-2vcpu-4gb', amountBdt: 580, currency: 'BDT', source: 'API', fetchedAt: new Date() },
    ]);
    const result = await service.sendStaleReminders(ACTOR);
    expect(result.stale).toEqual([]);
    expect(result.delivered).toBe(true);
    expect(mail.sendOpsAlert).not.toHaveBeenCalled();
  });
});
