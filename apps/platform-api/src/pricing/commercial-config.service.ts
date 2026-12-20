import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
} from '../database';
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  commercialConfigByVersion,
  commercialConfigHistory,
  effectiveCommercialConfig,
  latestActivationRun,
} from './commercial-config.drizzle';
import { PricingReads, type PricingActor } from './pricing-reads';
import {
  PRICING_CONFIG_WRITES_CLOSURE,
  PRICING_CONFIG_WRITE_PURPOSE,
  commercialConfigById,
  insertCommercialConfig,
  pricingWritesEnabled,
  runPricingWrite,
  transitionCommercialConfig,
} from './pricing.writes.drizzle';
import { AuditService } from '../common/audit.service';
import { validateConfigParams } from './floor-engine';
import { parsePricingDocument } from './pricing-document';
import {
  CascadeNoOp,
  activateCommercialConfigSql,
  approveCommercialConfigSql,
  cascadeConfigInputFromRow,
  collectCascadeDataSql,
  commercialConfigByIdForUpdate,
  countActiveSuperadminsSql,
  dueCommercialConfigsSql,
  insertCascadeRunSql,
  latestPreviewReportSql,
  lockCommercialActivation,
  runCascade,
  runPricingConfigMoney,
  type CascadeConfigInput,
  type CascadeReport,
  type PricingConfigMoneyIdentity,
} from './commercial-config.cascade';
import {
  PRICING_CONFIG_MONEY_CLOSURE,
  pricingMoneyEnabled,
} from './pricing.money.drizzle';

/**
 * CommercialConfig service — the SINGLE read path for commercial
 * parameters (add.2 §4.6.1). Pricing code obtains margin, buffer,
 * ceilings and grace periods through `getEffectiveConfig(at)`; nothing
 * reads the config table directly, and nothing holds a cached copy
 * beyond the request that needs it.
 *
 * Fail-closed: when no ACTIVE config covers `at`, the gate refuses —
 * never silently falls back to a default margin. The seed (§4.6.3) is
 * the only bootstrap.
 *
 * Two-person rule (§4.2.2): a SUPERADMIN proposes, a DIFFERENT
 * SUPERADMIN approves. Single-admin fallback (exactly one ACTIVE
 * SUPERADMIN): the sole admin may propose AND self-approve, but only a
 * SCHEDULED change, only with a reason + re-confirmation of the
 * preview's failure count, and the audit entry is marked SELF_APPROVED.
 * Immediate changes are blocked entirely while only one SUPERADMIN
 * exists.
 */
export class NoEffectiveCommercialConfigError extends Error {
  constructor() {
    super(
      'No ACTIVE commercial config — set margin and buffer before pricing',
    );
    this.name = 'NoEffectiveCommercialConfigError';
  }
}

