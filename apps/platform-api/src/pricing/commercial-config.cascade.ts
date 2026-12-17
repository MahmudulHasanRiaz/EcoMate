/**
 * Activation cascade — pure re-validation report (add.2 §4.5).
 *
 * One report per cascade run (preview or activation). The report is the
 * document the approver signs: it must be complete enough that a second
 * person can approve the change from the report alone (§4.5.5).
 *
 * What it checks (this phase): every non-archived plan version's base
 * fee + overage rate against the floors from the PROPOSED config × the
 * LATEST rate card (including a SCHEDULED rate-card version — the
 * combination the catalogue is about to live in, §4.5.1), plus every
 * live per-order-rate tenant override (Regime 1). PAYG / tier / email
 * rates and add-on advisories have no priced data in v1, so no rows of
 * those types are emitted yet — the row types exist for later phases.
 *
 * What it NEVER does: auto-adjust a price. A FAIL is flagged + the plan
 * version is frozen for new sales from the effective date; the operator
 * fixes the plan by publishing a new version. Existing subscribers are
 * never affected (§4.5.3) — their count is shown for impact awareness
 * only.
 *
 * A plan version that cannot be validated (legacy/empty pricing doc, or
 * no rate-card entry for its meter) is SKIPPED with a reason — never
 * silently passed, never failed on unknown data.
 */
import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import BigNumber from 'bignumber.js';
import {
  mintOperatorContext,
  mintSystemContext,
  type PlatformAuditDescriptor,
  type PlatformPurpose,
  type PlatformRole,
  type PlatformTx,
} from '../database';
import { Prisma } from '../generated/prisma/client';
import type { CommercialConfigRow } from './commercial-config.drizzle';
import {
  effectiveFloor,
  isThinHeadroom,
  validateBaseFee,
  validateRate,
  type FloorLeg,
  type FloorProof,
} from './floor-engine';
import { parsePricingDocument } from './pricing-document';
import type { PricingActor } from './pricing-reads';
import type { PricingWriteDeps } from './pricing.writes.drizzle';

export type CascadeItemType =
  | 'PLAN_BASE_FEE'
  | 'OVERAGE_RATE'
  | 'PAYG_RATE'
  | 'OVERRIDE'
  | 'TIER_RATE'
  | 'EMAIL_RATE'
  | 'ADDON_ADVISORY';

export type CascadeItemStatus =
  | 'PASS'
  | 'FAIL'
  | 'ADVISORY_BELOW_COST'
  | 'THIN_HEADROOM';

export interface CascadeRateEntry {
  meterKey: string;
  unitCostBdt: number;
  mcSatBdt?: number | null;
  bindingPool?: string | null;
  utilisationBand?: string | null;
  utilisationPct?: number | null;
}

export interface CascadePlanVersion {
  id: string;
  planSlug: string;
  version: number;
  /** PlanVersion.price (mirrors pricing.baseFee.amount). */
  priceBdt: number;
  /** Raw PlanVersion.pricing JSON. */
  pricing: unknown;
  subscriberCount: number;
}

export interface CascadeOverride {
  id: string;
  tenantId: string;
  /** Only per_order_rate overrides are floor-checked (v1 keys). */
  key: 'per_order_rate';
  valueBdt: number;
  note?: string | null;
  /** The tenant's plan metering metric. */
  meterKey: string;
  planVersionId: string;
  planSlug: string;
}

export interface CascadeConfigInput {
  version: number;
  minimumMarginPct: number;
  safetyBufferPct: number;
  vatMode: 'INCLUSIVE' | 'EXCLUSIVE';
  vatRatePct?: number | null;
  /** P12 — grace days for emergency immediate changes. */
  configChangeGraceDays: number;
}

export interface CascadeItem {
  key: string;
  type: CascadeItemType;
  planVersionId: string | null;
  planSlug: string | null;
  tenantId?: string | null;
  meterKey?: string | null;
  oldFloorBdt: number | null;
  oldFloorLeg: FloorLeg | null;
  floorBdt: number;
  floorLeg: FloorLeg;
  bindingPool?: string | null;
  bindingBand?: string | null;
  priceOrRateBdt: number;
  headroomBdt: number;
  /** Headroom as % of the floor (§4.5.5). */
  headroomPct: number;
  status: CascadeItemStatus;
  subscriberCount: number;
  /** Minimum passing price / maximum safe allowance — computed, not applied. */
  proposedFix: string | null;
  override?: { id: string; reason?: string | null; expiry?: string | null } | null;
  proof: FloorProof;
}

