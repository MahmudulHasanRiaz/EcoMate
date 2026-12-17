import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
} from '../database';
import { AuditService } from '../common/audit.service';
import { PlatformPrismaService } from '../prisma/prisma.service';
import {
  effectiveRateCard,
  latestRateCard,
  rateCardHistory,
} from './rate-card.drizzle';
import { PricingReads, type PricingActor } from './pricing-reads';
import {
  PRICING_CONFIG_WRITES_CLOSURE,
  PRICING_CONFIG_WRITE_PURPOSE,
  insertRateCard,
  pricingWritesEnabled,
  rateCardById,
  rateCardEntries,
  runPricingWrite,
  scheduleRateCard,
} from './pricing.writes.drizzle';
import {
  PRICING_CONFIG_MONEY_CLOSURE,
  activateRateCard,
  pricingMoneyEnabled,
} from './pricing.money.drizzle';
import {
  CascadeNoOp,
  dueRateCardsSql,
  runPricingConfigMoney,
  type PricingConfigMoneyIdentity,
} from './commercial-config.cascade';

/**
 * Rate card — versioned, append-only cost record (design add.2 §4.3, V2-T3).
 *
 * A rate card is a dated snapshot of measured (or assumption-grade) unit
 * costs per meter. Versions are never edited in place: a new cost picture
 * is a new version. Lifecycle: DRAFT → SCHEDULED (effectiveFrom in the
 * future) → ACTIVE → SUPERSEDED. The cascade (`commercial-config.cascade`)
 * always prices against the latest ACTIVE *or SCHEDULED* card, so a
 * scheduled card's floors are visible before it takes effect.
 *
 * Backdating is NOT rejected here (unlike CommercialConfig): a rate card
 * is a cost observation, and recording last month's measured card late is
 * legitimate. What matters is that versions are ordered by effectiveFrom
 * and only one card is ACTIVE at a time.
 *
 * Rates carried here are EXAMPLE/placeholder until the first measured
 * card + Boss approval (G5). `source` records the provenance
 * (ASSUMPTION by default; MEASURED once k6 + 30 days of data exist).
 * Nothing in this service publishes a price to any customer — a card
 * only feeds the floor engine, which the console (2B) surfaces.
 */

export const RATE_CARD_METER_KEYS = [
  'orders_per_month',
  'sync_operations',
  'swu',
  'tracked_events',
  'emails_sent',
  'storage_gb_months',
] as const;

export type RateCardMeterKey = (typeof RATE_CARD_METER_KEYS)[number];

export interface RateCardEntryInput {
  meterKey: string;
  unitCost: number;
  mcIdle?: number | null;
  mcSat?: number | null;
  variableSharePct?: number | null;
  bindingPool?: string | null;
  utilisationBand?: string | null;
  stepCostBdt?: number | null;
  stepCapacity?: number | null;
  derivationMethod?: string;
  poolRef?: string | null;
  retryFactorApplied?: boolean;
  confidence?: 'PROVISIONAL' | 'STABILIZING' | 'STABLE';
  window?: string | null;
  derivedValue?: number | null;
  drift?: number | null;
  phasingSchedule?: unknown;
}

export interface CreateRateCardInput {
  effectiveFrom: string | Date;
  effectiveTo?: string | Date | null;
  source?: string;
  entries: RateCardEntryInput[];
}

function toNumber(value: unknown): number {
  if (typeof value === 'number') return value;
  const maybe = value as { toNumber?: () => number } | null;
  if (maybe && typeof maybe.toNumber === 'function') return maybe.toNumber();
  return Number(value);
}

function toNumbers(row: any) {
  if (!row) return row;
  const out = { ...row };
  for (const key of [
    'unitCost',
    'mcIdle',
    'mcSat',
    'variableSharePct',
    'stepCostBdt',
    'stepCapacity',
    'derivedValue',
    'drift',
  ]) {
    if (out[key] !== null && out[key] !== undefined) out[key] = toNumber(out[key]);
  }
  return out;
}

@Injectable()
export class RateCardService {
  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    // P2-D dual-path (pricing.reads; flag OFF = Prisma
    // byte-identical). Optional for direct-construction specs; Nest
    // injects once the coordinator wires the database/flags modules
    // (leads stance). Publish/activate guard reads stay pinned.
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

