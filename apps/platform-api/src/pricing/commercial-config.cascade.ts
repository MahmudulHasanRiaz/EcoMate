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
import {
  effectiveFloor,
  isThinHeadroom,
  validateBaseFee,
  validateRate,
  type FloorLeg,
  type FloorProof,
} from './floor-engine';
import { parsePricingDocument } from './pricing-document';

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