export interface CascadeReport {
  header: {
    oldConfigVersion: number | null;
    newConfigVersion: number;
    rateCardVersion: number;
    rateCardSource: string;
    runType: 'PREVIEW' | 'ACTIVATION';
    runAt: string;
    generatedById?: string;
    effectiveFrom: string;
    immediate: boolean;
    itemsChecked: number;
    passed: number;
    failed: number;
    advisory: number;
    thinHeadroom: number;
    frozenPlanVersionIds: string[];
    skipped: Array<{
      planVersionId: string;
      planSlug: string;
      reason: string;
    }>;
  };
  items: CascadeItem[];
  footer: {
    thinHeadroomWatch: CascadeItem[];
    activationDeltas: {
      newlyFailing: string[];
      newlyPassing: string[];
      added: string[];
    } | null;
    freezeFrom: string;
    graceEndsAt: string | null;
    nextSteps: string[];
  };
}

export interface RunCascadeInput {
  oldConfig: CascadeConfigInput | null;
  newConfig: CascadeConfigInput;
  rateCard: {
    version: number;
    source: string;
    entries: CascadeRateEntry[];
  };
  planVersions: CascadePlanVersion[];
  overrides: CascadeOverride[];
  runType: 'PREVIEW' | 'ACTIVATION';
  generatedById?: string;
  effectiveFrom: Date;
  immediate: boolean;
  previousReport?: CascadeReport | null;
}

const DAY_MS = 86_400_000;

function bdt(value: number): string {
  return `৳${value.toFixed(2)}`;
}

/** Minimum passing price: the floor rounded UP to cents. */
function ceil2(value: number): number {
  return Math.ceil(value * 100) / 100;
}

function oldFloor(
  oldConfig: CascadeConfigInput | null,
  entry: CascadeRateEntry,
): { floorBdt: number | null; floorLeg: FloorLeg | null } {
  if (!oldConfig) return { floorBdt: null, floorLeg: null };
  const result = effectiveFloor({
    unitCostBdt: entry.unitCostBdt,
    mcSatBdt: entry.mcSatBdt,
    utilisationPct: entry.utilisationPct,
    marginPct: oldConfig.minimumMarginPct,
    bufferPct: oldConfig.safetyBufferPct,
    bindingPool: entry.bindingPool,
    utilisationBand: entry.utilisationBand,
  });
  return { floorBdt: result.floorBdt, floorLeg: result.floorLeg };
}