export interface CommercialConfigView {
  id: string;
  version: number;
  status: string;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  changeReason: string | null;
  immediate: boolean;
  emergencyReason: string | null;
  selfApproved: boolean;
  supersedesVersion: number | null;
  createdById: string | null;
  approvedById: string | null;
  minimumMarginPct: number;
  safetyBufferPct: number;
  tierMarginPct: number;
  absoluteMarginFloorPct: number;
  defaultOverageMode: string;
  defaultSoftCeilingMultiple: number;
  defaultHardCeilingMultiple: number;
  consistencyDivergencePct: number;
  overrideDefaultExpiryDays: number;
  paygIdleRatioAssumptionPct: number;
  paygDormancyDays: number;
  configChangeGraceDays: number;
  vatMode: string;
  vatRatePct: number | null;
  overheadBudgetBdt: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ProposeConfigInput {
  minimumMarginPct: number;
  safetyBufferPct: number;
  tierMarginPct: number;
  absoluteMarginFloorPct: number;
  defaultOverageMode: 'OVERAGE' | 'BLOCK';
  defaultSoftCeilingMultiple: number;
  defaultHardCeilingMultiple: number;
  consistencyDivergencePct: number;
  overrideDefaultExpiryDays: number;
  paygIdleRatioAssumptionPct: number;
  paygDormancyDays: number;
  configChangeGraceDays: number;
  vatMode: 'INCLUSIVE' | 'EXCLUSIVE';
  vatRatePct?: number | null;
  overheadBudgetBdt?: number | null;
  changeReason: string;
  /** ISO date. Absent = 1st of next calendar month (Dhaka). */
  effectiveFrom?: string | null;
  /**
   * ISO date. Required when minimumMarginPct is 0 (a 0% margin must be
   * time-boxed, §4.7.1); otherwise the version stays effective until
   * superseded.
   */
  effectiveTo?: string | null;
  immediate?: boolean;
  emergencyReason?: string | null;
}

const LIVE_SUBSCRIPTION_STATUSES = ['TRIAL', 'ACTIVE', 'PAST_DUE'] as const;

@Injectable()
export class CommercialConfigService {
  private readonly logger = new Logger(CommercialConfigService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    // P2-D dual-path (pricing.reads; flag OFF = Prisma
    // byte-identical). Optional for direct-construction specs; Nest
    // injects once the coordinator wires the database/flags modules
    // (leads stance). Cascade/write guard reads stay pinned.
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {
    this.reads = new PricingReads(platformDb, closureFlags);
  }

  private writesEnabled(): boolean {
    return pricingWritesEnabled(
      { platformDb: this.platformDb, closureFlags: this.closureFlags },
      PRICING_CONFIG_WRITES_CLOSURE,
    );
  }

  private writeDeps() {
    return { platformDb: this.platformDb, closureFlags: this.closureFlags };
  }

  private moneyEnabled(): boolean {
    return pricingMoneyEnabled(
      this.writeDeps(),
      PRICING_CONFIG_MONEY_CLOSURE,
    );
  }

  private readonly reads: PricingReads;

  // ── Single read path ──────────────────────────────────────────

  async getEffectiveConfig(
    at?: Date,
    actor?: PricingActor,
  ): Promise<CommercialConfigView> {
    const atDate = at ?? new Date();
    // Mixed caller: margin engine calls with no actor -> Prisma.
    if (this.reads.useSql(actor)) {
      const row = await this.reads.read(actor, (tx) =>
        effectiveCommercialConfig(tx, atDate),
      );
      if (!row) throw new NoEffectiveCommercialConfigError();
      return toView(row);
    }
    const row = await this.prisma.commercialConfig.findFirst({
      where: {
        status: 'ACTIVE',
        effectiveFrom: { lte: atDate },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: atDate } }],
      },
      orderBy: { version: 'desc' },
    });
    if (!row) throw new NoEffectiveCommercialConfigError();
    return toView(row);
  }

  async getConfigByVersion(
    version: number,
    actor?: PricingActor,
  ): Promise<CommercialConfigView> {
    if (this.reads.enabled()) {
      const row = await this.reads.read(actor, (tx) =>
        commercialConfigByVersion(tx, version),
      );
      if (!row) {
        throw new NotFoundException(`Commercial config v${version} not found`);
      }
      return toView(row);
    }
    const row = await this.prisma.commercialConfig.findUnique({
      where: { version },
    });
    if (!row) {
      throw new NotFoundException(`Commercial config v${version} not found`);
    }
    return toView(row);
  }

  async listHistory(actor?: PricingActor): Promise<CommercialConfigView[]> {
    if (this.reads.enabled()) {
      const rows = await this.reads.read(actor, (tx) =>
        commercialConfigHistory(tx),
      );
      return rows.map(toView);
    }
    const rows = await this.prisma.commercialConfig.findMany({
      orderBy: { version: 'desc' },
    });
    return rows.map(toView);
  }

  // ── Propose / approve / activate ──────────────────────────────

  async propose(
    input: ProposeConfigInput,
    proposerId: string,
    actor?: PricingActor,
  ): Promise<CommercialConfigView> {
    const now = new Date();
    const immediate = input.immediate === true;
    const effectiveFrom = immediate
      ? now
      : input.effectiveFrom
        ? new Date(input.effectiveFrom)
        : firstOfNextMonthDhaka(now);

    if (immediate && input.effectiveFrom) {
      throw new BadRequestException(
        'An immediate change takes effect now — do not pass effectiveFrom',
      );
    }
    if (!immediate && effectiveFrom.getTime() <= now.getTime()) {
      throw new BadRequestException(
        'Backdating is never permitted: effectiveFrom must be in the future',
      );
    }
    if (immediate && !input.emergencyReason?.trim()) {
      throw new BadRequestException(
        'An immediate change needs a separate emergency reason',
      );
    }
    const { errors } = validateConfigParams({
      minimumMarginPct: input.minimumMarginPct,
      safetyBufferPct: input.safetyBufferPct,
      absoluteMarginFloorPct: input.absoluteMarginFloorPct,
      effectiveFrom,
      effectiveTo: input.effectiveTo ? new Date(input.effectiveTo) : null,
      overrideDefaultExpiryDays: input.overrideDefaultExpiryDays,
    });
    if (errors.length > 0) {
      throw new BadRequestException(errors.join('; '));
    }
    if (input.effectiveTo && new Date(input.effectiveTo).getTime() <= effectiveFrom.getTime()) {
      throw new BadRequestException('effectiveTo must be after effectiveFrom');
    }
    if (!this.writesEnabled()) {
      const superadmins = await this.countSuperadmins();
      if (immediate && superadmins <= 1) {
        throw new ForbiddenException(
          'Immediate changes are blocked while only one SUPERADMIN exists — schedule the change instead',
        );
      }
    }

    // pricing-config.writes: superadmin guard read + DRAFT insert
    // (version under advisory lock) + audit in one tx (D1).
    if (this.writesEnabled()) {
      const row = await runPricingWrite(
        this.writeDeps(),
        PRICING_CONFIG_WRITE_PURPOSE,
        actor,
        (created) => ({
          action: 'pricing.commercial_config_created',
          entity: 'CommercialConfig',
          entityId: created.id,
          after: {
            version: created.version,
            immediate,
            effectiveFrom: effectiveFrom.toISOString(),
          },
        }),
        async (tx) => {
          if (immediate && (await countActiveSuperadminsSql(tx)) <= 1) {
            throw new ForbiddenException(
              'Immediate changes are blocked while only one SUPERADMIN exists — schedule the change instead',
            );
          }
          return insertCommercialConfig(tx, {
            effectiveFrom,
            effectiveTo: input.effectiveTo
              ? new Date(input.effectiveTo)
              : null,
            changeReason: input.changeReason,
            immediate,
            emergencyReason: immediate ? input.emergencyReason! : null,
            createdById: proposerId,
            minimumMarginPct: input.minimumMarginPct,
            safetyBufferPct: input.safetyBufferPct,
            tierMarginPct: input.tierMarginPct,
            absoluteMarginFloorPct: input.absoluteMarginFloorPct,
            defaultOverageMode: input.defaultOverageMode,
            defaultSoftCeilingMultiple: input.defaultSoftCeilingMultiple,
            defaultHardCeilingMultiple: input.defaultHardCeilingMultiple,
            consistencyDivergencePct: input.consistencyDivergencePct,
            overrideDefaultExpiryDays: input.overrideDefaultExpiryDays,
            paygIdleRatioAssumptionPct: input.paygIdleRatioAssumptionPct,
            paygDormancyDays: input.paygDormancyDays,
            configChangeGraceDays: input.configChangeGraceDays,
            vatMode: input.vatMode,
            vatRatePct: input.vatRatePct ?? null,
            overheadBudgetBdt: input.overheadBudgetBdt ?? null,
          });
        },
      );
      return toView(row);
    }
    const maxVersion = await this.prisma.commercialConfig.aggregate({
      _max: { version: true },
    });
    const version = (maxVersion._max.version ?? 0) + 1;
    const row = await this.prisma.commercialConfig.create({
      data: {
        version,
        status: 'DRAFT',
        effectiveFrom,
        effectiveTo: input.effectiveTo ? new Date(input.effectiveTo) : null,
        changeReason: input.changeReason,
        immediate,
        emergencyReason: immediate ? input.emergencyReason : null,
        createdById: proposerId,
        minimumMarginPct: input.minimumMarginPct,
        safetyBufferPct: input.safetyBufferPct,
        tierMarginPct: input.tierMarginPct,
        absoluteMarginFloorPct: input.absoluteMarginFloorPct,
        defaultOverageMode: input.defaultOverageMode,
        defaultSoftCeilingMultiple: input.defaultSoftCeilingMultiple,
        defaultHardCeilingMultiple: input.defaultHardCeilingMultiple,
        consistencyDivergencePct: input.consistencyDivergencePct,
        overrideDefaultExpiryDays: input.overrideDefaultExpiryDays,
        paygIdleRatioAssumptionPct: input.paygIdleRatioAssumptionPct,
        paygDormancyDays: input.paygDormancyDays,
        configChangeGraceDays: input.configChangeGraceDays,
        vatMode: input.vatMode,
        vatRatePct: input.vatRatePct ?? null,
        overheadBudgetBdt: input.overheadBudgetBdt ?? null,
      },
    });
    await this.audit.record({
      actorId: proposerId,
      action: 'pricing.commercial_config_created',
      entity: 'CommercialConfig',
      entityId: row.id,
      after: { version, immediate, effectiveFrom: effectiveFrom.toISOString() },
    });
    return toView(row);
  }

  /**
   * Approve a DRAFT config (→ SCHEDULED). Runs the preview cascade and
   * stores it — the approver signs the report, not a bare number.
   * Two-person: approver must differ from the proposer, unless the
   * single-admin fallback applies (exactly one SUPERADMIN, scheduled
   * change, reason + failure-count re-confirmation).
   */
  async approve(
    id: string,
    approverId: string,
    opts: { confirmFailureCount?: number } = {},
    actor?: PricingActor,
  ): Promise<{ config: CommercialConfigView; report: CascadeReport }> {
    // pricing-config.money: whole op in one tx (guard reads +
    // preview cascade + run row + conditional flip + D1 audit).
    // No actor threaded = Prisma (mixed-caller stance; the
    // controller must pass the guard user before flag ON).
    if (this.moneyEnabled() && actor?.id && actor?.role) {
      return this.approveSql(id, approverId, opts, { actor });
    }
    const row = await this.findOrThrow(id);
    if (row.status !== 'DRAFT') {
      throw new ConflictException(
        `Only a DRAFT config can be approved (current: ${row.status})`,
      );
    }
    const superadmins = await this.countSuperadmins();
    const selfApproval = row.createdById === approverId;
    if (selfApproval) {
      if (superadmins > 1) {
        throw new ForbiddenException(
          'A config cannot be approved by its own author — a different SUPERADMIN must approve',
        );
      }
      if (row.immediate) {
        throw new ForbiddenException(
          'Immediate changes are blocked while only one SUPERADMIN exists',
        );
      }
      if (!row.changeReason?.trim()) {
        throw new BadRequestException(
          'Self-approval requires a change reason',
        );
      }
      if (opts.confirmFailureCount === undefined) {
        throw new BadRequestException(
          'Self-approval requires re-confirming the preview failure count',
        );
      }
    }

    const report = await this.runPreviewCascade(row, approverId);
    if (
      opts.confirmFailureCount !== undefined &&
      opts.confirmFailureCount !== report.header.failed
    ) {
      throw new BadRequestException(
        `Failure count mismatch: preview reports ${report.header.failed} failing item(s), confirmation said ${opts.confirmFailureCount}`,
      );
    }

    const updated = await this.prisma.commercialConfig.update({
      where: { id },
      data: {
        status: 'SCHEDULED',
        approvedById: approverId,
        selfApproved: selfApproval,
      },
    });
    await this.audit.record({
      actorId: approverId,
      action: 'pricing.commercial_config_approved',
      entity: 'CommercialConfig',
      entityId: id,
      after: {
        version: row.version,
        selfApproved: selfApproval,
        ...(selfApproval ? { SELF_APPROVED: true } : {}),
        previewFailed: report.header.failed,
        previewItems: report.header.itemsChecked,
      },
    });
    return { config: toView(updated), report };
  }

  /**
   * Activate a SCHEDULED config (→ ACTIVE). Re-runs the cascade as an
   * ACTIVATION run and flips the configs in ONE transaction with the
   * run record — a cascade failure holds the activation (nothing is
   * written). The previously ACTIVE config is SUPERSEDED, effective to
   * this config's effectiveFrom.
   */
  async activate(
    id: string,
    actorId: string,
    actor?: PricingActor,
  ): Promise<{ config: CommercialConfigView; report: CascadeReport }> {
    if (this.moneyEnabled() && actor?.id && actor?.role) {
      return this.activateSql(id, actorId, { actor });
    }
    const row = await this.findOrThrow(id);
    if (row.status !== 'SCHEDULED') {
      throw new ConflictException(
        `Only a SCHEDULED config can be activated (current: ${row.status})`,
      );
    }
    if (row.effectiveFrom.getTime() > Date.now()) {
      throw new BadRequestException(
        `Config v${row.version} is not yet effective (effective ${row.effectiveFrom.toISOString()})`,
      );
    }
    // The activation re-run is compared against the approved preview.
    const previousPreview = await this.prisma.commercialConfigCascadeRun.findFirst({
      where: { commercialConfigId: id, runType: 'PREVIEW' },
      orderBy: { createdAt: 'desc' },
    });
    const previousReport = previousPreview
      ? (previousPreview.report as unknown as CascadeReport)
      : null;
    // A cascade failure throws here — before the transaction — so the
    // activation is held and nothing changes.
    const report = await this.runActivationCascade(row, previousReport);

    const updated = await this.prisma.$transaction(async (tx) => {
      const oldActive = await tx.commercialConfig.findFirst({
        where: { status: 'ACTIVE', id: { not: id } },
        orderBy: { version: 'desc' },
      });
      await tx.commercialConfig.updateMany({
        where: { status: 'ACTIVE', id: { not: id } },
        data: { status: 'SUPERSEDED', effectiveTo: row.effectiveFrom },
      });
      const activated = await tx.commercialConfig.update({
        where: { id },
        data: {
          status: 'ACTIVE',
          supersedesVersion: oldActive?.version ?? null,
        },
      });
      await tx.commercialConfigCascadeRun.create({
        data: {
          commercialConfigId: id,
          commercialConfigVersion: row.version,
          runType: 'ACTIVATION',
          status: 'COMPLETED',
          report: report as unknown as object,
          frozenPlanVersionIds: report.header.frozenPlanVersionIds,
          triggeredById: actorId,
        },
      });
      return activated;
    });
    await this.audit.record({
      actorId: actorId,
      action: 'pricing.commercial_config_activated',
      entity: 'CommercialConfig',
      entityId: id,
      after: {
        version: row.version,
        frozenPlanVersionIds: report.header.frozenPlanVersionIds,
        failed: report.header.failed,
      },
    });
    return { config: toView(updated), report };
  }

  /** Activate every SCHEDULED config whose effective date has arrived (for the future scheduler). */
  async activateDue(
    actorId?: string,
    actor?: PricingActor,
  ): Promise<Array<{ id: string; version: number; activated: boolean; error?: string }>> {
    if (this.moneyEnabled()) {
      // Due list is a guard read on a sentinel money tx (no
      // audit for a pure read); each config then activates in
      // its own tx, re-validated inside. System identity when
      // no operator actor is threaded (scheduler path).
      const identity: PricingConfigMoneyIdentity =
        actor?.id && actor?.role
          ? { actor }
          : { systemJob: 'commercial-config-activate-due' };
      const due = await runPricingConfigMoney(
        this.writeDeps(),
        identity,
        {
          action: 'pricing.commercial_config_activate_due_scan',
          entity: 'CommercialConfig',
          entityId: null,
        },
        async (tx): Promise<Array<{ id: string; version: number }>> => {
          throw new CascadeNoOp(
            await dueCommercialConfigsSql(tx, new Date()),
          );
        },
      );
      const results: Array<{
        id: string;
        version: number;
        activated: boolean;
        error?: string;
      }> = [];
      for (const row of due) {
        try {
          await this.activateSql(row.id, actorId ?? 'system', identity);
          results.push({ id: row.id, version: row.version, activated: true });
        } catch (err) {
          this.logger.warn(
            `Activation held for config v${row.version}: ${(err as Error).message}`,
          );
          results.push({
            id: row.id,
            version: row.version,
            activated: false,
            error: (err as Error).message,
          });
        }
      }
      return results;
    }
    const due = await this.prisma.commercialConfig.findMany({
      where: { status: 'SCHEDULED', effectiveFrom: { lte: new Date() } },
      orderBy: { effectiveFrom: 'asc' },
    });
    const results: Array<{
      id: string;
      version: number;
      activated: boolean;
      error?: string;
    }> = [];
    for (const row of due) {
      try {
        await this.activate(row.id, actorId ?? 'system');
        results.push({ id: row.id, version: row.version, activated: true });
      } catch (err) {
        this.logger.warn(
          `Activation held for config v${row.version}: ${(err as Error).message}`,
        );
        results.push({
          id: row.id,
          version: row.version,
          activated: false,
          error: (err as Error).message,
        });
      }
    }
    return results;
  }

  /** Dry-run preview: any SUPERADMIN, no approval — a preview changes nothing (except storing its report). */
  async previewCascade(
    id: string,
    actorId: string,
    actor?: PricingActor,
  ): Promise<CascadeReport> {
    if (this.moneyEnabled() && actor?.id && actor?.role) {
      return this.previewSql(id, actorId, { actor });
    }
    const row = await this.findOrThrow(id);
    if (row.status !== 'DRAFT' && row.status !== 'SCHEDULED') {
      throw new ConflictException(
        `Only a DRAFT or SCHEDULED config can be previewed (current: ${row.status})`,
      );
    }
    const report = await this.runPreviewCascade(row, actorId);
    return report;
  }

  /** Cancelling a SCHEDULED (not yet effective) change needs no second approval (§4.2.3) — it restores the status quo. */
  async cancel(
    id: string,
    actorId: string,
    reason: string,
    actor?: PricingActor,
  ): Promise<CommercialConfigView> {
    if (this.writesEnabled()) {
      const updated = await runPricingWrite(
        this.writeDeps(),
        PRICING_CONFIG_WRITE_PURPOSE,
        actor,
        ({ row }) => ({
          action: 'pricing.commercial_config_cancelled',
          entity: 'CommercialConfig',
          entityId: id,
          after: { version: row.version, reason },
        }),
        async (tx) => {
          const row = await commercialConfigById(tx, id);
          if (!row) {
            throw new NotFoundException(`Commercial config ${id} not found`);
          }
          if (row.status !== 'DRAFT' && row.status !== 'SCHEDULED') {
            throw new ConflictException(
              `Only a DRAFT or SCHEDULED config can be cancelled (current: ${row.status})`,
            );
          }
          const updated = await transitionCommercialConfig(
            tx,
            id,
            ['DRAFT', 'SCHEDULED'],
            'CANCELLED',
          );
          if (!updated) {
            throw new ConflictException(
              `Only a DRAFT or SCHEDULED config can be cancelled (current: ${row.status})`,
            );
          }
          return { row, updated };
        },
      ).then(({ updated }) => updated);
      return toView(updated);
    }
    const row = await this.findOrThrow(id);
    if (row.status !== 'DRAFT' && row.status !== 'SCHEDULED') {
      throw new ConflictException(
        `Only a DRAFT or SCHEDULED config can be cancelled (current: ${row.status})`,
      );
    }
    const updated = await this.prisma.commercialConfig.update({
      where: { id },
      data: { status: 'CANCELLED' },
    });
    await this.audit.record({
      actorId: actorId,
      action: 'pricing.commercial_config_cancelled',
      entity: 'CommercialConfig',
      entityId: id,
      after: { version: row.version, reason },
    });
    return toView(updated);
  }

  async reject(
    id: string,
    actorId: string,
    reason: string,
    actor?: PricingActor,
  ): Promise<CommercialConfigView> {
    if (this.writesEnabled()) {
      const updated = await runPricingWrite(
        this.writeDeps(),
        PRICING_CONFIG_WRITE_PURPOSE,
        actor,
        ({ row }) => ({
          action: 'pricing.commercial_config_rejected',
          entity: 'CommercialConfig',
          entityId: id,
          after: { version: row.version, reason },
        }),
        async (tx) => {
          const row = await commercialConfigById(tx, id);
          if (!row) {
            throw new NotFoundException(`Commercial config ${id} not found`);
          }
          if (row.status !== 'DRAFT') {
            throw new ConflictException(
              `Only a DRAFT config can be rejected (current: ${row.status})`,
            );
          }
          const updated = await transitionCommercialConfig(
            tx,
            id,
            ['DRAFT'],
            'REJECTED',
          );
          if (!updated) {
            throw new ConflictException(
              `Only a DRAFT config can be rejected (current: ${row.status})`,
            );
          }
          return { row, updated };
        },
      ).then(({ updated }) => updated);
      return toView(updated);
    }
    const row = await this.findOrThrow(id);
    if (row.status !== 'DRAFT') {
      throw new ConflictException(
        `Only a DRAFT config can be rejected (current: ${row.status})`,
      );
    }
    const updated = await this.prisma.commercialConfig.update({
      where: { id },
      data: { status: 'REJECTED' },
    });
    await this.audit.record({
      actorId: actorId,
      action: 'pricing.commercial_config_rejected',
      entity: 'CommercialConfig',
      entityId: id,
      after: { version: row.version, reason },
    });
    return toView(updated);
  }

  /**
   * Plan versions frozen for new sales by the latest ACTIVATION run.
   * Detection lives here; actual sales blocking is 2C enforcement.
   */
  async getFrozenPlanVersions(actor?: PricingActor): Promise<{
    commercialConfigVersion: number | null;
    frozenPlanVersionIds: string[];
    runAt: string | null;
  }> {
    if (this.reads.enabled()) {
      const run = await this.reads.read(actor, (tx) =>
        latestActivationRun(tx),
      );
      if (!run) {
        return {
          commercialConfigVersion: null,
          frozenPlanVersionIds: [],
          runAt: null,
        };
      }
      return {
        commercialConfigVersion: run.commercialConfigVersion,
        frozenPlanVersionIds: run.frozenPlanVersionIds,
        runAt: run.createdAt.toISOString(),
      };
    }
    const run = await this.prisma.commercialConfigCascadeRun.findFirst({
      where: { runType: 'ACTIVATION' },
      orderBy: { createdAt: 'desc' },
    });
    if (!run) {
      return { commercialConfigVersion: null, frozenPlanVersionIds: [], runAt: null };
    }
    return {
      commercialConfigVersion: run.commercialConfigVersion,
      frozenPlanVersionIds: run.frozenPlanVersionIds,
      runAt: run.createdAt.toISOString(),
    };
  }


  // ── pricing-config.money SQL legs (P8-B) ─────────────────────
  // One tx per logical operation; validations/messages mirror
  // the Prisma path. Divergences: preview run row + flip +
  // audit are atomic (a failure-count mismatch stores no run
  // row); preview gains a D1 audit row (money txs require one);
  // collect reads share the flip's snapshot; triggeredById is
  // null for non-UUID system ids (Prisma bound 'system' into an
  // FK column). No external effects on this surface.

  private async approveSql(
    id: string,
    approverId: string,
    opts: { confirmFailureCount?: number },
    identity: PricingConfigMoneyIdentity,
  ): Promise<{ config: CommercialConfigView; report: CascadeReport }> {
    const result = await runPricingConfigMoney(
      this.writeDeps(),
      identity,
      ({ row, report, selfApproval }) => ({
        action: 'pricing.commercial_config_approved',
        entity: 'CommercialConfig',
        entityId: id,
        after: {
          version: row.version,
          selfApproved: selfApproval,
          ...(selfApproval ? { SELF_APPROVED: true } : {}),
          previewFailed: report.header.failed,
          previewItems: report.header.itemsChecked,
        },
      }),
      async (tx) => {
        const row = await commercialConfigByIdForUpdate(tx, id);
        if (!row) {
          throw new NotFoundException(`Commercial config ${id} not found`);
        }
        if (row.status !== 'DRAFT') {
          throw new ConflictException(
            `Only a DRAFT config can be approved (current: ${row.status})`,
          );
        }
        const superadmins = await countActiveSuperadminsSql(tx);
        const selfApproval = row.createdById === approverId;
        if (selfApproval) {
          if (superadmins > 1) {
            throw new ForbiddenException(
              'A config cannot be approved by its own author — a different SUPERADMIN must approve',
            );
          }
          if (row.immediate) {
            throw new ForbiddenException(
              'Immediate changes are blocked while only one SUPERADMIN exists',
            );
          }
          if (!row.changeReason?.trim()) {
            throw new BadRequestException(
              'Self-approval requires a change reason',
            );
          }
          if (opts.confirmFailureCount === undefined) {
            throw new BadRequestException(
              'Self-approval requires re-confirming the preview failure count',
            );
          }
        }
        const data = await collectCascadeDataSql(
          tx,
          cascadeConfigInputFromRow(row),
        );
        const report = runCascade({
          oldConfig: data.oldConfig,
          newConfig: data.newConfig,
          rateCard: data.rateCard,
          planVersions: data.planVersions,
          overrides: data.overrides,
          runType: 'PREVIEW',
          generatedById: approverId,
          effectiveFrom: row.effectiveFrom,
          immediate: row.immediate,
        });
        if (
          opts.confirmFailureCount !== undefined &&
          opts.confirmFailureCount !== report.header.failed
        ) {
          throw new BadRequestException(
            `Failure count mismatch: preview reports ${report.header.failed} failing item(s), confirmation said ${opts.confirmFailureCount}`,
          );
        }
        await insertCascadeRunSql(tx, {
          commercialConfigId: row.id,
          commercialConfigVersion: row.version,
          runType: 'PREVIEW',
          report,
          triggeredById: uuidOrNull(approverId),
        });
        const updated = await approveCommercialConfigSql(
          tx,
          id,
          approverId,
          selfApproval,
          new Date(),
        );
        if (!updated) {
          throw new ConflictException(
            `Only a DRAFT config can be approved (current: ${row.status})`,
          );
        }
        return { row, updated, report, selfApproval };
      },
    );
    return { config: toView(result.updated), report: result.report };
  }

  private async activateSql(
    id: string,
    actorId: string,
    identity: PricingConfigMoneyIdentity,
  ): Promise<{ config: CommercialConfigView; report: CascadeReport }> {
    const result = await runPricingConfigMoney(
      this.writeDeps(),
      identity,
      ({ row, report }) => ({
        action: 'pricing.commercial_config_activated',
        entity: 'CommercialConfig',
        entityId: id,
        after: {
          version: row.version,
          frozenPlanVersionIds: report.header.frozenPlanVersionIds,
          failed: report.header.failed,
        },
      }),
      async (tx) => {
        await lockCommercialActivation(tx);
        const row = await commercialConfigByIdForUpdate(tx, id);
        if (!row) {
          throw new NotFoundException(`Commercial config ${id} not found`);
        }
        if (row.status !== 'SCHEDULED') {
          throw new ConflictException(
            `Only a SCHEDULED config can be activated (current: ${row.status})`,
          );
        }
        if (row.effectiveFrom.getTime() > Date.now()) {
          throw new BadRequestException(
            `Config v${row.version} is not yet effective (effective ${row.effectiveFrom.toISOString()})`,
          );
        }
        const previousReport = await latestPreviewReportSql(tx, id);
        const data = await collectCascadeDataSql(
          tx,
          cascadeConfigInputFromRow(row),
        );
        // A cascade failure throws inside the tx — activation
        // held, nothing written (same outcome as Prisma).
        const report = runCascade({
          oldConfig: data.oldConfig,
          newConfig: data.newConfig,
          rateCard: data.rateCard,
          planVersions: data.planVersions,
          overrides: data.overrides,
          runType: 'ACTIVATION',
          effectiveFrom: row.effectiveFrom,
          immediate: row.immediate,
          previousReport,
        });
        const updated = await activateCommercialConfigSql(
          tx,
          id,
          row.effectiveFrom,
          new Date(),
        );
        if (!updated) {
          throw new ConflictException(
            `Only a SCHEDULED config can be activated (current: ${row.status})`,
          );
        }
        await insertCascadeRunSql(tx, {
          commercialConfigId: id,
          commercialConfigVersion: row.version,
          runType: 'ACTIVATION',
          report,
          triggeredById: uuidOrNull(actorId),
        });
        return { row, updated, report };
      },
    );
    return { config: toView(result.updated), report: result.report };
  }

  private async previewSql(
    id: string,
    actorId: string,
    identity: PricingConfigMoneyIdentity,
  ): Promise<CascadeReport> {
    const result = await runPricingConfigMoney(
      this.writeDeps(),
      identity,
      ({ row, report }) => ({
        action: 'pricing.commercial_config_previewed',
        entity: 'CommercialConfig',
        entityId: id,
        after: {
          version: row.version,
          previewFailed: report.header.failed,
          previewItems: report.header.itemsChecked,
        },
      }),
      async (tx) => {
        const row = await commercialConfigByIdForUpdate(tx, id);
        if (!row) {
          throw new NotFoundException(`Commercial config ${id} not found`);
        }
        if (row.status !== 'DRAFT' && row.status !== 'SCHEDULED') {
          throw new ConflictException(
            `Only a DRAFT or SCHEDULED config can be previewed (current: ${row.status})`,
          );
        }
        const data = await collectCascadeDataSql(
          tx,
          cascadeConfigInputFromRow(row),
        );
        const report = runCascade({
          oldConfig: data.oldConfig,
          newConfig: data.newConfig,
          rateCard: data.rateCard,
          planVersions: data.planVersions,
          overrides: data.overrides,
          runType: 'PREVIEW',
          generatedById: actorId,
          effectiveFrom: row.effectiveFrom,
          immediate: row.immediate,
        });
        await insertCascadeRunSql(tx, {
          commercialConfigId: row.id,
          commercialConfigVersion: row.version,
          runType: 'PREVIEW',
          report,
          triggeredById: uuidOrNull(actorId),
        });
        return { row, report };
      },
    );
    return result.report;
  }

  // ── Internals ─────────────────────────────────────────────────

  private async countSuperadmins(): Promise<number> {
    return this.prisma.platformUser.count({
      where: { role: 'SUPERADMIN', status: 'ACTIVE' },
    });
  }

  private async findOrThrow(id: string) {
    const row = await this.prisma.commercialConfig.findUnique({
      where: { id },
    });
    if (!row) {
      throw new NotFoundException(`Commercial config ${id} not found`);
    }
    return row;
  }

  /** The latest rate card (ACTIVE or SCHEDULED — §4.5.1) with entries, else fail-closed. */
  private async getLatestRateCard() {
    const card = await this.prisma.rateCard.findFirst({
      where: { status: { in: ['ACTIVE', 'SCHEDULED'] } },
      orderBy: { effectiveFrom: 'desc' },
      include: { entries: true },
    });
    if (!card) {
      throw new BadRequestException(
        'No ACTIVE or SCHEDULED rate card exists — create a rate card before previewing or activating a config',
      );
    }
    return card;
  }

  private async collectCascadeData(config: {
    version: number;
    minimumMarginPct: unknown;
    safetyBufferPct: unknown;
    vatMode: unknown;
    vatRatePct: unknown;
    configChangeGraceDays: number;
    effectiveFrom: Date;
    immediate: boolean;
  }): Promise<{
    oldConfig: CascadeConfigInput | null;
    newConfig: CascadeConfigInput;
    rateCard: {
      version: number;
      source: string;
      entries: Array<{
        meterKey: string;
        unitCostBdt: number;
        mcSatBdt: number | null;
        bindingPool: string | null;
        utilisationBand: string | null;
        utilisationPct: number | null;
      }>;
    };
    planVersions: Array<{
      id: string;
      planSlug: string;
      version: number;
      priceBdt: number;
      pricing: unknown;
      subscriberCount: number;
    }>;
    overrides: Array<{
      id: string;
      tenantId: string;
      key: 'per_order_rate';
      valueBdt: number;
      note: string | null;
      meterKey: string;
      planVersionId: string;
      planSlug: string;
    }>;
  }> {
    const [card, planVersions, subscriberCounts, overrideRows, activeConfig] =
      await Promise.all([
        this.getLatestRateCard(),
        this.prisma.planVersion.findMany({
          where: { archivedAt: null },
          include: { plan: { select: { slug: true } } },
          orderBy: [{ planId: 'asc' }, { version: 'asc' }],
        }),
        this.prisma.subscription.groupBy({
          by: ['planVersionId'],
          where: { status: { in: [...LIVE_SUBSCRIPTION_STATUSES] } },
          _count: { _all: true },
        }),
        this.prisma.tenantPricingOverride.findMany({
          where: { key: 'per_order_rate' },
          include: {
            tenant: {
              select: {
                subscription: {
                  select: {
                    planVersion: {
                      select: { id: true, pricing: true, plan: { select: { slug: true } } },
                    },
                  },
                },
              },
            },
          },
        }),
        this.prisma.commercialConfig.findFirst({
          where: { status: 'ACTIVE' },
          orderBy: { version: 'desc' },
        }),
      ]);

    const counts = new Map(
      subscriberCounts.map((r) => [r.planVersionId, r._count._all]),
    );
    const overrides: Array<{
      id: string;
      tenantId: string;
      key: 'per_order_rate';
      valueBdt: number;
      note: string | null;
      meterKey: string;
      planVersionId: string;
      planSlug: string;
    }> = [];
    for (const row of overrideRows) {
      const planVersion = row.tenant.subscription?.planVersion;
      if (!planVersion) continue;
      let meterKey: string | null = null;
      try {
        meterKey = parsePricingDocument(planVersion.pricing).metering?.metric ?? null;
      } catch {
        meterKey = null;
      }
      if (!meterKey) continue;
      overrides.push({
        id: row.id,
        tenantId: row.tenantId,
        key: 'per_order_rate' as const,
        valueBdt: Number(row.value),
        note: row.note,
        meterKey,
        planVersionId: planVersion.id,
        planSlug: planVersion.plan.slug,
      });
    }

    return {
      oldConfig: activeConfig
        ? {
            version: activeConfig.version,
            minimumMarginPct: Number(activeConfig.minimumMarginPct),
            safetyBufferPct: Number(activeConfig.safetyBufferPct),
            vatMode: activeConfig.vatMode as 'INCLUSIVE' | 'EXCLUSIVE',
            vatRatePct:
              activeConfig.vatRatePct === null
                ? null
                : Number(activeConfig.vatRatePct),
            configChangeGraceDays: activeConfig.configChangeGraceDays,
          }
        : null,
      newConfig: {
        version: config.version,
        minimumMarginPct: Number(config.minimumMarginPct),
        safetyBufferPct: Number(config.safetyBufferPct),
        vatMode: config.vatMode as 'INCLUSIVE' | 'EXCLUSIVE',
        vatRatePct:
          config.vatRatePct === null || config.vatRatePct === undefined
            ? null
            : Number(config.vatRatePct),
        configChangeGraceDays: config.configChangeGraceDays,
      },
      rateCard: {
        version: card.version,
        source: card.source,
        entries: card.entries.map((e) => ({
          meterKey: e.meterKey,
          unitCostBdt: Number(e.unitCost),
          mcSatBdt: e.mcSat === null ? null : Number(e.mcSat),
          bindingPool: e.bindingPool,
          utilisationBand: e.utilisationBand,
          utilisationPct: null,
        })),
      },
      planVersions: planVersions.map((pv) => ({
        id: pv.id,
        planSlug: pv.plan.slug,
        version: pv.version,
        priceBdt: Number(pv.price),
        pricing: pv.pricing,
        subscriberCount: counts.get(pv.id) ?? 0,
      })),
      overrides,
    };
  }

  private async runPreviewCascade(
    row: Awaited<ReturnType<CommercialConfigService['findOrThrow']>>,
    actorId?: string,
  ): Promise<CascadeReport> {
    const data = await this.collectCascadeData(row);
    const report = runCascade({
      oldConfig: data.oldConfig,
      newConfig: data.newConfig,
      rateCard: data.rateCard,
      planVersions: data.planVersions,
      overrides: data.overrides,
      runType: 'PREVIEW',
      generatedById: actorId,
      effectiveFrom: row.effectiveFrom,
      immediate: row.immediate,
    });
    await this.prisma.commercialConfigCascadeRun.create({
      data: {
        commercialConfigId: row.id,
        commercialConfigVersion: row.version,
        runType: 'PREVIEW',
        status: 'COMPLETED',
        report: report as unknown as object,
        frozenPlanVersionIds: report.header.frozenPlanVersionIds,
        triggeredById: actorId ?? null,
      },
    });
    return report;
  }

  private async runActivationCascade(
    row: Awaited<ReturnType<CommercialConfigService['findOrThrow']>>,
    previousReport: CascadeReport | null,
  ): Promise<CascadeReport> {
    const data = await this.collectCascadeData(row);
    return runCascade({
      oldConfig: data.oldConfig,
      newConfig: data.newConfig,
      rateCard: data.rateCard,
      planVersions: data.planVersions,
      overrides: data.overrides,
      runType: 'ACTIVATION',
      effectiveFrom: row.effectiveFrom,
      immediate: row.immediate,
      previousReport,
    });
  }
}

