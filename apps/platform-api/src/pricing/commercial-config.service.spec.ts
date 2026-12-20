import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { attachSqlFake, withActor, SQL_FAKE_ACTOR } from '../__tests__/sql-fake';
import {
  CommercialConfigService,
  NoEffectiveCommercialConfigError,
  firstOfNextMonthDhaka,
} from './commercial-config.service';

const PROPOSER = '11111111-1111-4111-8111-111111111111';
const APPROVER = '22222222-2222-4222-8222-222222222222';

function configRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cfg-2',
    version: 2,
    status: 'DRAFT',
    effectiveFrom: new Date('2027-01-01T00:00:00+06:00'),
    effectiveTo: null,
    changeReason: 'raise margin to 35%',
    immediate: false,
    emergencyReason: null,
    selfApproved: false,
    supersedesVersion: null,
    createdById: PROPOSER,
    approvedById: null,
    minimumMarginPct: 35,
    safetyBufferPct: 10,
    tierMarginPct: 5,
    absoluteMarginFloorPct: 0,
    defaultOverageMode: 'OVERAGE',
    defaultSoftCeilingMultiple: 10,
    defaultHardCeilingMultiple: 50,
    consistencyDivergencePct: 20,
    overrideDefaultExpiryDays: 90,
    paygIdleRatioAssumptionPct: 30,
    paygDormancyDays: 90,
    configChangeGraceDays: 7,
    vatMode: 'EXCLUSIVE',
    vatRatePct: null,
    overheadBudgetBdt: null,
    createdAt: new Date('2026-12-01T00:00:00+06:00'),
    updatedAt: new Date('2026-12-01T00:00:00+06:00'),
    ...overrides,
  };
}

function proposeInput(overrides: Record<string, unknown> = {}) {
  return {
    minimumMarginPct: 35,
    safetyBufferPct: 10,
    tierMarginPct: 5,
    absoluteMarginFloorPct: 0,
    defaultOverageMode: 'OVERAGE' as const,
    defaultSoftCeilingMultiple: 10,
    defaultHardCeilingMultiple: 50,
    consistencyDivergencePct: 20,
    overrideDefaultExpiryDays: 90,
    paygIdleRatioAssumptionPct: 30,
    paygDormancyDays: 90,
    configChangeGraceDays: 7,
    vatMode: 'EXCLUSIVE' as const,
    vatRatePct: null,
    overheadBudgetBdt: null,
    changeReason: 'raise margin to 35%',
    effectiveFrom: '2027-01-01T00:00:00+06:00',
    ...overrides,
  };
}

function makeService() {
  const rateCard = {
    version: 1,
    source: 'ASSUMPTION',
    entries: [
      {
        meterKey: 'orders_per_month',
        unitCost: 0.5,
        mcSat: null,
        bindingPool: null,
        utilisationBand: null,
      },
    ],
  };
  const prisma = {
    commercialConfig: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _max: { version: 1 } }),
      create: jest.fn().mockImplementation(async ({ data }: any) => ({
        ...configRow(),
        ...data,
        id: 'cfg-2',
      })),
      update: jest.fn().mockImplementation(async ({ data }: any) => ({
        ...configRow(),
        ...data,
      })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    platformUser: {
      count: jest.fn().mockResolvedValue(2),
    },
    rateCard: {
      findFirst: jest.fn().mockResolvedValue({ id: 'rc-1', ...rateCard, status: 'ACTIVE' }),
      findMany: jest.fn().mockResolvedValue([{ id: 'rc-1', ...rateCard, status: 'ACTIVE' }]),
    },
    rateCardEntry: {
      findMany: jest.fn().mockResolvedValue(
        rateCard.entries.map((e: any, i: number) => ({ id: `rce-${i}`, rateCardId: 'rc-1', ...e })),
      ),
    },
    planVersion: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    plan: { findMany: jest.fn().mockResolvedValue([]) },
    subscription: {
      groupBy: jest.fn().mockResolvedValue([]),
    },
    tenantPricingOverride: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    commercialConfigCascadeRun: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
    },
    $transaction: jest.fn(async (cb: any) => cb(prisma)),
  } as any;
  const audit = { record: jest.fn().mockResolvedValue(undefined) } as any;
  const service = withActor(new CommercialConfigService(audit as any, attachSqlFake(prisma, audit) as any));
  return { service, prisma, audit };
}