export function runCascade(input: RunCascadeInput): CascadeReport {
  const { oldConfig, newConfig, rateCard } = input;
  if (rateCard.entries.length === 0) {
    throw new Error(
      `Rate card v${rateCard.version} has no entries — the cascade cannot validate anything. Create rate-card entries before activating a config.`,
    );
  }
  const entries = new Map(rateCard.entries.map((e) => [e.meterKey, e]));
  const items: CascadeItem[] = [];
  const skipped: CascadeReport['header']['skipped'] = [];

  const baseInput = {
    commercialConfigVersion: newConfig.version,
    rateCardVersion: rateCard.version,
    minimumMarginPct: newConfig.minimumMarginPct,
    safetyBufferPct: newConfig.safetyBufferPct,
    vatMode: newConfig.vatMode,
    vatRatePct: newConfig.vatRatePct,
  };

  for (const plan of input.planVersions) {
    let doc: ReturnType<typeof parsePricingDocument>;
    try {
      doc = parsePricingDocument(plan.pricing);
    } catch {
      skipped.push({
        planVersionId: plan.id,
        planSlug: plan.planSlug,
        reason: 'unparseable pricing document — nothing validated',
      });
      continue;
    }
    const hasBaseFee = doc.baseFee != null;
    const metering = doc.metering ?? null;
    if (!hasBaseFee && !metering) {
      skipped.push({
        planVersionId: plan.id,
        planSlug: plan.planSlug,
        reason: 'legacy/empty pricing document — nothing to validate',
      });
      continue;
    }
    if (!metering) {
      // Flat fee with no meter: no unit cost exists to floor-check it
      // against. Not a pass — skipped, visibly.
      skipped.push({
        planVersionId: plan.id,
        planSlug: plan.planSlug,
        reason: 'base fee without a metering term — no unit cost to floor-check',
      });
      continue;
    }
    const entry = entries.get(metering.metric);
    if (!entry) {
      skipped.push({
        planVersionId: plan.id,
        planSlug: plan.planSlug,
        reason: `no rate-card entry for meter ${metering.metric} — cannot validate`,
      });
      continue;
    }
    const old = oldFloor(oldConfig, entry);

    if (hasBaseFee) {
      const proof = validateBaseFee({
        ...baseInput,
        baseFeeBdt: doc.baseFee!.amount,
        includedUnits: metering.included,
        unitCostBdt: entry.unitCostBdt,
      });
      const status: CascadeItemStatus =
        proof.result === 'FAIL'
          ? 'FAIL'
          : isThinHeadroom(proof)
            ? 'THIN_HEADROOM'
            : 'PASS';
      const floorPerUnit =
        proof.floorBdt / Math.max(1, metering.included);
      items.push({
        key: `PLAN_BASE_FEE:${plan.id}`,
        type: 'PLAN_BASE_FEE',
        planVersionId: plan.id,
        planSlug: plan.planSlug,
        meterKey: metering.metric,
        oldFloorBdt: old.floorBdt === null ? null : old.floorBdt * metering.included,
        oldFloorLeg: old.floorLeg,
        floorBdt: proof.floorBdt,
        floorLeg: proof.floorLeg,
        priceOrRateBdt: proof.priceOrRateBdt,
        headroomBdt: proof.headroomBdt,
        headroomPct: proof.headroomPct,
        status,
        subscriberCount: plan.subscriberCount,
        proposedFix:
          status === 'FAIL'
            ? `Raise the base fee to at least ${bdt(ceil2(proof.floorBdt))}, or cut the included allowance to at most ${Math.floor(doc.baseFee!.amount / floorPerUnit)} units.`
            : null,
        proof,
      });
    }

    const overageProof = validateRate({
      ...baseInput,
      unitCostBdt: entry.unitCostBdt,
      mcSatBdt: entry.mcSatBdt,
      utilisationPct: entry.utilisationPct,
      bindingPool: entry.bindingPool,
      utilisationBand: entry.utilisationBand,
      priceOrRateBdt: metering.ratePerUnit,
    });
    const overageStatus: CascadeItemStatus =
      overageProof.result === 'FAIL'
        ? 'FAIL'
        : isThinHeadroom(overageProof)
          ? 'THIN_HEADROOM'
          : 'PASS';
    items.push({
      key: `OVERAGE_RATE:${plan.id}:${metering.metric}`,
      type: 'OVERAGE_RATE',
      planVersionId: plan.id,
      planSlug: plan.planSlug,
      meterKey: metering.metric,
      oldFloorBdt: old.floorBdt,
      oldFloorLeg: old.floorLeg,
      floorBdt: overageProof.floorBdt,
      floorLeg: overageProof.floorLeg,
      bindingPool: overageProof.bindingPool,
      bindingBand: overageProof.bindingBand,
      priceOrRateBdt: overageProof.priceOrRateBdt,
      headroomBdt: overageProof.headroomBdt,
      headroomPct: overageProof.headroomPct,
      status: overageStatus,
      subscriberCount: plan.subscriberCount,
      proposedFix:
        overageStatus === 'FAIL'
          ? `Raise the overage rate to at least ${bdt(ceil2(overageProof.floorBdt))} per ${metering.metric} (floor ${bdt(overageProof.floorBdt)}).`
          : null,
      proof: overageProof,
    });
  }

  for (const override of input.overrides) {
    const entry = entries.get(override.meterKey);
    if (!entry) {
      skipped.push({
        planVersionId: override.planVersionId,
        planSlug: override.planSlug,
        reason: `override ${override.id}: no rate-card entry for meter ${override.meterKey} — cannot validate`,
      });
      continue;
    }
    const old = oldFloor(oldConfig, entry);
    const proof = validateRate({
      ...baseInput,
      unitCostBdt: entry.unitCostBdt,
      mcSatBdt: entry.mcSatBdt,
      utilisationPct: entry.utilisationPct,
      bindingPool: entry.bindingPool,
      utilisationBand: entry.utilisationBand,
      priceOrRateBdt: override.valueBdt,
    });
    const status: CascadeItemStatus =
      proof.result === 'FAIL'
        ? 'FAIL'
        : isThinHeadroom(proof)
          ? 'THIN_HEADROOM'
          : 'PASS';
    items.push({
      key: `OVERRIDE:${override.id}`,
      type: 'OVERRIDE',
      planVersionId: override.planVersionId,
      planSlug: override.planSlug,
      tenantId: override.tenantId,
      meterKey: override.meterKey,
      oldFloorBdt: old.floorBdt,
      oldFloorLeg: old.floorLeg,
      floorBdt: proof.floorBdt,
      floorLeg: proof.floorLeg,
      bindingPool: proof.bindingPool,
      bindingBand: proof.bindingBand,
      priceOrRateBdt: proof.priceOrRateBdt,
      headroomBdt: proof.headroomBdt,
      headroomPct: proof.headroomPct,
      status,
      // An override affects one tenant — not the plan's subscribers.
      subscriberCount: 1,
      proposedFix:
        status === 'FAIL'
          ? `Raise the override rate to at least ${bdt(ceil2(proof.floorBdt))} per ${override.meterKey} (floor ${bdt(proof.floorBdt)}), or remove the override.`
          : null,
      override: { id: override.id, reason: override.note, expiry: null },
      proof,
    });
  }

  const failed = items.filter((i) => i.status === 'FAIL');
  const thin = items.filter((i) => i.status === 'THIN_HEADROOM');
  // Only plan rows freeze a plan version. A failing per-tenant override
  // is flagged in the report but must not freeze the whole plan.
  const frozenPlanVersionIds = [
    ...new Set(
      failed
        .filter((i) => i.type === 'PLAN_BASE_FEE' || i.type === 'OVERAGE_RATE')
        .map((i) => i.planVersionId as string),
    ),
  ];

  const thinHeadroomWatch = [...thin].sort(
    (a, b) => a.headroomPct - b.headroomPct,
  );

  let activationDeltas: CascadeReport['footer']['activationDeltas'] = null;
  if (input.runType === 'ACTIVATION' && input.previousReport) {
    const prevKeys = new Set(input.previousReport.items.map((i) => i.key));
    const prevFailing = new Set(
      input.previousReport.items
        .filter((i) => i.status === 'FAIL')
        .map((i) => i.key),
    );
    const curFailing = new Set(failed.map((i) => i.key));
    activationDeltas = {
      newlyFailing: [...curFailing].filter((k) => !prevFailing.has(k)),
      newlyPassing: [...prevFailing].filter((k) => !curFailing.has(k)),
      added: items.map((i) => i.key).filter((k) => !prevKeys.has(k)),
    };
  }

  const effectiveFromIso = input.effectiveFrom.toISOString();
  const graceEndsAt = input.immediate
    ? new Date(
        input.effectiveFrom.getTime() +
          newConfig.configChangeGraceDays * DAY_MS,
      ).toISOString()
    : null;

  const nextSteps: string[] = [];
  if (frozenPlanVersionIds.length > 0) {
    nextSteps.push(
      `Plan version(s) ${frozenPlanVersionIds.join(', ')} failed validation and are frozen for new sales from ${effectiveFromIso} — fix the price and publish a new version to unfreeze. Existing subscribers are unaffected.`,
    );
  } else {
    nextSteps.push(
      'All checked items pass their floors — nothing is frozen.',
    );
  }
  if (input.immediate && graceEndsAt) {
    nextSteps.push(
      `Emergency immediate change: the P12 grace ends ${graceEndsAt}.`,
    );
  }
  if (thin.length > 0) {
    nextSteps.push(
      `${thin.length} item(s) pass with thin headroom (under 10% of floor) — the next rate-card rise may break them. See the thin-headroom watch list.`,
    );
  }
  if (skipped.length > 0) {
    nextSteps.push(
      `${skipped.length} plan version(s) could not be validated — they are neither passed nor frozen. Add the missing rate-card entry or pricing document.`,
    );
  }

  return {
    header: {
      oldConfigVersion: oldConfig?.version ?? null,
      newConfigVersion: newConfig.version,
      rateCardVersion: rateCard.version,
      rateCardSource: rateCard.source,
      runType: input.runType,
      runAt: new Date().toISOString(),
      generatedById: input.generatedById,
      effectiveFrom: effectiveFromIso,
      immediate: input.immediate,
      itemsChecked: items.length,
      passed: items.filter((i) => i.status === 'PASS').length,
      failed: failed.length,
      advisory: items.filter((i) => i.status === 'ADVISORY_BELOW_COST')
        .length,
      thinHeadroom: thin.length,
      frozenPlanVersionIds,
      skipped,
    },
    items,
    footer: {
      thinHeadroomWatch,
      activationDeltas,
      freezeFrom: effectiveFromIso,
      graceEndsAt,
      nextSteps,
    },
  };
}