/** 1st of next calendar month, Asia/Dhaka (§4.4.1 default). */
export function firstOfNextMonthDhaka(now: Date = new Date()): Date {
  const dhaka = new Date(now.getTime() + 6 * 60 * 60 * 1000);
  const year = dhaka.getUTCFullYear();
  const month = dhaka.getUTCMonth();
  const next = month === 11 ? { y: year + 1, m: 0 } : { y: year, m: month + 1 };
  return new Date(Date.UTC(next.y, next.m, 1) - 6 * 60 * 60 * 1000);
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** FK-safe triggeredById: system labels bind null, never 'system'. */
function uuidOrNull(value: string | null | undefined): string | null {
  return value && UUID_RE.test(value) ? value : null;
}

function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return Number(value as { toString(): string });
}

function toView(row: {
  id: string;
  version: number;
  status: string;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  changeReason: string | null;
  immediate: boolean;
  emergencyReason: string | null;
  selfApproved: boolean;
  supersedesVersion: number | null;
  createdById: string | null;
  approvedById: string | null;
  minimumMarginPct: unknown;
  safetyBufferPct: unknown;
  tierMarginPct: unknown;
  absoluteMarginFloorPct: unknown;
  defaultOverageMode: string;
  defaultSoftCeilingMultiple: unknown;
  defaultHardCeilingMultiple: unknown;
  consistencyDivergencePct: unknown;
  overrideDefaultExpiryDays: number;
  paygIdleRatioAssumptionPct: unknown;
  paygDormancyDays: number;
  configChangeGraceDays: number;
  vatMode: string;
  vatRatePct: unknown;
  overheadBudgetBdt: unknown;
  createdAt: Date;
  updatedAt: Date;
}): CommercialConfigView {
  return {
    id: row.id,
    version: row.version,
    status: row.status,
    effectiveFrom: row.effectiveFrom,
    effectiveTo: row.effectiveTo,
    changeReason: row.changeReason,
    immediate: row.immediate,
    emergencyReason: row.emergencyReason,
    selfApproved: row.selfApproved,
    supersedesVersion: row.supersedesVersion,
    createdById: row.createdById,
    approvedById: row.approvedById,
    minimumMarginPct: Number(row.minimumMarginPct),
    safetyBufferPct: Number(row.safetyBufferPct),
    tierMarginPct: Number(row.tierMarginPct),
    absoluteMarginFloorPct: Number(row.absoluteMarginFloorPct),
    defaultOverageMode: row.defaultOverageMode,
    defaultSoftCeilingMultiple: Number(row.defaultSoftCeilingMultiple),
    defaultHardCeilingMultiple: Number(row.defaultHardCeilingMultiple),
    consistencyDivergencePct: Number(row.consistencyDivergencePct),
    overrideDefaultExpiryDays: row.overrideDefaultExpiryDays,
    paygIdleRatioAssumptionPct: Number(row.paygIdleRatioAssumptionPct),
    paygDormancyDays: row.paygDormancyDays,
    configChangeGraceDays: row.configChangeGraceDays,
    vatMode: row.vatMode,
    vatRatePct: num(row.vatRatePct),
    overheadBudgetBdt: num(row.overheadBudgetBdt),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
