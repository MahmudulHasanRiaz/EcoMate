import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { AuditService } from "../common/audit.service";
import { TenantRefreshService } from "../common/tenant-refresh.service";
import { assertKnownFeatureKeys } from "../features/feature-keys";
import { assertFeatureDependencyClosure } from "../features/feature-dependencies";
import { assertValidLimits } from "../usage/usage.limits";
import { PlatformPrismaService } from "../prisma/prisma.service";
import {
  BillingCycle,
  PricingDocument,
  billingCycleToInterval,
  buildPricingDocument,
  intervalToBillingCycle,
  parsePricingDocument,
  validatePricingDocument,
} from "../pricing/pricing-document";
import {
  DEFAULT_GRACE_DAYS,
  DEFAULT_TRIAL_DAYS,
  SettingsService,
} from "../settings/settings.service";
import { CreatePlanDto } from "./dto/create-plan.dto";
import { CreatePlanVersionDto } from "./dto/create-plan-version.dto";
import { UpdatePlanDto } from "./dto/update-plan.dto";
import {
  MAX_MEDIA_RETENTION_DAYS,
  MIN_MEDIA_RETENTION_DAYS,
  parseMediaRetentionDays,
} from "../retention/retention";
import { normalizePlanPrices, normalizeVersionPrice } from "./plan-price";
import {
  ClosureFlagsService,
  InjectClosureFlags,
  InjectPlatformDatabase,
  PlatformDatabaseService,
  mintOperatorContext,
  type PlatformClosureKey,
  type PlatformPurpose,
  type PlatformRole,
  type PlatformTx,
} from "../database";
import {
  activePlanRates,
  affectedSubscriptions,
  applyPlanVersionToSubscription,
  createPlanVersion,
  createPlanWithVersion,
  currentDefaultVersion,
  detailPlan,
  latestPlanVersion,
  listPlans,
  planById,
  planBySlug,
  planVersionForApply,
  planVersionForSetDefault,
  setDefaultPlanVersion,
  updatePlanMetadata,
  type PlanMetadataPatch,
} from "./plans.drizzle";

/**
 * Coordinator registration pending (shared files, P4 integration):
 * closure 'plans.writes' in closure-flags.registry, purpose
 * 'plans.write' in PLATFORM_PURPOSES + PLATFORM_PURPOSE_ROLES
 * (['SUPERADMIN','BILLING'] — the controller write roles, never
 * SUPPORT/READONLY) + PLATFORM_PURPOSE_DEFAULT_OPERATION_CLASS
 * ('write') + context.ts assertOperationClass (['write']), and env
 * PLATFORM_DRIZZLE_CLOSURE_PLANS_WRITES pass-throughs
 * (compose/.env.example/platform .env.example/portainer), default
 * OFF. Until registration lands isEnabled throws on the unknown key
 * in dev/test (warn + Prisma in production) and mint throws on the
 * unknown purpose — both fail closed, never silently enable. The
 * casts below only keep this batch compilable in parallel; remove
 * them at registration.
 */
const WRITES_CLOSURE = "plans.writes" as PlatformClosureKey;
const WRITE_PURPOSE = "plans.write" as PlatformPurpose;

/** Authenticated operator identity for dual-path context minting. */
export interface PlanActor {
  id: string;
  role: string;
}

/** 30 days' rate-change notice (E2), in milliseconds. */
export const RATE_CHANGE_NOTICE_DAYS = 30;
const DAY_MS = 86_400_000;
/** Bangladesh is fixed UTC+06:00 (no DST) — Dhaka wall-clock math. */
const DHAKA_OFFSET_MS = 6 * 3_600_000;

/**
 * True when a timestamp is exactly 00:00 on the 1st of a month in
 * Dhaka (the E2 month boundary: rate changes take effect at a month
 * boundary, never mid-month).
 */
export function isDhakaMonthBoundary(at: Date): boolean {
  const dhaka = new Date(at.getTime() + DHAKA_OFFSET_MS);
  return (
    dhaka.getUTCDate() === 1 &&
    dhaka.getUTCHours() === 0 &&
    dhaka.getUTCMinutes() === 0 &&
    dhaka.getUTCSeconds() === 0
  );
}

@Injectable()
export class PlansService {
  private readonly logger = new Logger(PlansService.name);