// ── P8-B SQL legs (pricing-config.money dual-path) ─────────────
//
// Pure parameterized SQL on a PlatformTx for the commercial-
// config cascade operations (approve / activate / activateDue /
// preview) and the rate-card due-list peek. The cascade maths
// above stay pure; these helpers only move rows. Whole logical
// operation per tx in the services: guard reads (config row
// FOR UPDATE, superadmin count, collectCascadeDataSql) +
// runCascade + run-row insert + conditional flip + D1 audit
// descriptor in-tx fail-closed. No external calls inside a tx
// (this surface has none; operator mail in ceiling/basket stays
// pinned outside this batch's file scope).
//
// Money/decimals (DEC-13): DB decimals travel as ::text into
// bignumber.js; the floor engine's numeric boundary is crossed
// once via BigNumber(text).toNumber() — identical to Prisma's
// Number(Decimal) for every column scale here (pct 2dp, price
// 2dp, override 4dp, unitCost/mcSat 6dp), never float arithmetic
// on the text. Exact-vs-float divergence: none introduced; the
// engine itself remains float (pre-existing, not this batch).
//
// Ordering divergences (Prisma left them unspecified): latest
// rate card effectiveFrom DESC, version DESC; card entries
// createdAt/id; overrides createdAt/id; latest preview
// createdAt/id DESC; due configs effectiveFrom/version ASC.

export type PricingConfigMoneyIdentity =
  | { actor: PricingActor }
  | { systemJob: string };

/**
 * No-op sentinel: thrown inside the closure so the facade rolls
 * back (no audit row) carrying a guard-read result out — the
 * due-list / branch-peek reads ride a money tx without writing
 * an audit row for a pure read (email-balance precedent). Each
 * listed row is re-validated inside its own activation tx.
 */
