import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { RateCardService } from './rate-card.service';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';

const ACTOR = '11111111-1111-4111-8111-111111111111';

function cardRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'card-2',
    version: 2,
    status: 'DRAFT',
    effectiveFrom: new Date('2026-12-01T00:00:00+06:00'),
    effectiveTo: null,
    source: 'ASSUMPTION',
    createdById: ACTOR,
    entries: [
      {
        meterKey: 'orders_per_month',
        unitCost: 0.5,
        mcIdle: null,
        mcSat: null,
        variableSharePct: null,
        bindingPool: null,
        utilisationBand: null,
        stepCostBdt: null,
        stepCapacity: null,
        derivationMethod: 'ASSUMPTION',
        poolRef: null,
        retryFactorApplied: false,
        confidence: 'PROVISIONAL',
        window: null,
        derivedValue: null,
        drift: null,
        phasingSchedule: null,
      },
    ],
    ...overrides,
  };
}

function makeService() {
  const prisma = {
    rateCard: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _max: { version: 1 } }),
      create: jest.fn().mockImplementation(async ({ data }: any) => ({
        ...cardRow(),
        ...data,
        id: 'card-2',
      })),
      update: jest.fn().mockImplementation(async ({ data }: any) => ({
        ...cardRow(),
        ...data,
      })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    rateCardEntry: {
      findMany: jest.fn(async () =>
        cardRow().entries.map((e: any) => ({
          ...e,
          id: 'entry-1',
          rateCardId: 'card-2',
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      ),
      create: jest.fn(async ({ data }: any) => ({ ...data, id: 'entry-1' })),
    },
    $transaction: jest.fn(async (cb: any) => cb(prisma)),
  } as any;
  const audit = { record: jest.fn().mockResolvedValue(undefined) } as any;
  const service = withActor(new RateCardService(audit as any, attachSqlFake(prisma, audit) as any));
  return { service, prisma, audit };
}

const validEntries = [
  { meterKey: 'orders_per_month', unitCost: 0.5 },
  { meterKey: 'swu', unitCost: 0.01, mcSat: 0.02, utilisationBand: 'AMBER' },
];

describe('RateCardService.createVersion', () => {
  it('creates the next version as DRAFT with entries and audits it', async () => {
    const { service, prisma, audit } = makeService();
    const card = await service.createVersion(
      { effectiveFrom: '2026-12-01T00:00:00+06:00', entries: validEntries },
      ACTOR,
    );
    expect(card.version).toBe(2);
    expect(card.status).toBe('DRAFT');
    expect(prisma.rateCard.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          version: 2,
          status: 'DRAFT',
          source: 'ASSUMPTION',
          createdById: ACTOR,
        }),
      }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'pricing.rate_card_created' }),
    );
  });

  it('rejects unknown meters, duplicates and non-positive unit costs', async () => {
    const { service } = makeService();
    await expect(
      service.createVersion(
        { effectiveFrom: '2026-12-01T00:00:00+06:00', entries: [{ meterKey: 'nope', unitCost: 1 }] },
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.createVersion(
        {
          effectiveFrom: '2026-12-01T00:00:00+06:00',
          entries: [
            { meterKey: 'swu', unitCost: 0.01 },
            { meterKey: 'swu', unitCost: 0.02 },
          ],
        },
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.createVersion(
        {
          effectiveFrom: '2026-12-01T00:00:00+06:00',
          entries: [{ meterKey: 'swu', unitCost: 0 }],
        },
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.createVersion({ effectiveFrom: '2026-12-01T00:00:00+06:00', entries: [] }, ACTOR),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects out-of-range variableSharePct', async () => {
    const { service } = makeService();
    await expect(
      service.createVersion(
        {
          effectiveFrom: '2026-12-01T00:00:00+06:00',
          entries: [{ meterKey: 'swu', unitCost: 0.01, variableSharePct: 101 }],
        },
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('RateCardService.getLatest / getEffective', () => {
  it('returns null when no card exists (assumption mode, not a crash)', async () => {
    const { service } = makeService();
    expect(await service.getLatest()).toBeNull();
    expect(await service.getEffective()).toBeNull();
  });

  it('returns entries as plain numbers', async () => {
    const { service, prisma } = makeService();
    prisma.rateCard.findFirst.mockResolvedValue(cardRow({ status: 'ACTIVE' }));
    const card = await service.getEffective();
    expect(card!.entries[0].unitCost).toBe(0.5);
    expect(typeof card!.entries[0].unitCost).toBe('number');
  });
});

describe('RateCardService.publish', () => {
  // Two-person rule (B5): the card's maker is ACTOR, so the publisher
  // must be a different superadmin.
  const APPROVER = '22222222-2222-4222-8222-222222222222';

  it('activates immediately when effectiveFrom is now, superseding the old ACTIVE card', async () => {
    const { service, prisma, audit } = makeService();
    prisma.rateCard.findUnique.mockResolvedValue(
      cardRow({ effectiveFrom: new Date('2026-11-01T00:00:00+06:00') }),
    );
    const card = await service.publish('card-2', APPROVER);
    expect(prisma.rateCard.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: 'ACTIVE' },
        data: { status: 'SUPERSEDED', effectiveTo: expect.any(String) },
      }),
    );
    expect(card.status).toBe('ACTIVE');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'pricing.rate_card_published' }),
    );
  });

  it('schedules (does not activate) when effectiveFrom is in the future', async () => {
    const { service, prisma } = makeService();
    prisma.rateCard.findUnique.mockResolvedValue(
      cardRow({ effectiveFrom: new Date('2099-01-01T00:00:00+06:00') }),
    );
    const card = await service.publish('card-2', APPROVER);
    expect(card.status).toBe('SCHEDULED');
    expect(prisma.rateCard.updateMany).not.toHaveBeenCalled();
  });

  it('throws NotFound for an unknown id and rejects non-DRAFT cards', async () => {
    const { service, prisma } = makeService();
    await expect(service.publish('missing', APPROVER)).rejects.toBeInstanceOf(NotFoundException);
    prisma.rateCard.findUnique.mockResolvedValue(cardRow({ status: 'ACTIVE' }));
    await expect(service.publish('card-2', APPROVER)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses the maker publishing their own card (two-person rule)', async () => {
    const { service, prisma } = makeService();
    prisma.rateCard.findUnique.mockResolvedValue(cardRow());
    await expect(service.publish('card-2', ACTOR)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.rateCard.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a card with no recorded maker (rule cannot be verified)', async () => {
    const { service, prisma } = makeService();
    prisma.rateCard.findUnique.mockResolvedValue(cardRow({ createdById: null }));
    await expect(service.publish('card-2', APPROVER)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});

describe('RateCardService.activateDue', () => {
  it('activates due SCHEDULED cards and reports per-card results', async () => {
    const { service, prisma } = makeService();
    const due = cardRow({
      status: 'SCHEDULED',
      effectiveFrom: new Date('2026-11-15T00:00:00+06:00'),
    });
    prisma.rateCard.findMany.mockResolvedValue([due]);
    const results = await service.activateDue(ACTOR);
    expect(results).toEqual([{ id: 'card-2', version: 2, activated: true }]);
    expect(prisma.rateCard.updateMany).toHaveBeenCalled();
  });

  it('reports a failure instead of throwing when one card fails', async () => {
    const { service, prisma } = makeService();
    prisma.rateCard.findMany.mockResolvedValue([
      cardRow({ id: 'card-bad', status: 'SCHEDULED' }),
    ]);
    prisma.rateCard.findUnique.mockResolvedValue(cardRow({ id: 'card-bad', status: 'SCHEDULED' }));
    prisma.rateCard.updateMany.mockRejectedValueOnce(new Error('db down'));
    const results = await service.activateDue(ACTOR);
    expect(results[0].activated).toBe(false);
    expect(results[0].error).toBe('db down');
  });
});