  constructor(
    private readonly prisma: PlatformPrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly refresh: TenantRefreshService,
    // Platform P2-A dual-path (plans.reads; flag OFF = Prisma
    // byte-identical). Optional deps: direct-construction specs and
    // the current module wiring leave them undefined, so Prisma
    // serves everything until the coordinator imports
    // PlatformDatabaseModule + ClosureFlagsModule (leads stance)
    // and registers the 'plans.reads' closure + 'plans.read'
    // purpose (registry / purposes / env are coordinator-owned;
    // casts below are the TODO markers). Pure read endpoints
    // (list/detail) fail closed without an operator actor when the
    // flag is on (leads pattern); pre-write reads stay on Prisma
    // when no actor is present (internal callers).
    @Optional()
    @InjectPlatformDatabase()
    private readonly platformDb?: PlatformDatabaseService,
    @Optional()
    @InjectClosureFlags()
    private readonly closureFlags?: ClosureFlagsService,
  ) {}

  private plansReadsEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled("plans.reads")
    );
  }

  private useSql(actor?: PlanActor): boolean {
    return !!(actor?.id && actor?.role && this.plansReadsEnabled());
  }

  private operatorCtx(actor: PlanActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        "Operator identity is required for this read",
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: "plans.read",
      operationClass: "read",
    });
  }

  private plansWritesEnabled(): boolean {
    return !!(
      this.platformDb &&
      this.closureFlags?.isEnabled(WRITES_CLOSURE)
    );
  }

  private operatorWriteCtx(actor: PlanActor | undefined) {
    if (!actor?.id || !actor?.role) {
      throw new BadRequestException(
        "Operator identity is required for this write",
      );
    }
    return mintOperatorContext({
      operatorId: actor.id,
      role: actor.role as PlatformRole,
      purpose: WRITE_PURPOSE,
      operationClass: "write",
    });
  }

  private sqlRead<T>(
    actor: PlanActor | undefined,
    fn: (tx: PlatformTx) => Promise<T>,
  ): Promise<T> {
    return this.platformDb!.withPlatform(this.operatorCtx(actor), fn);
  }

  /**
   * Slice 3: a plan may extend media retention via
   * `limits.mediaRetentionDays` — but only as an extension (30–3650
   * days). A present-but-invalid value is rejected rather than silently
   * ignored, so a typo'd plan never looks retentive while resolving to
   * the 30-day default.
   */
  private assertValidMediaRetentionLimit(limits: unknown): void {
    if (!limits || typeof limits !== "object" || Array.isArray(limits)) return;
    const raw = (limits as Record<string, unknown>).mediaRetentionDays;
    if (raw === undefined) return;
    if (parseMediaRetentionDays(raw) === null) {
      throw new BadRequestException(
        `limits.mediaRetentionDays must be an integer between ${MIN_MEDIA_RETENTION_DAYS} and ${MAX_MEDIA_RETENTION_DAYS}`,
      );
    }
  }

  /** Global trial/grace defaults, with hardcoded fallbacks if unset. */
  private trialDefaults(): { trialDays: number; graceDays: number } {
    try {
      return this.settings.getTrialDefaults();
    } catch {
      return {
        trialDays: DEFAULT_TRIAL_DAYS,
        graceDays: DEFAULT_GRACE_DAYS,
      };
    }
  }

  /**
   * Rate-change notice (E2): when a new version changes the base fee
   * or the metering rate vs the latest version, the operator must set
   * an effective date at least 30 days out AND on a Dhaka month
   * boundary. Already-paid quota keeps the old rate because versions
   * are append-only — a new version never rewrites an existing one,
   * and no retroactive recalculation exists anywhere in the codebase.
   * Unchanged rates need no notice (effectiveFrom defaults to now).
   */
  private assertRateChangeNotice(
    latest: { price: unknown; pricing: unknown } | null,
    resolved: { price: number; pricing: PricingDocument },
    effectiveFrom?: string | null,
  ): Date | undefined {
    if (!latest) return undefined;
    const oldDoc = parsePricingDocument(latest.pricing);
    const oldRate = oldDoc.metering?.ratePerUnit ?? null;
    const newRate = resolved.pricing.metering?.ratePerUnit ?? null;
    // A missing old price (legacy/partial mock rows) is "unknown", not
    // a change — only a known difference triggers the notice.
    const oldPrice = Number(latest.price);
    const priceChanged =
      Number.isFinite(oldPrice) && oldPrice !== resolved.price;
    const changed = priceChanged || oldRate !== newRate;
    if (!changed) return undefined;
    if (!effectiveFrom) {
      throw new BadRequestException(
        "This version changes the price or rate — set an effective date at least 30 days out, on a month boundary (E2 rate-change notice)",
      );
    }
    const effective = new Date(effectiveFrom);
    if (Number.isNaN(effective.getTime())) {
      throw new BadRequestException("effectiveFrom must be a valid date");
    }
    if (effective.getTime() < Date.now() + RATE_CHANGE_NOTICE_DAYS * DAY_MS) {
      throw new BadRequestException(
        `Rate changes need ${RATE_CHANGE_NOTICE_DAYS} days' notice (E2) — the effective date is too soon`,
      );
    }
    if (!isDhakaMonthBoundary(effective)) {
      throw new BadRequestException(
        "Rate changes take effect at a month boundary (E2) — the effective date must be 00:00 on the 1st of a month (Asia/Dhaka)",
      );
    }
    return effective;
  }

  /**
   * PAYG safe rates (G9): PAYG pricing is 100% SAFE (fully
   * cost-covering + margin), set HIGHER than every other plan's
   * per-order rate. If PAYG ever becomes loss-making, UNIT RATES rise
   * — never a platform fee. Enforced on both sides so the invariant
   * can never be broken by a later version of any plan.
   */
  private async assertPaygSafeRate(
    planSlug: string,
    ratePerUnit: number | null,
    actor?: PlanActor,
  ): Promise<void> {
    if (ratePerUnit === null || ratePerUnit === undefined) return;
    const plans = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => activePlanRates(tx))
      : await this.prisma.plan.findMany({
          where: { isActive: true },
          select: {
            slug: true,
            versions: {
              orderBy: { version: "desc" },
              take: 1,
              select: { pricing: true },
            },
          },
        });
    const rates = plans.map((p) => ({
      slug: p.slug,
      rate:
        parsePricingDocument(p.versions[0]?.pricing).metering?.ratePerUnit ??
        null,
    }));
    if (planSlug === "payg") {
      const others = rates
        .filter((r) => r.slug !== "payg" && r.rate !== null)
        .map((r) => r.rate as number);
      const maxOther = others.length > 0 ? Math.max(...others) : 0;
      if (ratePerUnit <= maxOther) {
        throw new BadRequestException(
          `PAYG per-order rate ৳${ratePerUnit} must be higher than every other plan's rate (highest ৳${maxOther}) — PAYG is 100% safe pricing (G9)`,
        );
      }
      return;
    }
    const payg = rates.find((r) => r.slug === "payg");
    if (payg && payg.rate !== null && ratePerUnit >= payg.rate) {
      throw new BadRequestException(
        `Per-order rate ৳${ratePerUnit} must stay below the PAYG rate ৳${payg.rate} — PAYG is priced higher than every plan (G9)`,
      );
    }
  }

  /**
   * Resolve the pricing document + price + interval for a plan create /
   * add-version write (design §3).
   *
   * - The document is strictly validated (unknown keys rejected).
   * - When supplied, `price` is derived from pricing.baseFee.amount and
   *   the interval from pricing.billingCycle. An explicitly supplied
   *   interval that disagrees with the cycle is a 400 (ambiguous write).
   * - When omitted on add-version, the previous version's pricing is
   *   inherited (mirroring price/interval inheritance) with baseFee
   *   re-pointed at the new price, so price and
   *   pricing.baseFee.amount can never drift.
   * - When omitted on create, the document is built from price/interval
   *   (a fixed-price plan).
   */
  private resolvePricingForWrite(input: {
    dtoPricing?: PricingDocument | null;
    dtoPrice: number;
    dtoCurrency?: string;
    dtoInterval?: "MONTHLY" | "YEARLY" | "CUSTOM";
    dtoIntervalDays?: number;
    previous?: {
      price: unknown;
      currency: string;
      // BillingInterval incl. ONE_TIME (add-on-only; normalised below).
      interval: "MONTHLY" | "YEARLY" | "CUSTOM" | "ONE_TIME";
      intervalDays: number | null;
      pricing: unknown;
    } | null;
  }): {
    pricing: PricingDocument;
    price: number;
    currency: string;
    interval: "MONTHLY" | "YEARLY" | "CUSTOM";
    intervalDays: number | null | undefined;
  } {
    const currency = input.dtoCurrency ?? input.previous?.currency ?? "BDT";
    // Plan versions never carry ONE_TIME: inheriting it from a previous
    // version (manual DB edit only) normalises to MONTHLY.
    const fallbackInterval =
      input.dtoInterval ??
      (input.previous && input.previous.interval !== "ONE_TIME"
        ? input.previous.interval
        : "MONTHLY");
    const fallbackIntervalDays =
      input.dtoIntervalDays ?? input.previous?.intervalDays ?? undefined;

    if (input.dtoPricing) {
      const errors = validatePricingDocument(input.dtoPricing);
      if (errors.length > 0) {
        throw new BadRequestException(
          `Invalid pricing document: ${errors.join("; ")}`,
        );
      }
      const doc = input.dtoPricing as PricingDocument;
      const cycle = doc.billingCycle as BillingCycle | undefined;
      let interval = fallbackInterval;
      let intervalDays: number | null | undefined = fallbackIntervalDays;
      if (cycle) {
        const mapped = billingCycleToInterval(cycle);
        if (
          input.dtoInterval !== undefined &&
          (input.dtoInterval !== mapped.interval ||
            (mapped.interval === "CUSTOM" &&
              input.dtoIntervalDays !== undefined &&
              input.dtoIntervalDays !== mapped.intervalDays))
        ) {
          throw new BadRequestException(
            `pricing.billingCycle ${cycle} conflicts with the supplied interval`,
          );
        }
        interval = mapped.interval;
        intervalDays = mapped.intervalDays;
      }
      const price = doc.baseFee?.amount ?? input.dtoPrice;
      const pricing = buildPricingDocument(doc, {
        price,
        currency,
        interval,
        intervalDays,
      });
      return { pricing, price, currency, interval, intervalDays };
    }

    if (input.previous) {
      const inherited = parsePricingDocument(input.previous.pricing);
      // Re-point the inherited base fee at the new price (the new
      // version's price is dto.price; the other components carry over).
      inherited.baseFee = {
        amount: input.dtoPrice,
        currency,
      };
      if (!inherited.billingCycle) {
        inherited.billingCycle = intervalToBillingCycle(
          fallbackInterval,
          fallbackIntervalDays,
        );
      }
      return {
        pricing: inherited,
        price: input.dtoPrice,
        currency,
        interval: fallbackInterval,
        intervalDays: fallbackIntervalDays,
      };
    }

    const pricing = buildPricingDocument(undefined, {
      price: input.dtoPrice,
      currency,
      interval: fallbackInterval,
      intervalDays: fallbackIntervalDays,
    });
    return {
      pricing,
      price: input.dtoPrice,
      currency,
      interval: fallbackInterval,
      intervalDays: fallbackIntervalDays,
    };
  }

  async list(actor?: PlanActor) {
    const plans: any[] = this.plansReadsEnabled()
      ? await this.sqlRead(actor, (tx) => listPlans(tx))
      : await this.prisma.plan.findMany({
          orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
          include: {
            versions: { orderBy: { version: "desc" } },
          },
        });

    return plans.map((plan) => {
      const normalized = normalizePlanPrices(plan);
      return {
        ...normalized,
        currentVersion: normalized.versions[0] ?? null,
      };
    });
  }

  async detail(id: string, actor?: PlanActor) {
    const plan: any = this.plansReadsEnabled()
      ? await this.sqlRead(actor, (tx) => detailPlan(tx, id))
      : await this.prisma.plan.findUnique({
          where: { id },
          include: {
            versions: { orderBy: { version: "desc" } },
          },
        });
    if (!plan) throw new NotFoundException("Plan not found");
    const normalized = normalizePlanPrices(plan);
    return {
      ...normalized,
      currentVersion: normalized.versions[0] ?? null,
    };
  }

  async create(dto: CreatePlanDto, actorId?: string, actor?: PlanActor) {
    const existing = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => planBySlug(tx, dto.slug))
      : await this.prisma.plan.findUnique({
          where: { slug: dto.slug },
        });
    if (existing) throw new ConflictException("Plan slug already exists");

    // Gap 11: plan features must be catalogue keys (or the '*' wildcard),
    // never arbitrary strings.
    assertKnownFeatureKeys(dto.features);
    // A plan is a standalone bundle: its features must include every
    // catalogue prerequisite (dependency closure), and its limits must
    // be known keys with non-negative values.
    assertFeatureDependencyClosure(dto.features, "This plan");
    assertValidLimits(dto.limits, ["mediaRetentionDays"]);
    this.assertValidMediaRetentionLimit(dto.limits);

    const defaults = this.trialDefaults();
    const resolved = this.resolvePricingForWrite({
      dtoPricing: dto.pricing as PricingDocument | undefined,
      dtoPrice: dto.price,
      dtoCurrency: dto.currency,
      dtoInterval: dto.interval,
      dtoIntervalDays: dto.intervalDays,
    });
    // G9: a new plan's per-order rate must respect the PAYG invariant.
    await this.assertPaygSafeRate(
      dto.slug,
      resolved.pricing.metering?.ratePerUnit ?? null,
      actor,
    );
    // plans.writes harder subset (P6-D): Plan + version 1 + audit in
    // one tx (D1). Validation/PAYG above are shared; slug race
    // surfaces 23505 (Prisma P2002), window unchanged.
    if (this.plansWritesEnabled()) {
      const plan: any = await this.platformDb!.withPlatform(
        this.operatorWriteCtx(actor),
        (tx) =>
          createPlanWithVersion(tx, {
            slug: dto.slug,
            name: dto.name,
            description: dto.description,
            isPublic: dto.isPublic ?? true,
            isFree: dto.isFree ?? false,
            sortOrder: dto.sortOrder ?? 0,
            badge: dto.badge,
            version: {
              version: 1,
              price: resolved.price,
              currency: resolved.currency,
              interval: resolved.interval,
              intervalDays: resolved.intervalDays,
              trialDays: dto.trialDays ?? defaults.trialDays,
              features: dto.features ?? [],
              limits: dto.limits ?? {},
              pricing: resolved.pricing,
              graceDays: dto.graceDays ?? defaults.graceDays,
              ...(dto.effectiveFrom
                ? { effectiveFrom: new Date(dto.effectiveFrom) }
                : {}),
            },
          }),
        {
          audit: (plan: any) => ({
            action: "plan.create",
            entity: "Plan",
            entityId: plan.id,
            after: { slug: plan.slug, name: plan.name, version: 1 },
          }),
        },
      );
      return normalizePlanPrices(plan);
    }
    const plan = await this.prisma.plan.create({
      data: {
        slug: dto.slug,
        name: dto.name,
        description: dto.description,
        isPublic: dto.isPublic ?? true,
        isFree: dto.isFree ?? false,
        sortOrder: dto.sortOrder ?? 0,
        badge: dto.badge,
        versions: {
          create: {
            version: 1,
            price: resolved.price,
            currency: resolved.currency,
            interval: resolved.interval,
            intervalDays: resolved.intervalDays,
            pricing: resolved.pricing as any,
            trialDays: dto.trialDays ?? defaults.trialDays,
            features: dto.features ?? [],
            limits: (dto.limits ?? {}) as any,
            graceDays: dto.graceDays ?? defaults.graceDays,
            ...(dto.effectiveFrom
              ? { effectiveFrom: new Date(dto.effectiveFrom) }
              : {}),
          },
        },
      },
      include: { versions: true },
    });

    await this.audit.record({
      actorId,
      action: "plan.create",
      entity: "Plan",
      entityId: plan.id,
      after: { slug: plan.slug, name: plan.name, version: 1 },
    });

    return normalizePlanPrices(plan);
  }

  async addVersion(
    planId: string,
    dto: CreatePlanVersionDto,
    actorId?: string,
    actor?: PlanActor,
  ) {
    const plan: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => planById(tx, planId))
      : await this.prisma.plan.findUnique({ where: { id: planId } });
    if (!plan) throw new NotFoundException("Plan not found");

    // Gap 11: same catalogue validation as create. Closure/limits are
    // validated when supplied; an omitted field inherits the latest
    // version unchanged (a price-only version must not be blocked by a
    // legacy row it does not touch — the registry prunes non-closed
    // grants at read time).
    assertKnownFeatureKeys(dto.features);
    if (dto.features !== undefined) {
      assertFeatureDependencyClosure(dto.features, "This plan version");
    }
    assertValidLimits(dto.limits, ["mediaRetentionDays"]);
    this.assertValidMediaRetentionLimit(dto.limits);

    const latest: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => latestPlanVersion(tx, planId))
      : await this.prisma.planVersion.findFirst({
          where: { planId },
          orderBy: { version: "desc" },
        });
    const version = (latest?.version ?? 0) + 1;
    const defaults = this.trialDefaults();
    const resolved = this.resolvePricingForWrite({
      dtoPricing: dto.pricing as PricingDocument | undefined,
      dtoPrice: dto.price,
      dtoCurrency: dto.currency,
      dtoInterval: dto.interval,
      dtoIntervalDays: dto.intervalDays,
      previous: latest
        ? {
            price: latest.price,
            currency: latest.currency,
            interval: latest.interval,
            intervalDays: latest.intervalDays,
            pricing: (latest as { pricing?: unknown }).pricing,
          }
        : null,
    });
    // E2: a price/rate change needs 30 days' notice + a month
    // boundary; G9: the per-order rate must respect the PAYG invariant.
    const effectiveFrom = this.assertRateChangeNotice(
      latest,
      resolved,
      dto.effectiveFrom,
    );
    await this.assertPaygSafeRate(
      plan.slug,
      resolved.pricing.metering?.ratePerUnit ?? null,
      actor,
    );

    // plans.writes harder subset (P6-D): version insert + audit in
    // one tx (D1); inheritance/notice/PAYG above are shared.
    if (this.plansWritesEnabled()) {
      const created: any = await this.platformDb!.withPlatform(
        this.operatorWriteCtx(actor),
        (tx) =>
          createPlanVersion(tx, planId, {
            version,
            price: resolved.price,
            currency: resolved.currency,
            interval: resolved.interval,
            intervalDays: resolved.intervalDays,
            trialDays: dto.trialDays ?? latest?.trialDays ?? defaults.trialDays,
            features: dto.features ?? latest?.features ?? [],
            limits: dto.limits ?? latest?.limits ?? {},
            pricing: resolved.pricing,
            graceDays: dto.graceDays ?? latest?.graceDays ?? defaults.graceDays,
            ...(effectiveFrom ? { effectiveFrom } : {}),
          }),
        {
          audit: (created: any) => ({
            action: "plan.version.create",
            entity: "PlanVersion",
            entityId: created.id,
            after: {
              planId,
              version,
              ...(effectiveFrom
                ? { effectiveFrom: effectiveFrom.toISOString() }
                : {}),
            },
          }),
        },
      );
      return normalizeVersionPrice(created);
    }
    const created = await this.prisma.planVersion.create({
      data: {
        planId,
        version,
        price: resolved.price,
        currency: resolved.currency,
        interval: resolved.interval,
        intervalDays: resolved.intervalDays,
        pricing: resolved.pricing as any,
        trialDays: dto.trialDays ?? latest?.trialDays ?? defaults.trialDays,
        features: dto.features ?? latest?.features ?? [],
        limits: (dto.limits ?? (latest?.limits as any) ?? {}) as any,
        graceDays: dto.graceDays ?? latest?.graceDays ?? defaults.graceDays,
        ...(effectiveFrom ? { effectiveFrom } : {}),
      },
    });

    await this.audit.record({
      actorId,
      action: "plan.version.create",
      entity: "PlanVersion",
      entityId: created.id,
      after: {
        planId,
        version,
        ...(effectiveFrom
          ? { effectiveFrom: effectiveFrom.toISOString() }
          : {}),
      },
    });

    return normalizeVersionPrice(created);
  }

  async update(
    planId: string,
    dto: UpdatePlanDto,
    actorId?: string,
    actor?: PlanActor,
  ) {
    const data: Record<string, unknown> = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.isPublic !== undefined) data.isPublic = dto.isPublic;
    if (dto.isFree !== undefined) data.isFree = dto.isFree;
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;
    if (dto.badge !== undefined) data.badge = dto.badge;

    // plans.writes: metadata-only UPDATE + audit in one tx (D1
    // fail-closed). Guard read inside the write tx so before/audit
    // and the mutation are one atomic closure.
    if (this.plansWritesEnabled()) {
      const { updated } = await this.platformDb!.withPlatform(
        this.operatorWriteCtx(actor),
        async (tx) => {
          const plan = await planById(tx, planId);
          if (!plan) throw new NotFoundException("Plan not found");
          const updated = await updatePlanMetadata(
            tx,
            planId,
            data as PlanMetadataPatch,
          );
          if (!updated) throw new NotFoundException("Plan not found");
          return { plan, updated };
        },
        {
          audit: ({ plan, updated }) => ({
            action: "plan.update",
            entity: "Plan",
            entityId: updated.id,
            before: {
              name: plan.name,
              isActive: plan.isActive,
              isPublic: plan.isPublic,
              isFree: plan.isFree,
              sortOrder: plan.sortOrder,
            },
            after: data,
          }),
        },
      );
      return updated;
    }

    const plan: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => planById(tx, planId))
      : await this.prisma.plan.findUnique({ where: { id: planId } });
    if (!plan) throw new NotFoundException("Plan not found");

    const updated = await this.prisma.plan.update({
      where: { id: planId },
      data: data as any,
    });

    await this.audit.record({
      actorId,
      action: "plan.update",
      entity: "Plan",
      entityId: updated.id,
      before: {
        name: plan.name,
        isActive: plan.isActive,
        isPublic: plan.isPublic,
        isFree: plan.isFree,
        sortOrder: plan.sortOrder,
      },
      after: data,
    });

    return updated;
  }

  /**
   * Make a plan version the signup default (Phase 8, D3): new signups
   * provision onto this version instead of the newest one. Exactly one
   * version is the default at a time — the flip runs in one transaction
   * (advisory lock + clear-all + set) so concurrent flips queue instead of
   * racing the partial unique index. Audited.
   */
  async setDefaultVersion(
    planId: string,
    versionId: string,
    actorId?: string,
    actor?: PlanActor,
  ) {
    // plans.writes: guard reads + advisory-lock flip + audit in one
    // tx (D1). Same guards/errors/conflict mapping as Prisma below.
    if (this.plansWritesEnabled()) {
      try {
        return await this.platformDb!.withPlatform(
          this.operatorWriteCtx(actor),
          async (tx) => {
            const version: any = await planVersionForSetDefault(
              tx,
              versionId,
            );
            if (!version || version.planId !== planId) {
              throw new NotFoundException("Plan version not found");
            }
            if (version.archivedAt) {
              throw new BadRequestException(
                "This plan version is archived",
              );
            }
            if (!version.plan.isActive) {
              throw new BadRequestException(
                "This plan is inactive; its versions cannot be the signup default",
              );
            }
            const previous = await currentDefaultVersion(tx);
            const flipped = await setDefaultPlanVersion(tx, versionId);
            if (!flipped) {
              // Throwing rolls the clear-all back with the tx.
              throw new NotFoundException("Plan version not found");
            }
            return {
              id: version.id,
              planId,
              version: version.version,
              previousDefaultId: previous?.id ?? null,
            };
          },
          {
            audit: (result) => ({
              action: "plan.version.setDefault",
              entity: "PlanVersion",
              entityId: versionId,
              before: { previousDefaultId: result.previousDefaultId },
              after: { planId, version: result.version, isDefault: true },
            }),
          },
        ).then(({ previousDefaultId: _previous, ...result }) => ({
          ...result,
          isDefault: true,
        }));
      } catch (err) {
        if (
          err instanceof Error &&
          err.message.includes("PlanVersion_single_default_idx")
        ) {
          throw new ConflictException(
            "The signup default changed concurrently; please retry",
          );
        }
        throw err;
      }
    }

    const version: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) =>
          planVersionForSetDefault(tx, versionId),
        )
      : await this.prisma.planVersion.findUnique({
          where: { id: versionId },
          include: {
            plan: { select: { id: true, name: true, isActive: true } },
          },
        });
    if (!version || version.planId !== planId) {
      throw new NotFoundException("Plan version not found");
    }
    if (version.archivedAt) {
      throw new BadRequestException("This plan version is archived");
    }
    if (!version.plan.isActive) {
      throw new BadRequestException(
        "This plan is inactive; its versions cannot be the signup default",
      );
    }

    const previous = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => currentDefaultVersion(tx))
      : await this.prisma.planVersion.findFirst({
          where: { isDefault: true },
          select: { id: true },
        });
    // Flip inside one transaction, serialized by an advisory lock. A single
    // UPDATE setting every row at once is NOT safe: Postgres checks the
    // partial unique index per row as it updates, so flipping to the
    // physically-first row sets it true while the old default is still true
    // (23505 — found live 2026-11-17). Clear-then-set inside one statement
    // each is safe (the index is checked per statement), and the lock makes
    // concurrent flips queue instead of racing.
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('ecomate:plan-version-default'))`;
        await tx.$executeRaw`UPDATE "PlanVersion" SET "isDefault" = false WHERE "isDefault" = true`;
        await tx.planVersion.update({
          where: { id: versionId },
          data: { isDefault: true },
        });
      });
    } catch (err) {
      if (
        err instanceof Error &&
        err.message.includes("PlanVersion_single_default_idx")
      ) {
        throw new ConflictException(
          "The signup default changed concurrently; please retry",
        );
      }
      throw err;
    }

    await this.audit.record({
      actorId,
      action: "plan.version.setDefault",
      entity: "PlanVersion",
      entityId: versionId,
      before: { previousDefaultId: previous?.id ?? null },
      after: { planId, version: version.version, isDefault: true },
    });

    return {
      id: version.id,
      planId,
      version: version.version,
      isDefault: true,
    };
  }

  /**
   * Apply a plan version to the existing subscriptions on OTHER versions of
   * the SAME plan — an explicit operator action, never silent. A new plan
   * version never moves existing subscribers by itself (see 6.10 finding
   * F1: only new signups follow the newest version). Dry-run returns the
   * affected tenants without changing anything.
   */
  async applyVersion(
    planId: string,
    versionId: string,
    options: { dryRun?: boolean },
    actorId?: string,
    actor?: PlanActor,
  ) {
    const version: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => planVersionForApply(tx, versionId))
      : await this.prisma.planVersion.findUnique({
          where: { id: versionId },
          include: { plan: { select: { id: true, name: true } } },
        });
    if (!version || version.planId !== planId) {
      throw new NotFoundException("Plan version not found");
    }
    if (version.archivedAt) {
      throw new BadRequestException("This plan version is archived");
    }

    const affected: any[] = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) =>
          affectedSubscriptions(tx, planId, versionId),
        )
      : await this.prisma.subscription.findMany({
          where: {
            planVersion: { planId },
            planVersionId: { not: versionId },
            status: { in: ["TRIAL", "ACTIVE", "PAST_DUE"] },
          },
          include: {
            tenant: { select: { id: true, name: true, slug: true } },
          },
        });
    const tenants = affected.map((subscription) => ({
      tenantId: subscription.tenantId,
      tenantName: subscription.tenant.name,
      tenantSlug: subscription.tenant.slug,
      fromVersionId: subscription.planVersionId,
      status: subscription.status,
    }));

    if (options.dryRun) {
      return {
        planId,
        versionId,
        version: version.version,
        dryRun: true,
        affected: tenants.length,
        tenants,
      };
    }

    const now = new Date();
    const snapshot = {
      features: version.features,
      limits: version.limits,
      changedAt: now.toISOString(),
    } as any;
    for (const subscription of affected) {
      // plans.writes (P11-C): one tx per subscription + the
      // per-tenant audit descriptor in-tx (D1) — same loop,
      // atomicity and audit count as the Prisma path below;
      // entitlement refresh push stays after the loop.
      if (this.plansWritesEnabled()) {
        await this.platformDb!.withPlatform(
          this.operatorWriteCtx(actor),
          (tx) =>
            applyPlanVersionToSubscription(tx, {
              subscriptionId: subscription.id,
              tenantId: subscription.tenantId,
              versionId,
              snapshot,
              now,
            }),
          {
            audit: {
              tenantId: subscription.tenantId,
              action: "tenant.plan.version.apply",
              entity: "Tenant",
              entityId: subscription.tenantId,
              before: { planVersionId: subscription.planVersionId },
              after: { planVersionId: versionId, planId },
            },
          },
        );
        continue;
      }
      await this.prisma.$transaction([
        this.prisma.subscription.update({
          where: { id: subscription.id },
          data: { planVersionId: versionId, entitlementsSnapshot: snapshot },
        }),
        this.prisma.tenant.update({
          where: { id: subscription.tenantId },
          data: { planVersionId: versionId },
        }),
      ]);
      await this.audit.record({
        actorId,
        tenantId: subscription.tenantId,
        action: "tenant.plan.version.apply",
        entity: "Tenant",
        entityId: subscription.tenantId,
        before: { planVersionId: subscription.planVersionId },
        after: { planVersionId: versionId, planId },
      });
    }
    if (affected.length > 0) {
      const pushed = await this.refresh.pushRefresh("*");
      if (!pushed.ok) {
        this.logger.warn(
          `Entitlement refresh push failed after plan version apply: ${pushed.error}`,
        );
      }
    }
    return {
      planId,
      versionId,
      version: version.version,
      dryRun: false,
      affected: tenants.length,
      tenants,
    };
  }

  async archive(planId: string, actorId?: string, actor?: PlanActor) {
    // plans.writes: metadata UPDATE + audit in one tx (D1).
    if (this.plansWritesEnabled()) {
      const { updated } = await this.platformDb!.withPlatform(
        this.operatorWriteCtx(actor),
        async (tx) => {
          const plan = await planById(tx, planId);
          if (!plan) throw new NotFoundException("Plan not found");
          const updated = await updatePlanMetadata(tx, planId, {
            isActive: false,
            isPublic: false,
          });
          if (!updated) throw new NotFoundException("Plan not found");
          return { plan, updated };
        },
        {
          audit: ({ plan, updated }) => ({
            action: "plan.archive",
            entity: "Plan",
            entityId: updated.id,
            before: { isActive: plan.isActive, isPublic: plan.isPublic },
            after: { isActive: false, isPublic: false },
          }),
        },
      );
      return updated;
    }

    const plan: any = this.useSql(actor)
      ? await this.sqlRead(actor, (tx) => planById(tx, planId))
      : await this.prisma.plan.findUnique({ where: { id: planId } });
    if (!plan) throw new NotFoundException("Plan not found");

    const updated = await this.prisma.plan.update({
      where: { id: planId },
      data: { isActive: false, isPublic: false },
    });

    await this.audit.record({
      actorId,
      action: "plan.archive",
      entity: "Plan",
      entityId: updated.id,
      before: { isActive: plan.isActive, isPublic: plan.isPublic },
      after: { isActive: false, isPublic: false },
    });

    return updated;
  }
}