  async createVersion(input: CreateRateCardInput, actorId: string, actor?: PricingActor) {
    if (!input.entries || input.entries.length === 0) {
      throw new BadRequestException('a rate card needs at least one entry');
    }
    const seen = new Set<string>();
    for (const entry of input.entries) {
      if (!(RATE_CARD_METER_KEYS as readonly string[]).includes(entry.meterKey)) {
        throw new BadRequestException(`unknown meterKey: ${entry.meterKey}`);
      }
      if (seen.has(entry.meterKey)) {
        throw new BadRequestException(`duplicate entry for meter: ${entry.meterKey}`);
      }
      seen.add(entry.meterKey);
      if (!Number.isFinite(entry.unitCost) || entry.unitCost <= 0) {
        throw new BadRequestException(
          `unitCost for ${entry.meterKey} must be a positive number`,
        );
      }
      for (const field of ['mcIdle', 'mcSat'] as const) {
        const value = entry[field];
        if (value !== undefined && value !== null && (!Number.isFinite(value) || value < 0)) {
          throw new BadRequestException(`${field} for ${entry.meterKey} must be >= 0`);
        }
      }
      if (
        entry.variableSharePct !== undefined &&
        entry.variableSharePct !== null &&
        (!Number.isFinite(entry.variableSharePct) ||
          entry.variableSharePct < 0 ||
          entry.variableSharePct > 100)
      ) {
        throw new BadRequestException(
          `variableSharePct for ${entry.meterKey} must be between 0 and 100`,
        );
      }
    }
    const effectiveFrom = new Date(input.effectiveFrom);
    if (Number.isNaN(effectiveFrom.getTime())) {
      throw new BadRequestException('effectiveFrom must be a valid date');
    }
    // pricing-config.writes: DRAFT card + entries + audit, one tx.
    if (this.writesEnabled()) {
      return runPricingWrite(
        this.writeDeps(),
        PRICING_CONFIG_WRITE_PURPOSE,
        actor,
        (card) => ({
          action: 'pricing.rate_card_created',
          entity: 'RateCard',
          entityId: card.id,
          after: {
            version: card.version,
            source: card.source,
            meters: input.entries.map((e) => e.meterKey),
          },
        }),
        (tx) =>
          insertRateCard(tx, {
            effectiveFrom,
            effectiveTo: input.effectiveTo
              ? new Date(input.effectiveTo)
              : null,
            source: input.source ?? 'ASSUMPTION',
            createdById: actorId,
            entries: input.entries.map((entry) => ({
              meterKey: entry.meterKey,
              unitCost: entry.unitCost,
              mcIdle: entry.mcIdle ?? null,
              mcSat: entry.mcSat ?? null,
              variableSharePct: entry.variableSharePct ?? null,
              bindingPool: entry.bindingPool ?? null,
              utilisationBand: entry.utilisationBand ?? null,
              stepCostBdt: entry.stepCostBdt ?? null,
              stepCapacity: entry.stepCapacity ?? null,
              derivationMethod: entry.derivationMethod ?? 'ASSUMPTION',
              poolRef: entry.poolRef ?? null,
              retryFactorApplied: entry.retryFactorApplied ?? false,
              confidence: entry.confidence ?? 'PROVISIONAL',
              window: entry.window ?? null,
              derivedValue: entry.derivedValue ?? null,
              drift: entry.drift ?? null,
              phasingSchedule: entry.phasingSchedule ?? null,
            })),
          }),
      );
    }
    const max = await this.prisma.rateCard.aggregate({ _max: { version: true } });
    const version = (max._max.version ?? 0) + 1;
    const card = await this.prisma.rateCard.create({
      data: {
        version,
        status: 'DRAFT',
        effectiveFrom,
        effectiveTo: input.effectiveTo ? new Date(input.effectiveTo) : null,
        source: input.source ?? 'ASSUMPTION',
        createdById: actorId,
        entries: {
          create: input.entries.map((entry) => ({
            meterKey: entry.meterKey,
            unitCost: entry.unitCost,
            mcIdle: entry.mcIdle ?? null,
            mcSat: entry.mcSat ?? null,
            variableSharePct: entry.variableSharePct ?? null,
            bindingPool: entry.bindingPool ?? null,
            utilisationBand: entry.utilisationBand ?? null,
            stepCostBdt: entry.stepCostBdt ?? null,
            stepCapacity: entry.stepCapacity ?? null,
            derivationMethod: entry.derivationMethod ?? 'ASSUMPTION',
            poolRef: entry.poolRef ?? null,
            retryFactorApplied: entry.retryFactorApplied ?? false,
            confidence: entry.confidence ?? 'PROVISIONAL',
            window: entry.window ?? null,
            derivedValue: entry.derivedValue ?? null,
            drift: entry.drift ?? null,
            phasingSchedule: entry.phasingSchedule ?? undefined,
          })),
        },
      },
      include: { entries: true },
    });
    await this.audit.record({
      actorId,
      action: 'pricing.rate_card_created',
      entity: 'RateCard',
      entityId: card.id,
      after: { version, source: card.source, meters: input.entries.map((e) => e.meterKey) },
    });
    return card;
  }