describe('CommercialConfigService', () => {
  describe('getEffectiveConfig (single read path, fail-closed)', () => {
    it('returns the ACTIVE config as numbers, not Decimals', async () => {
      const { service, prisma } = makeService();
      prisma.commercialConfig.findFirst.mockResolvedValue(configRow({ status: 'ACTIVE', effectiveFrom: new Date('2026-11-01T00:00:00+06:00') }));
      const config = await service.getEffectiveConfig(new Date('2026-12-01T00:00:00+06:00'));
      expect(config.version).toBe(2);
      expect(config.minimumMarginPct).toBe(35);
      expect(typeof config.minimumMarginPct).toBe('number');
      const call = prisma.__sqlCalls.find((c: any) => c.sql.includes('CommercialConfig'));
      expect(call.sql).toContain('status = $1');
      expect(call.params[0]).toBe('ACTIVE');
      expect(call.sql).toContain('"effectiveFrom" <=');
      expect(call.sql).toContain('"effectiveTo" IS NULL');
      expect(call.sql).toContain('ORDER BY version DESC');
    });

    it('fails closed when no ACTIVE config exists — never a silent default margin', async () => {
      const { service } = makeService();
      await expect(service.getEffectiveConfig()).rejects.toBeInstanceOf(
        NoEffectiveCommercialConfigError,
      );
    });
  });

  describe('propose', () => {
    it('creates the next version as DRAFT and audits it', async () => {
      const { service, prisma, audit } = makeService();
      const config = await service.propose(proposeInput(), PROPOSER);
      expect(config.version).toBe(2);
      expect(config.status).toBe('DRAFT');
      expect(prisma.commercialConfig.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            version: 2,
            status: 'DRAFT',
            createdById: PROPOSER,
            minimumMarginPct: 35,
          }),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'pricing.commercial_config_created',
          entityId: config.id,
        }),
      );
    });

    it('defaults the effective date to the 1st of next month (Dhaka)', async () => {
      const { service, prisma } = makeService();
      const input = proposeInput();
      delete (input as any).effectiveFrom;
      await service.propose(input, PROPOSER);
      const data = prisma.commercialConfig.create.mock.calls[0][0].data;
      expect(new Date(`${data.effectiveFrom}Z`).getTime()).toBe(
        firstOfNextMonthDhaka(new Date()).getTime(),
      );
    });

    it('rejects backdating', async () => {
      const { service } = makeService();
      await expect(
        service.propose(
          proposeInput({ effectiveFrom: '2020-01-01T00:00:00+06:00' }),
          PROPOSER,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a margin ≥ 90% and a 0% margin without an expiry', async () => {
      const { service } = makeService();
      await expect(
        service.propose(proposeInput({ minimumMarginPct: 90 }), PROPOSER),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        service.propose(proposeInput({ minimumMarginPct: 0 }), PROPOSER),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('blocks immediate changes while only one SUPERADMIN exists', async () => {
      const { service, prisma } = makeService();
      prisma.platformUser.count.mockResolvedValue(1);
      const input = proposeInput({
        immediate: true,
        emergencyReason: 'losing money',
      });
      delete (input as any).effectiveFrom;
      await expect(service.propose(input, PROPOSER)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('requires an emergency reason for an immediate change', async () => {
      const { service } = makeService();
      await expect(
        service.propose(proposeInput({ immediate: true }), PROPOSER),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('approve (two-person rule)', () => {
    it('approves with a different SUPERADMIN and stores the preview', async () => {
      const { service, prisma, audit } = makeService();
      prisma.commercialConfig.findUnique.mockResolvedValue(configRow());
      const { config, report } = await service.approve('cfg-2', APPROVER);
      expect(config.status).toBe('SCHEDULED');
      expect(config.selfApproved).toBe(false);
      expect(report.header.runType).toBe('PREVIEW');
      expect(
        prisma.commercialConfigCascadeRun.create,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ runType: 'PREVIEW' }),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'pricing.commercial_config_approved',
          after: expect.objectContaining({ selfApproved: false }),
        }),
      );
    });

    it('blocks self-approval when a second SUPERADMIN exists', async () => {
      const { service, prisma } = makeService();
      prisma.commercialConfig.findUnique.mockResolvedValue(configRow());
      await expect(service.approve('cfg-2', PROPOSER)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(prisma.commercialConfig.update).not.toHaveBeenCalled();
    });

    it('allows self-approval under the single-admin fallback — scheduled only, with failure-count confirmation', async () => {
      const { service, prisma, audit } = makeService();
      prisma.platformUser.count.mockResolvedValue(1);
      prisma.commercialConfig.findUnique.mockResolvedValue(configRow());
      const { config } = await service.approve('cfg-2', PROPOSER, {
        confirmFailureCount: 0,
      });
      expect(config.selfApproved).toBe(true);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          after: expect.objectContaining({ SELF_APPROVED: true }),
        }),
      );
    });

    it('requires the failure-count confirmation for self-approval', async () => {
      const { service, prisma } = makeService();
      prisma.platformUser.count.mockResolvedValue(1);
      prisma.commercialConfig.findUnique.mockResolvedValue(configRow());
      await expect(service.approve('cfg-2', PROPOSER)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(
        service.approve('cfg-2', PROPOSER, { confirmFailureCount: 3 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('holds approval when the cascade cannot run (no rate card)', async () => {
      const { service, prisma } = makeService();
      prisma.commercialConfig.findUnique.mockResolvedValue(configRow());
      prisma.rateCard.findFirst.mockResolvedValue(null);
      prisma.rateCard.findMany.mockResolvedValue([]);
      await expect(service.approve('cfg-2', APPROVER)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(prisma.commercialConfig.update).not.toHaveBeenCalled();
    });
  });

  describe('activate', () => {
    it('activates atomically with the cascade: old ACTIVE superseded, run stored', async () => {
      const { service, prisma, audit } = makeService();
      const scheduled = configRow({
        status: 'SCHEDULED',
        effectiveFrom: new Date('2026-12-01T00:00:00+06:00'),
      });
      prisma.commercialConfig.findUnique.mockResolvedValue(scheduled);
      prisma.commercialConfig.findMany.mockResolvedValue([
        scheduled,
        configRow({ version: 1, status: 'ACTIVE', id: 'cfg-1' }),
      ]);
      prisma.commercialConfig.findFirst.mockImplementation(async ({ where }: any) =>
        where?.id === 'cfg-2'
          ? scheduled
          : configRow({ version: 1, status: 'ACTIVE', id: 'cfg-1' }),
      );
      const { config, report } = await service.activate('cfg-2', APPROVER);
      expect(config.status).toBe('ACTIVE');
      expect(report.header.runType).toBe('ACTIVATION');
      expect(prisma.commercialConfig.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'SUPERSEDED' }),
        }),
      );
      expect(
        prisma.commercialConfigCascadeRun.create,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ runType: 'ACTIVATION' }),
        }),
      );
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'pricing.commercial_config_activated',
        }),
      );
    });

    it('refuses to activate before the effective date', async () => {
      const { service, prisma } = makeService();
      prisma.commercialConfig.findUnique.mockResolvedValue(
        configRow({
          status: 'SCHEDULED',
          effectiveFrom: new Date('2999-01-01T00:00:00+06:00'),
        }),
      );
      await expect(service.activate('cfg-2', APPROVER)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(prisma.commercialConfig.update).not.toHaveBeenCalled();
    });

    it('refuses to activate a DRAFT', async () => {
      const { service, prisma } = makeService();
      prisma.commercialConfig.findUnique.mockResolvedValue(configRow());
      await expect(service.activate('cfg-2', APPROVER)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });
  });

  describe('cancel / reject', () => {
    it('cancels a SCHEDULED config without a second approval', async () => {
      const { service, prisma, audit } = makeService();
      prisma.commercialConfig.findUnique.mockResolvedValue(
        configRow({ status: 'SCHEDULED' }),
      );
      const config = await service.cancel('cfg-2', PROPOSER, 'no longer needed');
      expect(config.status).toBe('CANCELLED');
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'pricing.commercial_config_cancelled',
        }),
      );
    });

    it('refuses to cancel an ACTIVE config', async () => {
      const { service, prisma } = makeService();
      prisma.commercialConfig.findUnique.mockResolvedValue(
        configRow({ status: 'ACTIVE' }),
      );
      await expect(
        service.cancel('cfg-2', PROPOSER, 'x'),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('rejects a DRAFT', async () => {
      const { service, prisma, audit } = makeService();
      prisma.commercialConfig.findUnique.mockResolvedValue(configRow());
      const config = await service.reject('cfg-2', APPROVER, 'margin too high');
      expect(config.status).toBe('REJECTED');
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'pricing.commercial_config_rejected',
        }),
      );
    });
  });

  describe('getFrozenPlanVersions', () => {
    it('reads the freeze from the latest ACTIVATION run', async () => {
      const { service, prisma } = makeService();
      prisma.commercialConfigCascadeRun.findFirst.mockResolvedValue({
        commercialConfigVersion: 2,
        frozenPlanVersionIds: ['pv-9'],
        createdAt: new Date('2026-12-01T00:00:00+06:00'),
      });
      await expect(service.getFrozenPlanVersions()).resolves.toEqual({
        commercialConfigVersion: 2,
        frozenPlanVersionIds: ['pv-9'],
        runAt: new Date('2026-12-01T00:00:00+06:00').toISOString(),
      });
    });

    it('returns empty when no activation has ever run', async () => {
      const { service } = makeService();
      await expect(service.getFrozenPlanVersions()).resolves.toEqual({
        commercialConfigVersion: null,
        frozenPlanVersionIds: [],
        runAt: null,
      });
    });
  });

  describe('firstOfNextMonthDhaka', () => {
    it('returns the 1st of next month at Dhaka midnight', () => {
      expect(
        firstOfNextMonthDhaka(new Date('2026-12-01T11:32:00+06:00')),
      ).toEqual(new Date('2027-01-01T00:00:00+06:00'));
      expect(
        firstOfNextMonthDhaka(new Date('2026-12-31T23:30:00+06:00')),
      ).toEqual(new Date('2027-01-01T00:00:00+06:00'));
    });
  });
});