export class CascadeNoOp<T> extends Error {
  constructor(public readonly result: T) {
    super('cascade no-op');
    this.name = 'CascadeNoOp';
  }
}

/**
 * Run one pricing-config.money closure with its D1 audit
 * descriptor. Operator identity for console ops (SUPERADMIN
 * purpose); system identity only for activateDue sweeps.
 */
export async function runPricingConfigMoney<T>(
  deps: PricingWriteDeps,
  identity: PricingConfigMoneyIdentity,
  audit:
    | PlatformAuditDescriptor
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    | ((result: any) => PlatformAuditDescriptor),
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  const ctx =
    'systemJob' in identity
      ? mintSystemContext({
          job: identity.systemJob,
          purpose: 'pricing-config.money' as PlatformPurpose,
          operationClass: 'money',
        })
      : mintOperatorContext({
          operatorId: identity.actor.id,
          role: identity.actor.role as PlatformRole,
          purpose: 'pricing-config.money' as PlatformPurpose,
          operationClass: 'money',
        });
  try {
    return await deps.platformDb!.withPlatform(ctx, fn, {
      audit: audit as
        | PlatformAuditDescriptor
        | ((result: T) => PlatformAuditDescriptor),
    });
  } catch (err) {
    if (err instanceof CascadeNoOp) return err.result as T;
    throw err;
  }
}