  /** Latest ACTIVE or SCHEDULED card by effectiveFrom, with entries as numbers. */
  async getLatest(actor?: PricingActor) {
    if (this.reads.enabled()) {
      const card = await this.reads.read(actor, (tx) => latestRateCard(tx));
      if (!card) return null;
      return { ...card, entries: (card.entries as any[]).map(toNumbers) };
    }
    const card = await this.prisma.rateCard.findFirst({
      where: { status: { in: ['ACTIVE', 'SCHEDULED'] } },
      orderBy: { effectiveFrom: 'desc' },
      include: { entries: true },
    });
    if (!card) return null;
    return { ...card, entries: (card.entries as any[]).map(toNumbers) };
  }

  /** ACTIVE card in force at `at` (default now). Null when none is in force. */
  async getEffective(at?: Date, actor?: PricingActor) {
    const atDate = at ?? new Date();
    // Mixed caller: margin engine calls with no actor -> Prisma.
    if (this.reads.useSql(actor)) {
      const card = await this.reads.read(actor, (tx) =>
        effectiveRateCard(tx, atDate),
      );
      if (!card) return null;
      return { ...card, entries: (card.entries as any[]).map(toNumbers) };
    }
    const card = await this.prisma.rateCard.findFirst({
      where: {
        status: 'ACTIVE',
        effectiveFrom: { lte: atDate },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: atDate } }],
      },
      orderBy: { version: 'desc' },
      include: { entries: true },
    });
    if (!card) return null;
    return { ...card, entries: (card.entries as any[]).map(toNumbers) };
  }

  /**
   * DRAFT → ACTIVE (now) or SCHEDULED (future effectiveFrom).
   *
   * Two-person rule (B5, same rule as CommercialConfig): the publisher
   * must be a DIFFERENT superadmin from the card's maker
   * (`createdById`). The maker publishing their own card — or a card
   * with no recorded maker, where the rule cannot be verified — is
   * refused. `activateDue` (system activation of already-published
   * SCHEDULED cards) does not go through here.
   */
  async publish(id: string, actorId: string, actor?: PricingActor) {
    // P8-B: no Prisma branch peek. Each branch runs whole-op in
    // its own tx and re-validates inside; a branch mismatch
    // throws the CascadeNoOp sentinel (rollback, no audit) and
    // falls through to the next branch / Prisma. Validation
    // errors (not found / not DRAFT / maker rule) surface with
    // the Prisma messages from whichever branch runs first.
    if (this.writesEnabled() && actor?.id && actor?.role) {
      const scheduled = await runPricingWrite(
        this.writeDeps(),
        PRICING_CONFIG_WRITE_PURPOSE,
        actor,
        ({ card }) => ({
          action: 'pricing.rate_card_published',
          entity: 'RateCard',
          entityId: id,
          after: { version: card.version, status: 'SCHEDULED' },
        }),
        async (tx) => {
          const card = await rateCardById(tx, id);
          if (!card) throw new NotFoundException('rate card not found');
          if (card.status !== 'DRAFT') {
            throw new BadRequestException(
              `only a DRAFT rate card can be published (is ${card.status})`,
            );
          }
          if (!card.createdById) {
            throw new ForbiddenException(
              'rate card has no recorded maker — the two-person publish rule cannot be verified',
            );
          }
          if (card.createdById === actorId) {
            throw new ForbiddenException(
              'the maker cannot publish their own rate card — a different superadmin must approve it',
            );
          }
          if (new Date(card.effectiveFrom as any) <= new Date()) {
            // Due card: not this branch — fall through, no audit.
            throw new CascadeNoOp(null);
          }
          const scheduled = await scheduleRateCard(tx, id);
          if (!scheduled) {
            throw new BadRequestException(
              `only a DRAFT rate card can be published (is ${card.status})`,
            );
          }
          return { card, scheduled };
        },
      ).catch((err) => {
        if (err instanceof CascadeNoOp) return null;
        throw err;
      });
      if (scheduled) return scheduled.scheduled;
    }
    // pricing-config.money: publish-to-ACTIVE branch (conditional
    // supersede + activate, audit in-tx).
    if (this.moneyEnabled() && actor?.id && actor?.role) {
      const activated = await runPricingConfigMoney(
        this.writeDeps(),
        { actor },
        ({ card }) => ({
          action: 'pricing.rate_card_published',
          entity: 'RateCard',
          entityId: id,
          after: { version: card.version, status: 'ACTIVE' },
        }),
        async (tx) => {
          const card = await rateCardById(tx, id);
          if (!card) throw new NotFoundException('rate card not found');
          if (card.status !== 'DRAFT') {
            throw new BadRequestException(
              `only a DRAFT rate card can be published (is ${card.status})`,
            );
          }
          if (!card.createdById) {
            throw new ForbiddenException(
              'rate card has no recorded maker — the two-person publish rule cannot be verified',
            );
          }
          if (card.createdById === actorId) {
            throw new ForbiddenException(
              'the maker cannot publish their own rate card — a different superadmin must approve it',
            );
          }
          const now = new Date();
          if (new Date(card.effectiveFrom as any) > now) {
            // Future card: not this branch — fall through.
            throw new CascadeNoOp(null);
          }
          const activated = await activateRateCard(
            tx,
            id,
            'DRAFT',
            new Date(card.effectiveFrom as any),
            now,
          );
          if (!activated) {
            throw new BadRequestException(
              `only a DRAFT rate card can be published (is ${card.status})`,
            );
          }
          return {
            card,
            activated: {
              ...activated,
              entries: await rateCardEntries(tx, id),
            },
          };
        },
      );
      if (activated) return activated.activated;
    }
    const card = await this.prisma.rateCard.findUnique({
      where: { id },
      include: { entries: true },
    });
    if (!card) throw new NotFoundException('rate card not found');
    if (card.status !== 'DRAFT') {
      throw new BadRequestException(`only a DRAFT rate card can be published (is ${card.status})`);
    }
    if (!card.createdById) {
      throw new ForbiddenException(
        'rate card has no recorded maker — the two-person publish rule cannot be verified',
      );
    }
    if (card.createdById === actorId) {
      throw new ForbiddenException(
        'the maker cannot publish their own rate card — a different superadmin must approve it',
      );
    }
    const now = new Date();
    const effectiveFrom = new Date(card.effectiveFrom as any);
    if (effectiveFrom <= now) {
      return this.activateWithinTransaction(card, actorId, 'pricing.rate_card_published');
    }
    const scheduled = await this.prisma.rateCard.update({
      where: { id },
      data: { status: 'SCHEDULED' },
      include: { entries: true },
    });
    await this.audit.record({
      actorId,
      action: 'pricing.rate_card_published',
      entity: 'RateCard',
      entityId: id,
      after: { version: card.version, status: 'SCHEDULED' },
    });
    return scheduled;
  }

  /** Activate every due SCHEDULED card. Per-card failures are reported, never thrown. */
  async activateDue(actorId?: string | null, actor?: PricingActor) {
    if (this.moneyEnabled()) {
      // P8-B: due list is a guard read on a sentinel money tx
      // (no Prisma peek, no audit for a pure read); each card
      // activates in its own conditional tx, re-validated
      // SCHEDULED + due inside. System identity when no
      // operator actor is threaded (scheduler path) — audit
      // actor SYSTEM instead of failing closed per card.
      const identity: PricingConfigMoneyIdentity =
        actor?.id && actor?.role
          ? { actor }
          : { systemJob: 'rate-card-activate-due' };
      const due = await runPricingConfigMoney(
        this.writeDeps(),
        identity,
        {
          action: 'pricing.rate_card_activate_due_scan',
          entity: 'RateCard',
          entityId: null,
        },
        async (tx): Promise<Array<{ id: string; version: number }>> => {
          throw new CascadeNoOp(await dueRateCardsSql(tx, new Date()));
        },
      );
      const results: { id: string; version: number; activated: boolean; error?: string }[] = [];
      for (const peek of due) {
        try {
          await runPricingConfigMoney(
            this.writeDeps(),
            identity,
            ({ card }) => ({
              action: 'pricing.rate_card_activated',
              entity: 'RateCard',
              entityId: peek.id,
              after: { version: card.version, status: 'ACTIVE' },
            }),
            async (tx) => {
              const card = await rateCardById(tx, peek.id);
              if (!card) throw new NotFoundException('rate card not found');
              const now = new Date();
              if (
                card.status !== 'SCHEDULED' ||
                new Date(card.effectiveFrom as any) > now
              ) {
                throw new BadRequestException(
                  `rate card is no longer due (is ${card.status})`,
                );
              }
              const activated = await activateRateCard(
                tx,
                peek.id,
                'SCHEDULED',
                new Date(card.effectiveFrom as any),
                now,
              );
              if (!activated) {
                throw new BadRequestException(
                  `rate card is no longer due (is ${card.status})`,
                );
              }
              return { card };
            },
          );
          results.push({ id: peek.id, version: peek.version, activated: true });
        } catch (err) {
          results.push({
            id: peek.id,
            version: peek.version,
            activated: false,
            error: err instanceof Error ? err.message : 'activation failed',
          });
        }
      }
      return results;
    }
    const due = await this.prisma.rateCard.findMany({
      where: { status: 'SCHEDULED', effectiveFrom: { lte: new Date() } },
      include: { entries: true },
    });
    const results: { id: string; version: number; activated: boolean; error?: string }[] = [];
    for (const card of due as any[]) {
      try {
        await this.activateWithinTransaction(card, actorId ?? undefined, 'pricing.rate_card_activated');
        results.push({ id: card.id, version: card.version, activated: true });
      } catch (err) {
        results.push({
          id: card.id,
          version: card.version,
          activated: false,
          error: err instanceof Error ? err.message : 'activation failed',
        });
      }
    }
    return results;
  }

  async listHistory(actor?: PricingActor) {
    if (this.reads.enabled()) {
      const cards = await this.reads.read(actor, (tx) =>
        rateCardHistory(tx),
      );
      return (cards as any[]).map((card) => ({
        ...card,
        entries: card.entries.map(toNumbers),
      }));
    }
    const cards = await this.prisma.rateCard.findMany({
      orderBy: { version: 'desc' },
      include: { entries: true },
    });
    return (cards as any[]).map((card) => ({
      ...card,
      entries: card.entries.map(toNumbers),
    }));
  }

  private async activateWithinTransaction(card: any, actorId: string | undefined, action: string) {
    const effectiveFrom = new Date(card.effectiveFrom);
    const activated = await this.prisma.$transaction(async (tx: any) => {
      await tx.rateCard.updateMany({
        where: { status: 'ACTIVE', id: { not: card.id } },
        data: { status: 'SUPERSEDED', effectiveTo: effectiveFrom },
      });
      return tx.rateCard.update({
        where: { id: card.id },
        data: { status: 'ACTIVE' },
        include: { entries: true },
      });
    });
    await this.audit.record({
      actorId: actorId ?? null,
      action,
      entity: 'RateCard',
      entityId: card.id,
      after: { version: card.version, status: 'ACTIVE' },
    });
    return activated;
  }
}