function wallTime(value: Date): string {
  return value.toISOString().replace('Z', '');
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/** Exact decimal text -> engine number, once, via bignumber. */
function decNumber(text: unknown): number {
  return new BigNumber(text as string).toNumber();
}

function decNumberOrNull(text: unknown): number | null {
  return text === null || text === undefined ? null : decNumber(text);
}

async function query<T extends Record<string, unknown>>(
  tx: PlatformTx,
  text: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  try {
    return await tx.query<T>(text, params);
  } catch (err) {
    if (err && typeof err === 'object') {
      const code = (err as { code?: unknown }).code;
      if (code === '23505' || code === '23503') {
        const constraint = (err as { constraint?: unknown }).constraint;
        const shaped = new Error(
          code === '23505'
            ? 'Unique constraint failed'
            : 'Foreign key constraint failed',
        ) as Error & { code: string; meta: { target?: string } };
        shaped.code = code === '23505' ? 'P2002' : 'P2003';
        shaped.meta =
          typeof constraint === 'string' ? { target: constraint } : {};
        throw shaped;
      }
    }
    throw err;
  }
}

const CONFIG_COLUMNS =
  'id, version, status, ' +
  '("effectiveFrom" AT TIME ZONE \'UTC\') AS "effectiveFrom", ' +
  '("effectiveTo" AT TIME ZONE \'UTC\') AS "effectiveTo", ' +
  '"changeReason", immediate, "emergencyReason", "selfApproved", ' +
  '"supersedesVersion", "createdById", "approvedById", ' +
  '"minimumMarginPct"::text AS "minimumMarginPct", ' +
  '"safetyBufferPct"::text AS "safetyBufferPct", ' +
  '"tierMarginPct"::text AS "tierMarginPct", ' +
  '"absoluteMarginFloorPct"::text AS "absoluteMarginFloorPct", ' +
  '"defaultOverageMode", ' +
  '"defaultSoftCeilingMultiple"::text AS "defaultSoftCeilingMultiple", ' +
  '"defaultHardCeilingMultiple"::text AS "defaultHardCeilingMultiple", ' +
  '"consistencyDivergencePct"::text AS "consistencyDivergencePct", ' +
  '"overrideDefaultExpiryDays", ' +
  '"paygIdleRatioAssumptionPct"::text AS "paygIdleRatioAssumptionPct", ' +
  '"paygDormancyDays", "configChangeGraceDays", "vatMode", ' +
  '"vatRatePct"::text AS "vatRatePct", ' +
  '"overheadBudgetBdt"::text AS "overheadBudgetBdt", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapConfigRow(row: Record<string, unknown>): CommercialConfigRow {
  const dec = (name: string) => new Prisma.Decimal(row[name] as string);
  const decOrNull = (name: string) =>
    row[name] === null || row[name] === undefined
      ? null
      : new Prisma.Decimal(row[name] as string);
  return {
    id: row.id as string,
    version: row.version as number,
    status: row.status as string,
    effectiveFrom: toDate(row.effectiveFrom),
    effectiveTo: toDateOrNull(row.effectiveTo),
    changeReason: row.changeReason as string | null,
    immediate: row.immediate as boolean,
    emergencyReason: row.emergencyReason as string | null,
    selfApproved: row.selfApproved as boolean,
    supersedesVersion: row.supersedesVersion as number | null,
    createdById: row.createdById as string | null,
    approvedById: row.approvedById as string | null,
    minimumMarginPct: dec('minimumMarginPct'),
    safetyBufferPct: dec('safetyBufferPct'),
    tierMarginPct: dec('tierMarginPct'),
    absoluteMarginFloorPct: dec('absoluteMarginFloorPct'),
    defaultOverageMode: row.defaultOverageMode as string,
    defaultSoftCeilingMultiple: dec('defaultSoftCeilingMultiple'),
    defaultHardCeilingMultiple: dec('defaultHardCeilingMultiple'),
    consistencyDivergencePct: dec('consistencyDivergencePct'),
    overrideDefaultExpiryDays: row.overrideDefaultExpiryDays as number,
    paygIdleRatioAssumptionPct: dec('paygIdleRatioAssumptionPct'),
    paygDormancyDays: row.paygDormancyDays as number,
    configChangeGraceDays: row.configChangeGraceDays as number,
    vatMode: row.vatMode as string,
    vatRatePct: decOrNull('vatRatePct'),
    overheadBudgetBdt: decOrNull('overheadBudgetBdt'),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Cascade input from a config row; decimals exact via bignumber. */
export function cascadeConfigInputFromRow(
  row: CommercialConfigRow,
): CascadeConfigInput {
  return {
    version: row.version,
    minimumMarginPct: decNumber(row.minimumMarginPct.toString()),
    safetyBufferPct: decNumber(row.safetyBufferPct.toString()),
    vatMode: row.vatMode as 'INCLUSIVE' | 'EXCLUSIVE',
    vatRatePct:
      row.vatRatePct === null
        ? null
        : decNumber(row.vatRatePct.toString()),
    configChangeGraceDays: row.configChangeGraceDays,
  };
}

/** ACTIVE SUPERADMIN count (two-person / single-admin guard). */
export async function countActiveSuperadminsSql(
  tx: PlatformTx,
): Promise<number> {
  const rows = await query(
    tx,
    'SELECT count(*)::int AS c FROM "PlatformUser" ' +
      'WHERE role = $1::"PlatformUserRole" ' +
      'AND status = $2::"PlatformUserStatus"',
    ['SUPERADMIN', 'ACTIVE'],
  );
  return rows[0].c as number;
}

/**
 * Config row locked FOR UPDATE: approve/activate/preview
 * serialize on the row, so a concurrent flip cannot interleave
 * between the guard read and the conditional update.
 */
export async function commercialConfigByIdForUpdate(
  tx: PlatformTx,
  id: string,
): Promise<CommercialConfigRow | null> {
  const rows = await query(
    tx,
    `SELECT ${CONFIG_COLUMNS} FROM "CommercialConfig" ` +
      'WHERE id = $1 LIMIT 1 FOR UPDATE',
    [id],
  );
  return rows.length > 0 ? mapConfigRow(rows[0]) : null;
}

/** Serialize activations (collect + supersede + flip) per tx. */
export async function lockCommercialActivation(
  tx: PlatformTx,
): Promise<void> {
  await query(
    tx,
    "SELECT pg_advisory_xact_lock(hashtext('ecomate:commercial-config-activate'))",
  );
}

export interface CascadeCollectedData {
  oldConfig: CascadeConfigInput | null;
  newConfig: CascadeConfigInput;
  rateCard: {
    version: number;
    source: string;
    entries: CascadeRateEntry[];
  };
  planVersions: CascadePlanVersion[];
  overrides: CascadeOverride[];
}

const LIVE_SUBSCRIPTION_STATUSES = ['TRIAL', 'ACTIVE', 'PAST_DUE'];

/**
 * collectCascadeData SQL leg: latest ACTIVE/SCHEDULED rate card
 * + entries, non-archived plan versions, live subscriber
 * counts, per_order_rate overrides, current ACTIVE config —
 * one tx snapshot (Prisma read them in parallel outside any
 * tx). Fail-closed when no rate card exists, same message.
 */
export async function collectCascadeDataSql(
  tx: PlatformTx,
  newConfig: CascadeConfigInput,
): Promise<CascadeCollectedData> {
  const cards = await query(
    tx,
    'SELECT id, version, source FROM "RateCard" ' +
      'WHERE status IN ($1::"RateCardStatus", $2::"RateCardStatus") ' +
      'ORDER BY "effectiveFrom" DESC, version DESC LIMIT 1',
    ['ACTIVE', 'SCHEDULED'],
  );
  if (cards.length === 0) {
    throw new BadRequestException(
      'No ACTIVE or SCHEDULED rate card exists — create a rate card before previewing or activating a config',
    );
  }
  const card = cards[0];
  const entryRows = await query(
    tx,
    'SELECT "meterKey", "unitCost"::text AS "unitCost", ' +
      '"mcSat"::text AS "mcSat", "bindingPool", "utilisationBand" ' +
      'FROM "RateCardEntry" WHERE "rateCardId" = $1 ' +
      'ORDER BY "createdAt" ASC, id ASC',
    [card.id],
  );
  const planRows = await query(
    tx,
    'SELECT pv.id, p.slug AS "planSlug", pv.version, ' +
      'pv.price::text AS price, pv.pricing ' +
      'FROM "PlanVersion" pv JOIN "Plan" p ON p.id = pv."planId" ' +
      'WHERE pv."archivedAt" IS NULL ' +
      'ORDER BY pv."planId" ASC, pv.version ASC',
  );
  const countRows = await query(
    tx,
    'SELECT "planVersionId", count(*)::int AS c FROM "Subscription" ' +
      'WHERE status IN ($1::"SubscriptionStatus", ' +
      '$2::"SubscriptionStatus", $3::"SubscriptionStatus") ' +
      'GROUP BY "planVersionId"',
    LIVE_SUBSCRIPTION_STATUSES,
  );
  const overrideRows = await query(
    tx,
    'SELECT o.id, o."tenantId", o.value::text AS value, o.note, ' +
      'pv.id AS "planVersionId", pv.pricing AS "planPricing", ' +
      'p.slug AS "planSlug" ' +
      'FROM "TenantPricingOverride" o ' +
      'JOIN "Tenant" t ON t.id = o."tenantId" ' +
      'LEFT JOIN "Subscription" s ON s."tenantId" = t.id ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'LEFT JOIN "Plan" p ON p.id = pv."planId" ' +
      'WHERE o.key = $1 ORDER BY o."createdAt" ASC, o.id ASC',
    ['per_order_rate'],
  );
  const activeRows = await query(
    tx,
    'SELECT version, "minimumMarginPct"::text AS "minimumMarginPct", ' +
      '"safetyBufferPct"::text AS "safetyBufferPct", "vatMode", ' +
      '"vatRatePct"::text AS "vatRatePct", "configChangeGraceDays" ' +
      'FROM "CommercialConfig" ' +
      'WHERE status = $1::"CommercialConfigStatus" ' +
      'ORDER BY version DESC LIMIT 1',
    ['ACTIVE'],
  );

  const counts = new Map(
    countRows.map((r) => [r.planVersionId as string, r.c as number]),
  );
  const overrides: CascadeOverride[] = [];
  for (const row of overrideRows) {
    if (!row.planVersionId) continue;
    let meterKey: string | null = null;
    try {
      meterKey =
        parsePricingDocument(row.planPricing).metering?.metric ?? null;
    } catch {
      meterKey = null;
    }
    if (!meterKey) continue;
    overrides.push({
      id: row.id as string,
      tenantId: row.tenantId as string,
      key: 'per_order_rate',
      valueBdt: decNumber(row.value),
      note: row.note as string | null,
      meterKey,
      planVersionId: row.planVersionId as string,
      planSlug: row.planSlug as string,
    });
  }

  const active = activeRows[0];
  return {
    oldConfig: active
      ? {
          version: active.version as number,
          minimumMarginPct: decNumber(active.minimumMarginPct),
          safetyBufferPct: decNumber(active.safetyBufferPct),
          vatMode: active.vatMode as 'INCLUSIVE' | 'EXCLUSIVE',
          vatRatePct: decNumberOrNull(active.vatRatePct),
          configChangeGraceDays: active.configChangeGraceDays as number,
        }
      : null,
    newConfig,
    rateCard: {
      version: card.version as number,
      source: card.source as string,
      entries: entryRows.map((e) => ({
        meterKey: e.meterKey as string,
        unitCostBdt: decNumber(e.unitCost),
        mcSatBdt: decNumberOrNull(e.mcSat),
        bindingPool: e.bindingPool as string | null,
        utilisationBand: e.utilisationBand as string | null,
        utilisationPct: null,
      })),
    },
    planVersions: planRows.map((pv) => ({
      id: pv.id as string,
      planSlug: pv.planSlug as string,
      version: pv.version as number,
      priceBdt: decNumber(pv.price),
      pricing: pv.pricing,
      subscriberCount: counts.get(pv.id as string) ?? 0,
    })),
    overrides,
  };
}

/** Latest PREVIEW report for a config (activation delta base). */
export async function latestPreviewReportSql(
  tx: PlatformTx,
  commercialConfigId: string,
): Promise<CascadeReport | null> {
  const rows = await query(
    tx,
    'SELECT report FROM "CommercialConfigCascadeRun" ' +
      'WHERE "commercialConfigId" = $1 ' +
      'AND "runType" = $2::"CascadeRunType" ' +
      'ORDER BY "createdAt" DESC, id DESC LIMIT 1',
    [commercialConfigId, 'PREVIEW'],
  );
  return rows.length > 0
    ? (rows[0].report as unknown as CascadeReport)
    : null;
}

/** Insert one cascade run row (PREVIEW or ACTIVATION). */
export async function insertCascadeRunSql(
  tx: PlatformTx,
  input: {
    commercialConfigId: string;
    commercialConfigVersion: number;
    runType: 'PREVIEW' | 'ACTIVATION';
    report: CascadeReport;
    triggeredById: string | null;
  },
): Promise<string> {
  const id = randomUUID();
  await query(
    tx,
    'INSERT INTO "CommercialConfigCascadeRun" (id, ' +
      '"commercialConfigId", "commercialConfigVersion", "runType", ' +
      'status, report, "frozenPlanVersionIds", "triggeredById", ' +
      '"createdAt") VALUES ($1, $2, $3, $4::"CascadeRunType", ' +
      '$5::"CascadeRunStatus", $6::jsonb, $7::text[], $8, ' +
      '$9::timestamp)',
    [
      id,
      input.commercialConfigId,
      input.commercialConfigVersion,
      input.runType,
      'COMPLETED',
      JSON.stringify(input.report),
      input.report.header.frozenPlanVersionIds,
      input.triggeredById,
      wallTime(new Date()),
    ],
  );
  return id;
}

/**
 * Conditional DRAFT -> SCHEDULED approve flip. Null = the row
 * left DRAFT concurrently (caller throws the same Conflict).
 */
export async function approveCommercialConfigSql(
  tx: PlatformTx,
  id: string,
  approverId: string,
  selfApproved: boolean,
  now: Date,
): Promise<CommercialConfigRow | null> {
  const rows = await query(
    tx,
    'UPDATE "CommercialConfig" SET ' +
      'status = $1::"CommercialConfigStatus", "approvedById" = $2, ' +
      '"selfApproved" = $3, "updatedAt" = $4::timestamp ' +
      'WHERE id = $5 AND status = $6::"CommercialConfigStatus" ' +
      `RETURNING ${CONFIG_COLUMNS}`,
    ['SCHEDULED', approverId, selfApproved, wallTime(now), id, 'DRAFT'],
  );
  return rows.length > 0 ? mapConfigRow(rows[0]) : null;
}

/**
 * Supersede every other ACTIVE config (effectiveTo = this
 * config's effectiveFrom, Prisma parity) and conditionally
 * activate this one from SCHEDULED, stamping supersedesVersion.
 * Null = no longer SCHEDULED; the caller throws Conflict and
 * the whole tx (supersede included) rolls back — never zero
 * ACTIVE configs. Call under lockCommercialActivation.
 */
export async function activateCommercialConfigSql(
  tx: PlatformTx,
  id: string,
  effectiveFrom: Date,
  now: Date,
): Promise<CommercialConfigRow | null> {
  const oldRows = await query(
    tx,
    'SELECT version FROM "CommercialConfig" ' +
      'WHERE status = $1::"CommercialConfigStatus" AND id <> $2 ' +
      'ORDER BY version DESC LIMIT 1',
    ['ACTIVE', id],
  );
  const supersedesVersion =
    oldRows.length > 0 ? (oldRows[0].version as number) : null;
  await query(
    tx,
    'UPDATE "CommercialConfig" SET ' +
      'status = $1::"CommercialConfigStatus", ' +
      '"effectiveTo" = $2::timestamp, "updatedAt" = $3::timestamp ' +
      'WHERE status = $4::"CommercialConfigStatus" AND id <> $5',
    ['SUPERSEDED', wallTime(effectiveFrom), wallTime(now), 'ACTIVE', id],
  );
  const rows = await query(
    tx,
    'UPDATE "CommercialConfig" SET ' +
      'status = $1::"CommercialConfigStatus", ' +
      '"supersedesVersion" = $2, "updatedAt" = $3::timestamp ' +
      'WHERE id = $4 AND status = $5::"CommercialConfigStatus" ' +
      `RETURNING ${CONFIG_COLUMNS}`,
    ['ACTIVE', supersedesVersion, wallTime(now), id, 'SCHEDULED'],
  );
  return rows.length > 0 ? mapConfigRow(rows[0]) : null;
}

/** Due SCHEDULED configs (activateDue guard list). */
export async function dueCommercialConfigsSql(
  tx: PlatformTx,
  now: Date,
): Promise<Array<{ id: string; version: number }>> {
  const rows = await query(
    tx,
    'SELECT id, version FROM "CommercialConfig" ' +
      'WHERE status = $1::"CommercialConfigStatus" ' +
      'AND "effectiveFrom" <= $2::timestamp ' +
      'ORDER BY "effectiveFrom" ASC, version ASC',
    ['SCHEDULED', wallTime(now)],
  );
  return rows.map((r) => ({
    id: r.id as string,
    version: r.version as number,
  }));
}

/** Due SCHEDULED rate cards (activateDue guard list). */
export async function dueRateCardsSql(
  tx: PlatformTx,
  now: Date,
): Promise<Array<{ id: string; version: number }>> {
  const rows = await query(
    tx,
    'SELECT id, version FROM "RateCard" ' +
      'WHERE status = $1::"RateCardStatus" ' +
      'AND "effectiveFrom" <= $2::timestamp ' +
      'ORDER BY "effectiveFrom" ASC, version ASC',
    ['SCHEDULED', wallTime(now)],
  );
  return rows.map((r) => ({
    id: r.id as string,
    version: r.version as number,
  }));
}
