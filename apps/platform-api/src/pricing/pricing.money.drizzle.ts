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
import type { PricingActor } from './pricing-reads';
import {
  parsePricingDocument,
  resolveVersionPricing,
  type PricingDocument,
} from './pricing-document';
import {
  resolveEffectivePricing,
  type ResolvedAddOn,
} from './pricing-engine';
import {
  addOnBySlug,
  insertAddOn,
  pricingWritesEnabled,
  type PricingWriteDeps,
} from './pricing.writes.drizzle';
import {
  effectiveAddOnPricing,
  type AddOnPricingOverridePatch,
  type StoredInterval,
} from './add-on-pricing-override';

/**
 * Drizzle/SQL-first money-adjacent write path for pricing
 * (platform P6-C; pricing.writes P5-C pattern, operationClass
 * 'money'). Pure parameterized SQL on a PlatformTx, whole
 * logical operation per tx (guard reads + conditional mutation
 * + response shape on the same handle), D1 audit descriptor
 * in-tx fail-closed. External effects (entitlement refresh
 * push) stay after commit in the services.
 *
 * Two closures, split by controller write roles (defence in
 * depth — a BILLING-capable purpose must never widen a
 * SUPERADMIN-only surface):
 * - `pricing.money` / purpose `pricing.money`
 *   (SUPERADMIN/BILLING, operationClass 'money'): add-on
 *   attach NEXT_PERIOD branch only (scheduled claim row, no
 *   invoice), add-on confirm, add-on detach (scheduled-cancel /
 *   immediate / next-period), purchase cancel (conditional
 *   invoice void + purchase cancel in one tx).
 * - `pricing-config.money` / purpose `pricing-config.money`
 *   (SUPERADMIN only, operationClass 'money'): rate-card
 *   publish-to-ACTIVE branch + activateDue (conditional
 *   supersede + activate in one tx).
 *
 * COORDINATOR INTEGRATION (shared files, not edited here):
 * register both closures + env pass-throughs OFF
 * (PLATFORM_DRIZZLE_CLOSURE_PRICING_MONEY +
 * PLATFORM_DRIZZLE_CLOSURE_PRICING_CONFIG_MONEY + both keys in
 * PLATFORM_DRIZZLE_CLOSURES in compose/.env.example/platform
 * .env.example/portainer) and purposes `pricing.money`
 * (SUPERADMIN/BILLING) / `pricing-config.money` (SUPERADMIN)
 * with default + allowlisted operationClass 'money' ONLY.
 * Pre-registration the flag check fails to Prisma (snapshot
 * guard) and the purpose mint throws. Golden rerun with the
 * real purposes is owed before any flag ON (DEC-27 soak).
 *
 * P8-C CONVERTED (whole-op, flag OFF): add-on attach IMMEDIATE
 * (claim + exact prorated invoice mint + open-credit/settle in
 * ONE tx — the Prisma claim/rollback-claim pair collapses into
 * tx rollback, so a failed mint leaves no claim and no orphan
 * invoice), purchase create (purchase + ONE_TIME invoice +
 * open-credit settle + effect claim/apply in one tx; Prisma ran
 * three steps and left a visible PENDING-no-invoice row on mint
 * failure — atomicity GAIN, Boss call at flip), ceiling
 * checkTenant DB legs (read snapshot leg, external usage fetch
 * OUTSIDE any tx, breach-audit + advisory-locked mid-cycle mint
 * write leg, mail post-commit), margin computeFleet/buildTrend
 * read legs, max-held reads + snapshot scan, resolveFor-
 * Subscription + fetchPeriodUsage emails-sent legs as tx forms
 * (their service wiring lives in pricing.service.ts, outside
 * this batch's edit scope — pinned until that file converts;
 * ceiling consumes the resolve tx form directly).
 *
 * Identity: operator ops keep runPricingMoney (SUPERADMIN/
 * BILLING). Ceiling/margin/max-held are job/mixed-caller legs
 * with no operator actor, so they mint SYSTEM identity on the
 * same pricing.money purpose (money opClass is the only class
 * the registry allows it). Pure-read legs throw the no-op
 * sentinel after collecting rows: the tx rolls back and no D1
 * audit row is written for a read. COORDINATOR/Boss call at
 * flip: registering a 'read' opClass (+ SUPPORT) for
 * pricing.money would let margin reads run read-only under the
 * operator instead of system+sentinel.
 *
 * Invoice minting replicates the InvoiceService.createInvoice
 * shape for these callers' lines (numbering, tax from the
 * stored PlatformSetting 'tax' row read in-tx — the row
 * SettingsService caches write-through; SQL reads it fresher,
 * divergence noted — open-credit conditional claim/split,
 * settle), as billing.money/email/sms did for their shapes.
 * Fork risk: coordinator extraction of one shared mint leg.
 * Money is exact bignumber, rounded ONCE HALF_UP at the named
 * point (prorated fee, line amount, tax, purchase amount);
 * number inputs enter via shortest round-trip decimal text.
 * Divergence pinned: price 10.95 x 7/30 days = 2.555 -> 2.56
 * exact, float round2 gave 2.55.
 *
 * P11-B CONVERTED: pricing.service resolve/fetch wiring (SYSTEM
 * read legs above; the tenant-backend usage fetch + its service
 * secret stay outside any tx, pinned external) and
 * convertFromFeature legs (scan+create+grandfather-attach in one
 * operator tx, feature-row flip in a second operator tx after the
 * plans cascade; plans.addVersion rides its own closures and
 * plans.applyVersion writes stay pinned in plans — the cascade is
 * never folded into the pricing tx).
 *
 * PINNED PRISMA: commercial-config approve/activate/activateDue/
 * previewCascade (batch B), quotes-accept remainder
 * (billing-owned), margin floorCheck (batch-B config/card service
 * legs), plans.applyVersion subscription/tenant writes.
 *
 * Race discipline (no negative/double state): every transition
 * is a conditional update with affected-count assertion —
 * attach claim is insert-unique or exact startedAt/endedAt
 * CAS, confirm requires confirmedAt IS NULL + trialGranted +
 * active window, detach is exact startedAt/endedAt CAS,
 * purchase cancel requires purchase PENDING and invoice OPEN
 * in the same tx (either guard losing rolls both back),
 * rate-card activation requires the expected from-status.
 * Money values are never recomputed here; the only decimal
 * surfaced (purchase amount) is read as text into
 * BigNumber, never Number().
 */

export const PRICING_MONEY_CLOSURE = 'pricing.money' as const;
export const PRICING_MONEY_PURPOSE = 'pricing.money' as const;
export const PRICING_CONFIG_MONEY_CLOSURE =
  'pricing-config.money' as const;
export const PRICING_CONFIG_MONEY_PURPOSE =
  'pricing-config.money' as const;

export function pricingMoneyEnabled(
  deps: PricingWriteDeps,
  closure: string,
): boolean {
  return pricingWritesEnabled(deps, closure);
}

/** Run one pricing money closure with its D1 audit descriptor. */
export function runPricingMoney<T>(
  deps: PricingWriteDeps,
  purpose: string,
  actor: PricingActor | undefined,
  audit:
    | PlatformAuditDescriptor
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    | ((result: any) => PlatformAuditDescriptor),
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  if (!actor?.id || !actor?.role) {
    throw new BadRequestException(
      'Operator identity with role is required for this write',
    );
  }
  const ctx = mintOperatorContext({
    operatorId: actor.id,
    role: actor.role as PlatformRole,
    purpose: purpose as PlatformPurpose,
    operationClass: 'money',
  });
  return deps.platformDb!.withPlatform(ctx, fn, {
    audit: audit as
      | PlatformAuditDescriptor
      | ((result: T) => PlatformAuditDescriptor),
  });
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

// ── Subscription add-on rows (attach-scheduled/confirm/detach) ──

export interface SubscriptionAddOnRow {
  id: string;
  subscriptionId: string;
  addOnId: string;
  startedAt: Date;
  endedAt: Date | null;
  trialGranted: boolean;
  quantity: number;
  confirmedAt: Date | null;
  priceOverride: BigNumber | null;
  intervalOverride: StoredInterval | null;
  intervalDaysOverride: number | null;
  meteringOverride: unknown;
}

const SUB_ADDON_RETURNING =
  'id, "subscriptionId", "addOnId", ' +
  '("startedAt" AT TIME ZONE \'UTC\') AS "startedAt", ' +
  '("endedAt" AT TIME ZONE \'UTC\') AS "endedAt", ' +
  '"trialGranted", quantity, ' +
  '("confirmedAt" AT TIME ZONE \'UTC\') AS "confirmedAt", ' +
  '"priceOverride"::text AS "priceOverride", "intervalOverride", ' +
  '"intervalDaysOverride", "meteringOverride"';

function mapSubAddOn(row: Record<string, unknown>): SubscriptionAddOnRow {
  return {
    id: row.id as string,
    subscriptionId: row.subscriptionId as string,
    addOnId: row.addOnId as string,
    startedAt: toDate(row.startedAt),
    endedAt: toDateOrNull(row.endedAt),
    trialGranted: row.trialGranted as boolean,
    quantity: row.quantity as number,
    confirmedAt: toDateOrNull(row.confirmedAt),
    priceOverride:
      row.priceOverride === null || row.priceOverride === undefined
        ? null
        : new BigNumber(row.priceOverride as string),
    intervalOverride:
      (row.intervalOverride as StoredInterval | null) ?? null,
    intervalDaysOverride:
      (row.intervalDaysOverride as number | null) ?? null,
    meteringOverride: row.meteringOverride ?? null,
  };
}

export interface AttachTenantGuard {
  id: string;
  slug: string;
  planFeatures: string[];
  unlockPurchases: Array<{ type: string; effect: unknown }>;
}

/** Tenant + plan features + applied unlocks (attach guard read). */
export async function attachTenantGuard(
  tx: PlatformTx,
  tenantId: string,
): Promise<AttachTenantGuard | null> {
  const rows = await query(
    tx,
    'SELECT t.id, t.slug, pv.features AS "planFeatures" ' +
      'FROM "Tenant" t LEFT JOIN "PlanVersion" pv ' +
      'ON pv.id = t."planVersionId" WHERE t.id = $1 LIMIT 1',
    [tenantId],
  );
  if (rows.length === 0) return null;
  const purchases = await query(
    tx,
    'SELECT type, effect FROM "TenantPurchase" ' +
      'WHERE "tenantId" = $1 AND status = $2::"PurchaseStatus" ' +
      'AND type = $3::"PurchaseType"',
    [tenantId, 'APPLIED', 'FEATURE_UNLOCK'],
  );
  return {
    id: rows[0].id as string,
    slug: rows[0].slug as string,
    planFeatures: (rows[0].planFeatures as string[] | null) ?? [],
    unlockPurchases: purchases.map((row) => ({
      type: row.type as string,
      effect: row.effect,
    })),
  };
}

export async function tenantSlugGuard(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ id: string; slug: string } | null> {
  const rows = await query(
    tx,
    'SELECT id, slug FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  return rows.length > 0
    ? { id: rows[0].id as string, slug: rows[0].slug as string }
    : null;
}

export async function addOnAttachGuard(
  tx: PlatformTx,
  addOnId: string,
): Promise<{ id: string; isActive: boolean; features: string[] } | null> {
  const rows = await query(
    tx,
    'SELECT id, "isActive", features FROM "AddOn" WHERE id = $1 LIMIT 1',
    [addOnId],
  );
  return rows.length > 0
    ? {
        id: rows[0].id as string,
        isActive: rows[0].isActive as boolean,
        features: (rows[0].features as string[] | null) ?? [],
      }
    : null;
}

export interface SubscriptionGuard {
  id: string;
  status: string;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  addOns: Array<{
    addOnId: string;
    startedAt: Date;
    endedAt: Date | null;
    features: string[];
  }>;
}

export async function subscriptionGuard(
  tx: PlatformTx,
  tenantId: string,
): Promise<SubscriptionGuard | null> {
  const rows = await query(
    tx,
    'SELECT id, status, ' +
      '("currentPeriodStart" AT TIME ZONE \'UTC\') AS "currentPeriodStart", ' +
      '("currentPeriodEnd" AT TIME ZONE \'UTC\') AS "currentPeriodEnd" ' +
      'FROM "Subscription" WHERE "tenantId" = $1 LIMIT 1',
    [tenantId],
  );
  if (rows.length === 0) return null;
  const addOns = await query(
    tx,
    'SELECT sa."addOnId", ' +
      '(sa."startedAt" AT TIME ZONE \'UTC\') AS "startedAt", ' +
      '(sa."endedAt" AT TIME ZONE \'UTC\') AS "endedAt", ' +
      'a.features FROM "SubscriptionAddOn" sa ' +
      'JOIN "AddOn" a ON a.id = sa."addOnId" ' +
      'WHERE sa."subscriptionId" = $1',
    [rows[0].id],
  );
  return {
    id: rows[0].id as string,
    status: rows[0].status as string,
    currentPeriodStart: toDate(rows[0].currentPeriodStart),
    currentPeriodEnd: toDate(rows[0].currentPeriodEnd),
    addOns: addOns.map((row) => ({
      addOnId: row.addOnId as string,
      startedAt: toDate(row.startedAt),
      endedAt: toDateOrNull(row.endedAt),
      features: (row.features as string[] | null) ?? [],
    })),
  };
}

export async function subscriptionAddOnByKey(
  tx: PlatformTx,
  subscriptionId: string,
  addOnId: string,
): Promise<SubscriptionAddOnRow | null> {
  const rows = await query(
    tx,
    `SELECT ${SUB_ADDON_RETURNING} FROM "SubscriptionAddOn" ` +
      'WHERE "subscriptionId" = $1 AND "addOnId" = $2 LIMIT 1',
    [subscriptionId, addOnId],
  );
  return rows.length > 0 ? mapSubAddOn(rows[0]) : null;
}

/**
 * Claim the (subscription, add-on) row for a scheduled attach.
 * Insert-unique or exact startedAt/endedAt CAS; null = lost the
 * race (caller throws the same 409 as its pre-check). Trial-
 * granted re-attach confirms in the same conditional update,
 * exactly like the Prisma claimAttachRow.
 */
export async function claimSubscriptionAddOn(
  tx: PlatformTx,
  existing: SubscriptionAddOnRow | null,
  subscriptionId: string,
  addOnId: string,
  startedAt: Date,
  now: Date,
): Promise<SubscriptionAddOnRow | null> {
  if (!existing) {
    // ON CONFLICT DO NOTHING, never catch-23505-and-continue:
    // a caught unique violation aborts the tx (25P02) and the
    // D1 audit insert would then fail the whole operation.
    const rows = await query(
      tx,
      'INSERT INTO "SubscriptionAddOn" (id, "subscriptionId", ' +
        '"addOnId", "startedAt", "endedAt", "trialGranted", ' +
        'quantity, "confirmedAt") VALUES ($1, $2, $3, ' +
        '$4::timestamp, NULL, false, 1, NULL) ' +
        'ON CONFLICT ("subscriptionId", "addOnId") DO NOTHING ' +
        `RETURNING ${SUB_ADDON_RETURNING}`,
      [randomUUID(), subscriptionId, addOnId, wallTime(startedAt)],
    );
    return rows.length > 0 ? mapSubAddOn(rows[0]) : null;
  }
  const confirmTrial = existing.trialGranted && !existing.confirmedAt;
  const params: unknown[] = [wallTime(startedAt)];
  let confirmSet = '';
  if (confirmTrial) {
    params.push(wallTime(now));
    confirmSet = `, "confirmedAt" = $${params.length}::timestamp`;
  }
  params.push(existing.id);
  const idParam = params.length;
  params.push(wallTime(existing.startedAt));
  const startedParam = params.length;
  let endedGuard = '"endedAt" IS NULL';
  if (existing.endedAt !== null) {
    params.push(wallTime(existing.endedAt));
    endedGuard = `"endedAt" = $${params.length}::timestamp`;
  }
  const rows = await query(
    tx,
    'UPDATE "SubscriptionAddOn" SET "startedAt" = $1::timestamp, ' +
      '"endedAt" = NULL, "priceOverride" = NULL, ' +
      '"intervalOverride" = NULL, "intervalDaysOverride" = NULL, ' +
      '"meteringOverride" = NULL' +
      confirmSet +
      ` WHERE id = $${idParam} AND "startedAt" = $${startedParam}::timestamp AND ` +
      endedGuard +
      ` RETURNING ${SUB_ADDON_RETURNING}`,
    params,
  );
  return rows.length > 0 ? mapSubAddOn(rows[0]) : null;
}

/**
 * Confirm a trial-granted row: conditional on still-unconfirmed
 * + trialGranted + active window at `now`. Null = guard lost.
 */
/** Row + catalog pricing for the tenant pricing-override PATCH. */
export interface SubscriptionAddOnPricingRow {
  row: SubscriptionAddOnRow;
  catalog: {
    price: string;
    interval: StoredInterval;
    intervalDays: number | null;
    metering: unknown;
  };
}

export async function subscriptionAddOnPricingByKey(
  tx: PlatformTx,
  subscriptionId: string,
  addOnId: string,
): Promise<SubscriptionAddOnPricingRow | null> {
  const rows = await query(
    tx,
    'SELECT sa.id, sa."subscriptionId", sa."addOnId", ' +
      '(sa."startedAt" AT TIME ZONE \'UTC\') AS "startedAt", ' +
      '(sa."endedAt" AT TIME ZONE \'UTC\') AS "endedAt", ' +
      'sa."trialGranted", sa.quantity, ' +
      '(sa."confirmedAt" AT TIME ZONE \'UTC\') AS "confirmedAt", ' +
      'sa."priceOverride"::text AS "priceOverride", ' +
      'sa."intervalOverride", sa."intervalDaysOverride", ' +
      'sa."meteringOverride", a.price::text AS "catalogPrice", ' +
      'a.interval AS "catalogInterval", ' +
      'a."intervalDays" AS "catalogIntervalDays", ' +
      'a.metering AS "catalogMetering" ' +
      'FROM "SubscriptionAddOn" sa JOIN "AddOn" a ON a.id = sa."addOnId" ' +
      'WHERE sa."subscriptionId" = $1 AND sa."addOnId" = $2 LIMIT 1',
    [subscriptionId, addOnId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    row: mapSubAddOn(row),
    catalog: {
      price: row.catalogPrice as string,
      interval: row.catalogInterval as StoredInterval,
      intervalDays: (row.catalogIntervalDays as number | null) ?? null,
      metering: row.catalogMetering ?? null,
    },
  };
}

/**
 * Apply a normalised pricing-override patch. Column names come
 * from the fixed whitelist below (never caller input); every
 * value is a bound parameter, decimals/enum/json cast explicitly.
 * Guard: row must still be attached or scheduled at `now`
 * (endedAt null or in the future) — a concurrently detached row
 * returns null and the caller 404s instead of pricing a dead row.
 */
export async function updateSubscriptionAddOnPricing(
  tx: PlatformTx,
  id: string,
  patch: AddOnPricingOverridePatch,
  now: Date,
): Promise<SubscriptionAddOnRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const bind = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (patch.priceOverride !== undefined) {
    sets.push(
      `"priceOverride" = ${bind(
        patch.priceOverride === null ? null : String(patch.priceOverride),
      )}::numeric`,
    );
  }
  if (patch.intervalOverride !== undefined) {
    sets.push(
      `"intervalOverride" = ${bind(patch.intervalOverride)}::"BillingInterval"`,
    );
  }
  if (patch.intervalDaysOverride !== undefined) {
    sets.push(
      `"intervalDaysOverride" = ${bind(patch.intervalDaysOverride)}::int`,
    );
  }
  if (patch.meteringOverride !== undefined) {
    sets.push(
      `"meteringOverride" = ${bind(
        patch.meteringOverride === null
          ? null
          : JSON.stringify(patch.meteringOverride),
      )}::jsonb`,
    );
  }
  if (sets.length === 0) return null;
  const idParam = bind(id);
  const nowParam = bind(wallTime(now));
  const rows = await query(
    tx,
    `UPDATE "SubscriptionAddOn" SET ${sets.join(', ')} ` +
      `WHERE id = ${idParam} AND ("endedAt" IS NULL OR "endedAt" > ${nowParam}::timestamp) ` +
      `RETURNING ${SUB_ADDON_RETURNING}`,
    params,
  );
  return rows.length > 0 ? mapSubAddOn(rows[0]) : null;
}

export async function confirmSubscriptionAddOn(
  tx: PlatformTx,
  id: string,
  now: Date,
): Promise<SubscriptionAddOnRow | null> {
  const rows = await query(
    tx,
    'UPDATE "SubscriptionAddOn" SET "confirmedAt" = $1::timestamp ' +
      'WHERE id = $2 AND "trialGranted" = true ' +
      'AND "confirmedAt" IS NULL AND "startedAt" <= $1::timestamp ' +
      'AND ("endedAt" IS NULL OR "endedAt" > $1::timestamp) ' +
      `RETURNING ${SUB_ADDON_RETURNING}`,
    [wallTime(now), id],
  );
  return rows.length > 0 ? mapSubAddOn(rows[0]) : null;
}

/** Detach via exact startedAt/endedAt CAS; null = guard lost. */
export async function detachSubscriptionAddOn(
  tx: PlatformTx,
  existing: SubscriptionAddOnRow,
  endedAt: Date,
): Promise<SubscriptionAddOnRow | null> {
  const rows = await query(
    tx,
    'UPDATE "SubscriptionAddOn" SET "endedAt" = $1::timestamp ' +
      'WHERE id = $2 AND "startedAt" = $3::timestamp AND ' +
      (existing.endedAt === null
        ? '"endedAt" IS NULL'
        : '"endedAt" = $4::timestamp') +
      ` RETURNING ${SUB_ADDON_RETURNING}`,
    [
      wallTime(endedAt),
      existing.id,
      wallTime(existing.startedAt),
      ...(existing.endedAt ? [wallTime(existing.endedAt)] : []),
    ],
  );
  return rows.length > 0 ? mapSubAddOn(rows[0]) : null;
}

// ── Purchase cancel (conditional void + cancel, one tx) ────────

export interface TenantPurchaseRow {
  id: string;
  tenantId: string;
  subscriptionId: string | null;
  type: string;
  feeKey: string;
  label: string;
  amount: BigNumber;
  currency: string;
  effect: unknown;
  status: string;
  invoiceId: string | null;
  createdBy: string | null;
  appliedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const PURCHASE_RETURNING =
  'id, "tenantId", "subscriptionId", type, "feeKey", label, ' +
  'amount::text AS amount, currency, effect, status, "invoiceId", ' +
  '"createdBy", ("appliedAt" AT TIME ZONE \'UTC\') AS "appliedAt", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapPurchase(row: Record<string, unknown>): TenantPurchaseRow {
  return {
    id: row.id as string,
    tenantId: row.tenantId as string,
    subscriptionId: row.subscriptionId as string | null,
    type: row.type as string,
    feeKey: row.feeKey as string,
    label: row.label as string,
    amount: new BigNumber(row.amount as string),
    currency: row.currency as string,
    effect: row.effect,
    status: row.status as string,
    invoiceId: row.invoiceId as string | null,
    createdBy: row.createdBy as string | null,
    appliedAt: toDateOrNull(row.appliedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export async function purchaseWithInvoice(
  tx: PlatformTx,
  purchaseId: string,
): Promise<{
  purchase: TenantPurchaseRow;
  invoice: { id: string; status: string; number: string } | null;
} | null> {
  const rows = await query(
    tx,
    `SELECT ${PURCHASE_RETURNING} FROM "TenantPurchase" WHERE id = $1 LIMIT 1`,
    [purchaseId],
  );
  if (rows.length === 0) return null;
  const purchase = mapPurchase(rows[0]);
  let invoice: { id: string; status: string; number: string } | null =
    null;
  if (purchase.invoiceId) {
    const inv = await query(
      tx,
      'SELECT id, status, number FROM "Invoice" WHERE id = $1 LIMIT 1',
      [purchase.invoiceId],
    );
    if (inv.length > 0) {
      invoice = {
        id: inv[0].id as string,
        status: inv[0].status as string,
        number: inv[0].number as string,
      };
    }
  }
  return { purchase, invoice };
}

/**
 * Void the OPEN invoice and cancel the PENDING purchase in the
 * caller's tx. Both updates are status-conditional; either
 * losing returns null and the caller throws Conflict, rolling
 * the whole tx back (never a voided invoice with a live
 * purchase, never a cancelled purchase with a payable invoice).
 * Invoice updatedAt is bumped like Prisma @updatedAt.
 */
export async function cancelPurchaseRows(
  tx: PlatformTx,
  purchaseId: string,
  invoiceId: string | null,
  now: Date,
): Promise<TenantPurchaseRow | null> {
  if (invoiceId) {
    const voided = await query(
      tx,
      'UPDATE "Invoice" SET status = $1::"InvoiceStatus", ' +
        '"updatedAt" = $2::timestamp ' +
        'WHERE id = $3 AND status = $4::"InvoiceStatus" RETURNING id',
      ['VOID', wallTime(now), invoiceId, 'OPEN'],
    );
    if (voided.length === 0) return null;
  }
  const rows = await query(
    tx,
    'UPDATE "TenantPurchase" SET status = $1::"PurchaseStatus", ' +
      '"updatedAt" = $2::timestamp ' +
      'WHERE id = $3 AND status = $4::"PurchaseStatus" ' +
      `RETURNING ${PURCHASE_RETURNING}`,
    ['CANCELLED', wallTime(now), purchaseId, 'PENDING'],
  );
  return rows.length > 0 ? mapPurchase(rows[0]) : null;
}

// ── Rate-card activation (supersede + activate, one tx) ────────

export interface RateCardActivation {
  id: string;
  version: number;
  status: string;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  source: string;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const CARD_RETURNING =
  'id, version, status, ' +
  '("effectiveFrom" AT TIME ZONE \'UTC\') AS "effectiveFrom", ' +
  '("effectiveTo" AT TIME ZONE \'UTC\') AS "effectiveTo", ' +
  'source, "createdById", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapCard(row: Record<string, unknown>): RateCardActivation {
  return {
    id: row.id as string,
    version: row.version as number,
    status: row.status as string,
    effectiveFrom: toDate(row.effectiveFrom),
    effectiveTo: toDateOrNull(row.effectiveTo),
    source: row.source as string,
    createdById: row.createdById as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/**
 * Activate one card from its expected status, superseding every
 * other ACTIVE card (effectiveTo = this card's effectiveFrom,
 * Prisma parity). The conditional activate runs FIRST so a lost
 * race supersedes nothing; the supersede then cannot strand the
 * platform with zero ACTIVE cards inside this tx. Null = the
 * card was no longer in `fromStatus`.
 */
export async function activateRateCard(
  tx: PlatformTx,
  cardId: string,
  fromStatus: string,
  effectiveFrom: Date,
  now: Date,
): Promise<RateCardActivation | null> {
  const rows = await query(
    tx,
    'UPDATE "RateCard" SET status = $1::"RateCardStatus", ' +
      '"updatedAt" = $2::timestamp ' +
      'WHERE id = $3 AND status = $4::"RateCardStatus" ' +
      `RETURNING ${CARD_RETURNING}`,
    ['ACTIVE', wallTime(now), cardId, fromStatus],
  );
  if (rows.length === 0) return null;
  await query(
    tx,
    'UPDATE "RateCard" SET status = $1::"RateCardStatus", ' +
      '"effectiveTo" = $2::timestamp, "updatedAt" = $3::timestamp ' +
      'WHERE status = $4::"RateCardStatus" AND id <> $5',
    [
      'SUPERSEDED',
      wallTime(effectiveFrom),
      wallTime(now),
      'ACTIVE',
      cardId,
    ],
  );
  return mapCard(rows[0]);
}

// ── P8-C: exact money + system/read legs ───────────────────────

const BN = BigNumber.clone({ DECIMAL_PLACES: 50 });

/** Exact 2dp text, rounded once HALF_UP (DEC-13). */
export function pricingMoneyText(value: BigNumber.Value): string {
  return BN(value).decimalPlaces(2, BigNumber.ROUND_HALF_UP).toFixed(2);
}

/** Number input via shortest round-trip decimal text (never float math). */
export function pricingMoneyTextFromNumber(value: number): string {
  return pricingMoneyText(String(value));
}

/**
 * No-op sentinel for pure-read legs on the money purpose: throw
 * after collecting rows so the tx rolls back and no D1 audit row
 * is written for a read (P7 pattern).
 */
export class PricingMoneyNoOp<T> extends Error {
  constructor(readonly result: T) {
    super('pricing.money read leg (no-op rollback)');
  }
}

/**
 * Run one pricing.money leg under SYSTEM identity (ceiling /
 * margin / max-held job + mixed-caller legs). `audit: null` =
 * pure-read leg: the closure result is returned via sentinel
 * rollback, no audit row. A descriptor = D1 in-tx fail-closed.
 */
export async function runPricingMoneySystem<T>(
  deps: PricingWriteDeps,
  job: string,
  audit:
    | PlatformAuditDescriptor
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    | ((result: any) => PlatformAuditDescriptor)
    | null,
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  const ctx = mintSystemContext({
    job,
    purpose: PRICING_MONEY_PURPOSE,
    operationClass: 'money',
  });
  try {
    return await deps.platformDb!.withPlatform(
      ctx,
      async (tx) => {
        const result = await fn(tx);
        if (audit === null) throw new PricingMoneyNoOp(result);
        return result;
      },
      audit === null
        ? { audit: { action: 'pricing.read-leg', entity: 'Pricing', entityId: null } }
        : { audit: audit as PlatformAuditDescriptor | ((result: T) => PlatformAuditDescriptor) },
    );
  } catch (err) {
    if (err instanceof PricingMoneyNoOp) return err.result as T;
    throw err;
  }
}

/**
 * Pure-read leg under OPERATOR identity on the money purpose
 * (convertFromFeature dry-run): sentinel rollback, no audit row.
 * Only call when pricingMoneyEnabled(deps, PRICING_MONEY_CLOSURE).
 */
export async function runPricingMoneyOperatorRead<T>(
  deps: PricingWriteDeps,
  actor: PricingActor | undefined,
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  if (!actor?.id || !actor?.role) {
    throw new BadRequestException(
      'Operator identity with role is required for this write',
    );
  }
  const ctx = mintOperatorContext({
    operatorId: actor.id,
    role: actor.role as PlatformRole,
    purpose: PRICING_MONEY_PURPOSE,
    operationClass: 'money',
  });
  try {
    return await deps.platformDb!.withPlatform(
      ctx,
      async (tx) => {
        const result = await fn(tx);
        throw new PricingMoneyNoOp(result);
      },
      {
        audit: {
          action: 'pricing.read-leg',
          entity: 'Pricing',
          entityId: null,
        },
      },
    );
  } catch (err) {
    if (err instanceof PricingMoneyNoOp) return err.result as T;
    throw err;
  }
}

// ── Invoice mint (InvoiceService.createInvoice shape, in-tx) ───

export interface MintInvoiceLine {
  description: string;
  quantity: number;
  /** Exact unit price text (2dp after rounding once here). */
  unitPriceText: string;
}

export interface MintedInvoice {
  id: string;
  tenantId: string;
  subscriptionId: string | null;
  number: string;
  status: string;
  kind: string;
  subtotal: BigNumber;
  discount: BigNumber;
  tax: BigNumber;
  total: BigNumber;
  currency: string;
  dueAt: Date;
  paidAt: Date | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  notes: string | null;
  metadata: unknown;
  createdAt: Date;
  updatedAt: Date;
  lines: Array<{
    id: string;
    invoiceId: string;
    description: string;
    quantity: number;
    unitPrice: BigNumber;
    amount: BigNumber;
  }>;
  paidAmount: number;
  creditAmount: number;
  remaining: number;
}

const INVOICE_RETURNING =
  'id, "tenantId", "subscriptionId", number, status, kind, ' +
  'subtotal::text AS subtotal, discount::text AS discount, ' +
  'tax::text AS tax, total::text AS total, currency, ' +
  '("dueAt" AT TIME ZONE \'UTC\') AS "dueAt", ' +
  '("paidAt" AT TIME ZONE \'UTC\') AS "paidAt", ' +
  '("periodStart" AT TIME ZONE \'UTC\') AS "periodStart", ' +
  '("periodEnd" AT TIME ZONE \'UTC\') AS "periodEnd", ' +
  'notes, metadata, ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapInvoice(row: Record<string, unknown>): Omit<MintedInvoice, 'lines' | 'paidAmount' | 'creditAmount' | 'remaining'> {
  return {
    id: row.id as string,
    tenantId: row.tenantId as string,
    subscriptionId: row.subscriptionId as string | null,
    number: row.number as string,
    status: row.status as string,
    kind: row.kind as string,
    subtotal: new BigNumber(row.subtotal as string),
    discount: new BigNumber(row.discount as string),
    tax: new BigNumber(row.tax as string),
    total: new BigNumber(row.total as string),
    currency: row.currency as string,
    dueAt: toDate(row.dueAt),
    paidAt: toDateOrNull(row.paidAt),
    periodStart: toDateOrNull(row.periodStart),
    periodEnd: toDateOrNull(row.periodEnd),
    notes: row.notes as string | null,
    metadata: row.metadata,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** Stored tax settings (PlatformSetting 'tax'), SettingsService load shape. */
async function taxSettingsRow(
  tx: PlatformTx,
): Promise<{ ratePercentText: string; inclusive: boolean }> {
  const rows = await query(
    tx,
    'SELECT value FROM "PlatformSetting" WHERE key = $1 LIMIT 1',
    ['tax'],
  );
  const value = rows[0]?.value as
    | { ratePercent?: unknown; inclusive?: unknown }
    | null
    | undefined;
  const rate =
    value && typeof value.ratePercent === 'number' &&
    Number.isFinite(value.ratePercent)
      ? String(value.ratePercent)
      : '0';
  return { ratePercentText: rate, inclusive: value?.inclusive === true };
}

async function nextInvoiceNumberRow(
  tx: PlatformTx,
  now: Date,
): Promise<string> {
  const prefix = `INV-${String(now.getFullYear()).slice(2)}${String(
    now.getMonth() + 1,
  ).padStart(2, '0')}-`;
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const counted = await query(
    tx,
    'SELECT count(*)::text AS count FROM "Invoice" ' +
      'WHERE "createdAt" >= $1::timestamp AND "createdAt" < $2::timestamp',
    [wallTime(monthStart), wallTime(monthEnd)],
  );
  const count = Number(counted[0].count as string);
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = `${prefix}${String(count + 1 + attempt).padStart(4, '0')}`;
    const existing = await query(
      tx,
      'SELECT id FROM "Invoice" WHERE number = $1 LIMIT 1',
      [candidate],
    );
    if (existing.length === 0) return candidate;
  }
  return `${prefix}${Date.now().toString().slice(-6)}`;
}

async function invoiceBalanceText(
  tx: PlatformTx,
  invoiceId: string,
): Promise<{ totalText: string; paidText: string; creditText: string; remainingText: string; status: string }> {
  const rows = await query(
    tx,
    'SELECT i.total::text AS total, i.status, ' +
      'COALESCE((SELECT sum(amount) FROM "Payment" WHERE "invoiceId" = i.id), 0)::text AS paid, ' +
      'COALESCE((SELECT sum(amount) FROM "CreditNote" WHERE "appliedInvoiceId" = i.id), 0)::text AS credit ' +
      'FROM "Invoice" i WHERE i.id = $1 LIMIT 1',
    [invoiceId],
  );
  const total = BN(rows[0].total as string);
  const paid = BN(rows[0].paid as string);
  const credit = BN(rows[0].credit as string);
  const remaining = BigNumber.maximum(0, total.minus(paid).minus(credit));
  return {
    totalText: pricingMoneyText(total),
    paidText: pricingMoneyText(paid),
    creditText: pricingMoneyText(credit),
    remainingText: pricingMoneyText(remaining),
    status: rows[0].status as string,
  };
}

/** Open-credit spend: conditional claim per note, split excess (exact). */
async function applyOpenCreditRow(
  tx: PlatformTx,
  tenantId: string,
  invoiceId: string,
  invoiceNumber: string,
): Promise<void> {
  const balance = await invoiceBalanceText(tx, invoiceId);
  let remaining = BN(balance.remainingText);
  if (remaining.isLessThanOrEqualTo(0)) return;
  const notes = await query(
    tx,
    'SELECT id, amount::text AS amount, currency FROM "CreditNote" ' +
      'WHERE "tenantId" = $1 AND "appliedInvoiceId" IS NULL ' +
      'ORDER BY "createdAt" ASC, id ASC',
    [tenantId],
  );
  for (const note of notes) {
    if (remaining.isLessThanOrEqualTo(0)) break;
    const claimed = await query(
      tx,
      'UPDATE "CreditNote" SET "appliedInvoiceId" = $1 ' +
        'WHERE id = $2 AND "appliedInvoiceId" IS NULL RETURNING id',
      [invoiceId, note.id],
    );
    if (claimed.length === 0) continue;
    const amount = BN(note.amount as string);
    if (amount.isGreaterThan(remaining)) {
      const excess = pricingMoneyText(amount.minus(remaining));
      await query(
        tx,
        'INSERT INTO "CreditNote" (id, "tenantId", amount, currency, ' +
          'reason, "appliedInvoiceId", "createdAt") VALUES ' +
          '($1, $2, $3::numeric, $4, $5, NULL, $6::timestamp) RETURNING id',
        [
          randomUUID(),
          tenantId,
          excess,
          note.currency as string,
          `Credit remainder from invoice ${invoiceNumber}`,
          wallTime(new Date()),
        ],
      );
      remaining = BN(0);
    } else {
      remaining = remaining.minus(amount);
    }
  }
}

/**
 * Mint one invoice in the caller's tx: numbering + invoice +
 * lines + open-credit spend/split + settle (OPEN + remaining 0
 * -> PAID conditional). Discount/non-taxable are 0 for every
 * P8-C caller (attach proration, purchase, ceiling mid-cycle),
 * exactly as their Prisma createInvoice calls passed them.
 */
export async function mintInvoiceRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    subscriptionId?: string | null;
    lines: MintInvoiceLine[];
    kind: string;
    metadata: Record<string, unknown>;
    notes: string | null;
    periodStart?: Date | null;
    periodEnd?: Date | null;
    dueAt?: Date;
    now: Date;
  },
): Promise<MintedInvoice> {
  if (!input.lines.length) {
    throw new BadRequestException('An invoice needs at least one line');
  }
  const lines = input.lines.map((line) => {
    const quantity = Math.max(1, Math.floor(line.quantity ?? 1));
    const unitPriceText = pricingMoneyText(line.unitPriceText);
    if (BN(unitPriceText).isLessThan(0)) {
      throw new BadRequestException('Line prices cannot be negative');
    }
    return {
      description: line.description.trim(),
      quantity,
      unitPriceText,
      amountText: pricingMoneyText(BN(unitPriceText).times(quantity)),
    };
  });
  const subtotal = lines.reduce(
    (sum, line) => sum.plus(line.amountText),
    BN(0),
  );
  const taxSettings = await taxSettingsRow(tx);
  const taxText = taxSettings.inclusive
    ? '0.00'
    : pricingMoneyText(
        subtotal.times(taxSettings.ratePercentText).dividedBy(100),
      );
  const totalText = pricingMoneyText(subtotal.plus(taxText));
  if (BN(totalText).isLessThan(0)) {
    throw new BadRequestException('Invoice total cannot be negative');
  }
  const dueAt =
    input.dueAt ?? new Date(input.now.getTime() + 7 * 86_400_000);
  const number = await nextInvoiceNumberRow(tx, input.now);
  const invoiceId = randomUUID();
  const rows = await query(
    tx,
    'INSERT INTO "Invoice" (id, "tenantId", "subscriptionId", number, ' +
      'status, subtotal, discount, tax, total, currency, "dueAt", ' +
      '"paidAt", "periodStart", "periodEnd", notes, kind, metadata, ' +
      '"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, ' +
      '$5::"InvoiceStatus", $6::numeric, 0, $7::numeric, $8::numeric, ' +
      '$9, $10::timestamp, NULL, $11::timestamp, $12::timestamp, $13, ' +
      '$14::"InvoiceKind", $15::jsonb, $16::timestamp, $16::timestamp) ' +
      `RETURNING ${INVOICE_RETURNING}`,
    [
      invoiceId,
      input.tenantId,
      input.subscriptionId ?? null,
      number,
      'OPEN',
      pricingMoneyText(subtotal),
      taxText,
      totalText,
      'BDT',
      wallTime(dueAt),
      input.periodStart ? wallTime(input.periodStart) : null,
      input.periodEnd ? wallTime(input.periodEnd) : null,
      input.notes,
      input.kind,
      JSON.stringify(input.metadata),
      wallTime(input.now),
    ],
  );
  const invoice = mapInvoice(rows[0]);
  const mintedLines: MintedInvoice['lines'] = [];
  for (const line of lines) {
    const lineRows = await query(
      tx,
      'INSERT INTO "InvoiceLine" (id, "invoiceId", description, ' +
        'quantity, "unitPrice", amount) VALUES ' +
        '($1, $2, $3, $4, $5::numeric, $6::numeric) ' +
        'RETURNING id, "invoiceId", description, quantity, ' +
        '"unitPrice"::text AS "unitPrice", amount::text AS amount',
      [
        randomUUID(),
        invoiceId,
        line.description,
        line.quantity,
        line.unitPriceText,
        line.amountText,
      ],
    );
    mintedLines.push({
      id: lineRows[0].id as string,
      invoiceId,
      description: lineRows[0].description as string,
      quantity: lineRows[0].quantity as number,
      unitPrice: new BigNumber(lineRows[0].unitPrice as string),
      amount: new BigNumber(lineRows[0].amount as string),
    });
  }
  if (BN(totalText).isGreaterThan(0)) {
    await applyOpenCreditRow(tx, input.tenantId, invoiceId, number);
  }
  const balance = await invoiceBalanceText(tx, invoiceId);
  let status = balance.status;
  let paidAt = invoice.paidAt;
  if (status === 'OPEN' && BN(balance.remainingText).isLessThanOrEqualTo(0)) {
    const settled = await query(
      tx,
      'UPDATE "Invoice" SET status = $1::"InvoiceStatus", ' +
        '"paidAt" = $2::timestamp, "updatedAt" = $2::timestamp ' +
        'WHERE id = $3 AND status = $4::"InvoiceStatus" RETURNING id',
      ['PAID', wallTime(input.now), invoiceId, 'OPEN'],
    );
    if (settled.length > 0) {
      status = 'PAID';
      paidAt = input.now;
    } else {
      status = (await invoiceBalanceText(tx, invoiceId)).status;
    }
  }
  return {
    ...invoice,
    status,
    paidAt,
    lines: mintedLines,
    paidAmount: Number(balance.paidText),
    creditAmount: Number(balance.creditText),
    remaining: Number(balance.remainingText),
  };
}

// ── Attach-immediate guard (full add-on row) ───────────────────

export interface AddOnAttachFullGuard {
  id: string;
  name: string;
  isActive: boolean;
  features: string[];
  priceText: string;
  interval: string;
  intervalDays: number | null;
}

export async function addOnAttachFullGuard(
  tx: PlatformTx,
  addOnId: string,
): Promise<AddOnAttachFullGuard | null> {
  const rows = await query(
    tx,
    'SELECT id, name, "isActive", features, price::text AS price, ' +
      'interval, "intervalDays" FROM "AddOn" WHERE id = $1 LIMIT 1',
    [addOnId],
  );
  if (rows.length === 0) return null;
  return {
    id: rows[0].id as string,
    name: rows[0].name as string,
    isActive: rows[0].isActive as boolean,
    features: (rows[0].features as string[] | null) ?? [],
    priceText: rows[0].price as string,
    interval: rows[0].interval as string,
    intervalDays: rows[0].intervalDays as number | null,
  };
}

/** Exact prorated fee text: price x min(1, remaining/own), rounded once. */
export function proratedFeeText(
  priceText: string,
  remainingDays: number,
  ownPeriodDays: number,
): string {
  // Multiply first, divide last: price x remaining / own keeps
  // exact .xx5 boundaries exact (dividing first truncates the
  // ratio at DECIMAL_PLACES and 10.95 x 7/30 would round down).
  const own = Math.max(1, ownPeriodDays);
  if (remainingDays >= own) return pricingMoneyText(priceText);
  return pricingMoneyText(
    BN(priceText).times(remainingDays).dividedBy(own),
  );
}

// ── Purchase create (whole-op) + effect apply ──────────────────

export interface PurchaseTenantGuard {
  id: string;
  slug: string;
  subscriptionId: string | null;
  planVersionPricing: unknown;
}

export async function purchaseTenantGuard(
  tx: PlatformTx,
  tenantId: string,
): Promise<PurchaseTenantGuard | null> {
  const rows = await query(
    tx,
    'SELECT t.id, t.slug, s.id AS "subscriptionId", ' +
      'pv.pricing AS "planVersionPricing" FROM "Tenant" t ' +
      'LEFT JOIN "Subscription" s ON s."tenantId" = t.id ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'WHERE t.id = $1 LIMIT 1',
    [tenantId],
  );
  if (rows.length === 0) return null;
  return {
    id: rows[0].id as string,
    slug: rows[0].slug as string,
    subscriptionId: rows[0].subscriptionId as string | null,
    planVersionPricing: rows[0].planVersionPricing ?? null,
  };
}

export async function insertPurchaseRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    subscriptionId: string | null;
    type: string;
    feeKey: string;
    label: string;
    amountText: string;
    effect: unknown;
    createdBy: string | null;
    now: Date;
  },
): Promise<TenantPurchaseRow> {
  const rows = await query(
    tx,
    'INSERT INTO "TenantPurchase" (id, "tenantId", "subscriptionId", ' +
      'type, "feeKey", label, amount, currency, effect, status, ' +
      '"invoiceId", "createdBy", "appliedAt", "createdAt", "updatedAt") ' +
      'VALUES ($1, $2, $3, $4::"PurchaseType", $5, $6, $7::numeric, ' +
      '$8, $9::jsonb, $10::"PurchaseStatus", NULL, $11, NULL, ' +
      '$12::timestamp, $12::timestamp) ' +
      `RETURNING ${PURCHASE_RETURNING}`,
    [
      randomUUID(),
      input.tenantId,
      input.subscriptionId,
      input.type,
      input.feeKey,
      input.label,
      pricingMoneyText(input.amountText),
      'BDT',
      JSON.stringify(input.effect ?? null),
      'PENDING',
      input.createdBy,
      wallTime(input.now),
    ],
  );
  return mapPurchase(rows[0]);
}

export async function linkPurchaseInvoiceRow(
  tx: PlatformTx,
  purchaseId: string,
  invoiceId: string,
  now: Date,
): Promise<TenantPurchaseRow> {
  const rows = await query(
    tx,
    'UPDATE "TenantPurchase" SET "invoiceId" = $1, ' +
      '"updatedAt" = $2::timestamp WHERE id = $3 ' +
      `RETURNING ${PURCHASE_RETURNING}`,
    [invoiceId, wallTime(now), purchaseId],
  );
  return mapPurchase(rows[0]);
}

/**
 * BillingService.applyOneTimePurchaseEffect shape, in-tx:
 * conditional PENDING/PAID -> APPLIED claim (exactly-once),
 * then the type effect. Null = no purchase / already applied.
 * LIMIT_INCREASE skips plan-unlimited keys (returned in
 * skippedLimits for the caller's post-commit log, Prisma parity).
 */
export async function applyOneTimePurchaseEffectRow(
  tx: PlatformTx,
  invoiceId: string,
  now: Date,
): Promise<{
  id: string;
  type: string;
  skippedLimits: string[];
} | null> {
  const found = await query(
    tx,
    `SELECT ${PURCHASE_RETURNING} FROM "TenantPurchase" ` +
      'WHERE "invoiceId" = $1 LIMIT 1',
    [invoiceId],
  );
  if (found.length === 0) return null;
  const purchase = mapPurchase(found[0]);
  if (purchase.status !== 'PENDING' && purchase.status !== 'PAID') {
    return null;
  }
  const claimed = await query(
    tx,
    'UPDATE "TenantPurchase" SET status = $1::"PurchaseStatus", ' +
      '"appliedAt" = $2::timestamp, "updatedAt" = $2::timestamp ' +
      'WHERE id = $3 AND status IN ($4::"PurchaseStatus", $5::"PurchaseStatus") ' +
      'RETURNING id',
    ['APPLIED', wallTime(now), purchase.id, 'PENDING', 'PAID'],
  );
  if (claimed.length === 0) return null;
  const effect = (purchase.effect ?? {}) as {
    limits?: Record<string, unknown>;
    perOrderRate?: unknown;
    features?: unknown;
  };
  const note = `one-time purchase ${purchase.feeKey}`;
  const skippedLimits: string[] = [];

  if (purchase.type === 'LIMIT_INCREASE' && purchase.subscriptionId) {
    const subs = await query(
      tx,
      'SELECT pv.limits AS "planLimits" FROM "Subscription" s ' +
        'JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
        'WHERE s.id = $1 LIMIT 1',
      [purchase.subscriptionId],
    );
    const planLimits = (subs[0]?.planLimits ?? {}) as Record<
      string,
      unknown
    >;
    for (const [key, deltaRaw] of Object.entries(effect.limits ?? {})) {
      const delta =
        typeof deltaRaw === 'number' && Number.isInteger(deltaRaw)
          ? deltaRaw
          : 0;
      if (delta <= 0) continue;
      const existing = await query(
        tx,
        'SELECT value FROM "TenantLimitOverride" ' +
          'WHERE "tenantId" = $1 AND key = $2 LIMIT 1 FOR UPDATE',
        [purchase.tenantId, key],
      );
      const planValue = planLimits[key];
      const effective =
        existing.length > 0
          ? (existing[0].value as number)
          : typeof planValue === 'number' && Number.isFinite(planValue)
            ? Math.floor(planValue)
            : null;
      if (effective === null) {
        skippedLimits.push(key);
        continue;
      }
      await query(
        tx,
        'INSERT INTO "TenantLimitOverride" (id, "tenantId", key, value, ' +
          'note, "createdBy", "updatedBy", "createdAt", "updatedAt") ' +
          'VALUES ($1, $2, $3, $4, $5, NULL, NULL, $6::timestamp, ' +
          '$6::timestamp) ON CONFLICT ("tenantId", key) DO UPDATE ' +
          'SET value = EXCLUDED.value, note = EXCLUDED.note, ' +
          '"updatedAt" = EXCLUDED."updatedAt" RETURNING id',
        [
          randomUUID(),
          purchase.tenantId,
          key,
          effective + delta,
          note,
          wallTime(now),
        ],
      );
    }
  }

  if (purchase.type === 'RATE_TIER') {
    const rate =
      typeof effect.perOrderRate === 'number' ? effect.perOrderRate : null;
    if (rate !== null && rate >= 0) {
      await query(
        tx,
        'INSERT INTO "TenantPricingOverride" (id, "tenantId", key, ' +
          'value, note, "createdBy", "updatedBy", "createdAt", ' +
          '"updatedAt") VALUES ($1, $2, $3, $4::numeric, $5, NULL, ' +
          'NULL, $6::timestamp, $6::timestamp) ' +
          'ON CONFLICT ("tenantId", key) DO UPDATE ' +
          'SET value = EXCLUDED.value, note = EXCLUDED.note, ' +
          '"updatedAt" = EXCLUDED."updatedAt" RETURNING id',
        [
          randomUUID(),
          purchase.tenantId,
          'per_order_rate',
          String(rate),
          note,
          wallTime(now),
        ],
      );
    }
  }

  if (purchase.type === 'FEATURE_UNLOCK' && purchase.subscriptionId) {
    const features = Array.isArray(effect.features)
      ? effect.features.filter(
          (feature): feature is string => typeof feature === 'string',
        )
      : [];
    if (features.length > 0) {
      const subs = await query(
        tx,
        'SELECT "entitlementsSnapshot" FROM "Subscription" ' +
          'WHERE id = $1 LIMIT 1 FOR UPDATE',
        [purchase.subscriptionId],
      );
      if (subs.length > 0) {
        const snapshot = (subs[0].entitlementsSnapshot ?? {}) as {
          features?: unknown;
        };
        const current = Array.isArray(snapshot.features)
          ? snapshot.features.filter(
              (feature): feature is string => typeof feature === 'string',
            )
          : [];
        const merged = [...new Set([...current, ...features])];
        await query(
          tx,
          'UPDATE "Subscription" SET "entitlementsSnapshot" = $1::jsonb, ' +
            '"updatedAt" = $2::timestamp WHERE id = $3 RETURNING id',
          [
            JSON.stringify({
              ...(snapshot as Record<string, unknown>),
              features: merged,
              changedAt: now.toISOString(),
            }),
            wallTime(now),
            purchase.subscriptionId,
          ],
        );
      }
    }
  }

  return { id: purchase.id, type: purchase.type, skippedLimits };
}

// ── resolveForSubscription tx form ─────────────────────────────

export interface ResolvedSubscriptionPricingRow {
  pricing: PricingDocument;
  sources: { baseFee: string; ratePerUnit: string; minimumMonthly: string };
  addOns: ResolvedAddOn[];
}

/**
 * PricingService.resolveForSubscription DB legs + shaping, in
 * the caller's tx (trial-granted-unconfirmed exclusion,
 * quantity, includedInPackage — verbatim semantics). Null =
 * subscription not found (caller throws its 404). Add-on order
 * id ASC and rate-tier appliedAt/id ASC pin Prisma-unspecified
 * orderings deterministically.
 */
export async function resolveSubscriptionPricingRow(
  tx: PlatformTx,
  subscriptionId: string,
  planVersion: {
    id: string;
    price?: unknown;
    currency?: string | null;
    pricing: unknown;
    features?: string[];
  },
  at: Date,
): Promise<ResolvedSubscriptionPricingRow | null> {
  const subs = await query(
    tx,
    'SELECT "tenantId" FROM "Subscription" WHERE id = $1 LIMIT 1',
    [subscriptionId],
  );
  if (subs.length === 0) return null;
  const tenantId = subs[0].tenantId as string;
  const addOnRows = await query(
    tx,
    'SELECT sa."trialGranted", sa.quantity, ' +
      '(sa."confirmedAt" AT TIME ZONE \'UTC\') AS "confirmedAt", ' +
      'sa."priceOverride"::text AS "priceOverride", ' +
      'sa."intervalOverride", sa."intervalDaysOverride", ' +
      'sa."meteringOverride", ' +
      'a.name, a.price::text AS price, a.metering, a.features, ' +
      'a.interval, a."intervalDays" FROM "SubscriptionAddOn" sa ' +
      'JOIN "AddOn" a ON a.id = sa."addOnId" ' +
      'WHERE sa."subscriptionId" = $1 AND sa."startedAt" <= $2::timestamp ' +
      'AND (sa."endedAt" IS NULL OR sa."endedAt" > $2::timestamp) ' +
      'ORDER BY sa.id ASC',
    [subscriptionId, wallTime(at)],
  );
  const overrides = await query(
    tx,
    'SELECT key, value::text AS value FROM "TenantPricingOverride" ' +
      'WHERE "tenantId" = $1',
    [tenantId],
  );
  const rateTierPurchases = await query(
    tx,
    'SELECT "feeKey", effect FROM "TenantPurchase" ' +
      'WHERE "tenantId" = $1 AND type = $2::"PurchaseType" ' +
      'AND status = $3::"PurchaseStatus" ' +
      'ORDER BY "appliedAt" ASC, id ASC',
    [tenantId, 'RATE_TIER', 'APPLIED'],
  );
  const purchases = rateTierPurchases
    .map((purchase) => {
      const effect = purchase.effect as {
        perOrderRate?: unknown;
      } | null;
      const rate =
        effect && typeof effect.perOrderRate === 'number'
          ? effect.perOrderRate
          : null;
      return rate === null
        ? null
        : { feeKey: purchase.feeKey as string, perOrderRate: rate };
    })
    .filter(
      (item): item is { feeKey: string; perOrderRate: number } =>
        item !== null,
    );
  const { pricing, sources } = resolveEffectivePricing({
    versionPricing: resolveVersionPricing(planVersion),
    overrides: overrides.map((row) => ({
      key: row.key as string,
      value: Number(row.value as string),
    })),
    rateTierPurchases: purchases,
  });
  const addOns: ResolvedAddOn[] = addOnRows
    .filter(
      (row) => !(row.trialGranted && !row.confirmedAt),
    )
    .map((row) => {
      // Per-tenant override wins field-by-field over catalog —
      // same helper as the Prisma leg, so both bill identically.
      const effective = effectiveAddOnPricing(
        {
          price: Number(row.price as string),
          interval: row.interval as StoredInterval,
          intervalDays: (row.intervalDays as number | null) ?? null,
          metering: row.metering,
        },
        {
          priceOverride:
            row.priceOverride === null || row.priceOverride === undefined
              ? null
              : Number(row.priceOverride as string),
          intervalOverride:
            (row.intervalOverride as StoredInterval | null) ?? null,
          intervalDaysOverride:
            (row.intervalDaysOverride as number | null) ?? null,
          meteringOverride: row.meteringOverride ?? null,
        },
      );
      const metering = effective.metering
        ? parsePricingDocument({ metering: effective.metering }).metering
        : undefined;
      const planFeatures = planVersion.features ?? [];
      const quantity = Math.max(
        1,
        Math.floor((row.quantity as number | null) ?? 1),
      );
      const features = (row.features as string[] | null) ?? [];
      return {
        name:
          quantity > 1
            ? `${row.name as string} x ${quantity}`
            : (row.name as string),
        baseFee: effective.price * quantity,
        catalogFee: Number(row.price as string) * quantity,
        priceOverridden: effective.priceOverridden,
        metering,
        features,
        period:
          effective.interval === 'CUSTOM'
            ? ('CUSTOM_DAYS' as const)
            : (effective.interval as ResolvedAddOn['period']),
        periodDays: effective.intervalDays ?? undefined,
        includedInPackage:
          features.length > 0 &&
          features.every((key) => planFeatures.includes(key)),
      };
    });
  return { pricing, sources, addOns };
}

/** fetchPeriodUsage emails-sent leg (platform ledger count). */
export async function emailsSentInWindowRow(
  tx: PlatformTx,
  tenantId: string,
  from: Date,
  to: Date,
): Promise<number> {
  const rows = await query(
    tx,
    'SELECT count(*)::text AS count FROM "EmailBalanceLedger" ' +
      'WHERE "tenantId" = $1 AND kind = $2::"EmailLedgerKind" ' +
      'AND "createdAt" >= $3::timestamp AND "createdAt" < $4::timestamp',
    [tenantId, 'SEND', wallTime(from), wallTime(to)],
  );
  return Number(rows[0].count as string);
}

// ── convertFromFeature legs (P11-B) ─────────────────────────────

export interface ConvertFeatureLatestVersion {
  id: string;
  price: string;
  currency: string;
  interval: string;
  intervalDays: number | null;
  trialDays: number;
  features: string[];
  limits: unknown;
  graceDays: number;
}

export interface ConvertFeatureScan {
  feature: { key: string; name: string } | null;
  affectedPlans: Array<{
    planId: string;
    planName: string;
    latest: ConvertFeatureLatestVersion | null;
  }>;
  tenants: Array<{
    tenantId: string;
    tenantName: string;
    tenantSlug: string;
    planId: string;
    subscriptionId: string;
  }>;
}

/**
 * convertFromFeature scan leg: feature row, active plans whose
 * LATEST version includes the key, and the TRIAL/ACTIVE/PAST_DUE
 * subscriptions on those plans. Prisma ordered none of these;
 * plan id ASC + subscription id ASC pin the dry-run/apply order
 * deterministically (divergence stated at flip). Only consumed
 * columns are selected — the Prisma path loaded full Plan /
 * PlanVersion / Subscription rows.
 */
export async function convertFeatureScanRow(
  tx: PlatformTx,
  featureKey: string,
): Promise<ConvertFeatureScan> {
  const features = await query(
    tx,
    'SELECT key, name FROM "Feature" WHERE key = $1 LIMIT 1',
    [featureKey],
  );
  if (features.length === 0) {
    return { feature: null, affectedPlans: [], tenants: [] };
  }
  const plans = await query(
    tx,
    'SELECT p.id AS "planId", p.name AS "planName", pv.id AS "versionId", ' +
      'pv.price::text AS price, pv.currency, pv.interval, ' +
      'pv."intervalDays", pv."trialDays", pv.features, pv.limits, ' +
      'pv."graceDays" FROM "Plan" p ' +
      'LEFT JOIN LATERAL (SELECT * FROM "PlanVersion" v ' +
      'WHERE v."planId" = p.id ORDER BY v.version DESC LIMIT 1) pv ' +
      'ON true WHERE p."isActive" = true ORDER BY p.id ASC',
    [],
  );
  const affectedPlans = plans
    .filter((row) =>
      ((row.features as string[] | null) ?? []).includes(featureKey),
    )
    .map((row) => ({
      planId: row.planId as string,
      planName: row.planName as string,
      latest:
        row.versionId === null || row.versionId === undefined
          ? null
          : {
              id: row.versionId as string,
              price: row.price as string,
              currency: row.currency as string,
              interval: row.interval as string,
              intervalDays: row.intervalDays as number | null,
              trialDays: row.trialDays as number,
              features: (row.features as string[] | null) ?? [],
              limits: row.limits,
              graceDays: row.graceDays as number,
            },
    }));
  const planIds = affectedPlans.map((plan) => plan.planId);
  const tenantRows =
    planIds.length === 0
      ? []
      : await query(
          tx,
          'SELECT s.id AS "subscriptionId", s."tenantId", ' +
            't.name AS "tenantName", t.slug AS "tenantSlug", ' +
            'pv."planId" FROM "Subscription" s ' +
            'JOIN "Tenant" t ON t.id = s."tenantId" ' +
            'JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
            'WHERE pv."planId" = ANY($1::text[]) ' +
            "AND s.status IN ('TRIAL', 'ACTIVE', 'PAST_DUE') " +
            'ORDER BY s.id ASC',
          [planIds],
        );
  return {
    feature: {
      key: features[0].key as string,
      name: features[0].name as string,
    },
    affectedPlans,
    tenants: tenantRows.map((row) => ({
      tenantId: row.tenantId as string,
      tenantName: row.tenantName as string,
      tenantSlug: row.tenantSlug as string,
      planId: row.planId as string,
      subscriptionId: row.subscriptionId as string,
    })),
  };
}

/** Existing add-on by slug (convert conflict guard), or null. */
export async function convertExistingAddOnRow(
  tx: PlatformTx,
  slug: string,
): Promise<{ id: string } | null> {
  const found = await addOnBySlug(tx, slug);
  return found ? { id: found.id } : null;
}

/**
 * Create the converted add-on + grandfather-attach every scanned
 * subscription (upsert: re-attach resets startedAt/endedAt, exact
 * Prisma upsert shape; trialGranted/quantity/confirmedAt untouched
 * on conflict, as Prisma left them). One statement per attach on
 * the caller's tx — a failure rolls the whole leg back, where
 * Prisma left a partial attach set + orphan add-on (atomicity
 * GAIN, Boss call at flip).
 */
export async function convertFeatureAttachRow(
  tx: PlatformTx,
  input: {
    slug: string;
    name: string;
    description: string;
    price: number;
    interval: string;
    intervalDays: number | null;
    featureKey: string;
    subscriptionIds: string[];
    now: Date;
  },
): Promise<{ addOnId: string; attached: number }> {
  const addOn = await insertAddOn(tx, {
    slug: input.slug,
    name: input.name,
    description: input.description,
    price: input.price,
    currency: 'BDT',
    interval: input.interval,
    intervalDays: input.intervalDays,
    features: [input.featureKey],
    limits: {},
    isPublic: true,
    sortOrder: 0,
    metering: null,
  });
  let attached = 0;
  for (const subscriptionId of input.subscriptionIds) {
    await query(
      tx,
      'INSERT INTO "SubscriptionAddOn" (id, "subscriptionId", ' +
        '"addOnId", "startedAt", "endedAt", "trialGranted", ' +
        'quantity, "confirmedAt") VALUES ($1, $2, $3, ' +
        '$4::timestamp, NULL, false, 1, NULL) ' +
        'ON CONFLICT ("subscriptionId", "addOnId") DO UPDATE SET ' +
        '"startedAt" = EXCLUDED."startedAt", "endedAt" = NULL',
      [randomUUID(), subscriptionId, addOn.id, wallTime(input.now)],
    );
    attached += 1;
  }
  return { addOnId: addOn.id, attached };
}

/** Final leg: flip the Feature row to ADD_ON + link the add-on. */
export async function convertFeatureRowFlipRow(
  tx: PlatformTx,
  featureKey: string,
  addOnId: string,
): Promise<boolean> {
  const rows = await query(
    tx,
    'UPDATE "Feature" SET kind = $2::"FeatureKind", ' +
      '"addOnId" = $3, "updatedAt" = $4::timestamp ' +
      'WHERE key = $1 RETURNING key',
    [featureKey, 'ADD_ON', addOnId, wallTime(new Date())],
  );
  return rows.length > 0;
}

// ── Ceiling legs ───────────────────────────────────────────────

export interface CeilingSubscriptionRow {
  id: string;
  tenantId: string;
  status: string;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  tenant: { id: string; name: string; slug: string; ownerEmail: string };
  planVersion: {
    id: string;
    price: BigNumber;
    currency: string;
    pricing: unknown;
    features: string[];
    interval: string;
    intervalDays: number | null;
    graceDays: number;
    planName: string;
  };
}

export async function ceilingSubscriptionRow(
  tx: PlatformTx,
  tenantId: string,
): Promise<CeilingSubscriptionRow | null> {
  const rows = await query(
    tx,
    'SELECT s.id, s."tenantId", s.status, ' +
      '(s."currentPeriodStart" AT TIME ZONE \'UTC\') AS "currentPeriodStart", ' +
      '(s."currentPeriodEnd" AT TIME ZONE \'UTC\') AS "currentPeriodEnd", ' +
      't.id AS "tenantRowId", t.name AS "tenantName", t.slug AS "tenantSlug", ' +
      't."ownerEmail", pv.id AS "planVersionId", pv.price::text AS price, ' +
      'pv.currency, pv.pricing, pv.features, pv.interval, ' +
      'pv."intervalDays", pv."graceDays", p.name AS "planName" ' +
      'FROM "Subscription" s JOIN "Tenant" t ON t.id = s."tenantId" ' +
      'JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'JOIN "Plan" p ON p.id = pv."planId" WHERE s."tenantId" = $1 LIMIT 1',
    [tenantId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id as string,
    tenantId: row.tenantId as string,
    status: row.status as string,
    currentPeriodStart: toDate(row.currentPeriodStart),
    currentPeriodEnd: toDate(row.currentPeriodEnd),
    tenant: {
      id: row.tenantRowId as string,
      name: row.tenantName as string,
      slug: row.tenantSlug as string,
      ownerEmail: row.ownerEmail as string,
    },
    planVersion: {
      id: row.planVersionId as string,
      price: new BigNumber(row.price as string),
      currency: row.currency as string,
      pricing: row.pricing,
      features: (row.features as string[] | null) ?? [],
      interval: row.interval as string,
      intervalDays: row.intervalDays as number | null,
      graceDays: row.graceDays as number,
      planName: row.planName as string,
    },
  };
}

/** Run-rate anchor: last non-mid-cycle invoice total text, or null. */
export async function lastNonMidCycleInvoiceTotalRow(
  tx: PlatformTx,
  subscriptionId: string,
): Promise<string | null> {
  const rows = await query(
    tx,
    'SELECT total::text AS total FROM "Invoice" ' +
      'WHERE "subscriptionId" = $1 ' +
      'AND NOT (metadata @> $2::jsonb) ' +
      'ORDER BY "createdAt" DESC, id DESC LIMIT 1',
    [subscriptionId, JSON.stringify({ midCycle: true })],
  );
  return rows.length > 0 ? (rows[0].total as string) : null;
}

export async function superadminEmailsRow(
  tx: PlatformTx,
): Promise<string[]> {
  const rows = await query(
    tx,
    'SELECT email FROM "PlatformUser" ' +
      'WHERE role = $1::"PlatformUserRole" AND status = $2::"PlatformUserStatus"',
    ['SUPERADMIN', 'ACTIVE'],
  );
  return rows.map((row) => row.email as string);
}

/**
 * A ceiling-breach audit row already recorded for this tenant in
 * the current period, or null. The ceiling job ticks repeatedly;
 * without this, a tenant sitting over the hard ceiling re-alerts
 * every operator (and writes a fresh audit row) on every tick.
 * One breach record + one operator alert per period is enough —
 * the next period re-arms it.
 */
export async function ceilingBreachRecordedRow(
  tx: PlatformTx,
  tenantId: string,
  action: string,
  periodStart: Date,
): Promise<string | null> {
  const rows = await query(
    tx,
    'SELECT id FROM "AuditLog" WHERE "tenantId" = $1 ' +
      'AND action = $2 AND "createdAt" >= $3::timestamp LIMIT 1',
    [tenantId, action, wallTime(periodStart)],
  );
  return rows.length > 0 ? (rows[0].id as string) : null;
}

/** Advisory xact lock (ceiling mid-cycle once-per-period serialiser). */
export async function advisoryXactLockRow(
  tx: PlatformTx,
  lockKey: string,
): Promise<void> {
  await query(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey]);
}

/** Existing non-VOID mid-cycle METERED invoice for the period, or null. */
export async function existingMidCycleInvoiceRow(
  tx: PlatformTx,
  subscriptionId: string,
  periodStart: Date,
): Promise<string | null> {
  const rows = await query(
    tx,
    'SELECT id FROM "Invoice" WHERE "subscriptionId" = $1 ' +
      'AND status <> $2::"InvoiceStatus" AND kind = $3::"InvoiceKind" ' +
      'AND "periodStart" = $4::timestamp AND metadata @> $5::jsonb LIMIT 1',
    [
      subscriptionId,
      'VOID',
      'METERED',
      wallTime(periodStart),
      JSON.stringify({ midCycle: true }),
    ],
  );
  return rows.length > 0 ? (rows[0].id as string) : null;
}

// ── Max-held legs ──────────────────────────────────────────────

/** Max held in [startDay, endDay) Dhaka days (YYYY-MM-DD), or null. */
export async function maxHeldInPeriodRow(
  tx: PlatformTx,
  tenantId: string,
  limitKey: string,
  startDay: string,
  endDay: string,
): Promise<number | null> {
  const rows = await query(
    tx,
    'SELECT max(held) AS held FROM "HeldLimitSnapshot" ' +
      'WHERE "tenantId" = $1 AND "limitKey" = $2 ' +
      'AND date >= $3::date AND date < $4::date',
    [tenantId, limitKey, startDay, endDay],
  );
  return rows[0].held === null || rows[0].held === undefined
    ? null
    : (rows[0].held as number);
}

/** Latest held at or before the Dhaka day (YYYY-MM-DD), or null. */
export async function latestHeldRow(
  tx: PlatformTx,
  tenantId: string,
  limitKey: string,
  day: string,
): Promise<number | null> {
  const rows = await query(
    tx,
    'SELECT held FROM "HeldLimitSnapshot" ' +
      'WHERE "tenantId" = $1 AND "limitKey" = $2 AND date <= $3::date ' +
      'ORDER BY date DESC LIMIT 1',
    [tenantId, limitKey, day],
  );
  return rows.length > 0 ? (rows[0].held as number) : null;
}

export async function maxHeldForBillingRow(
  tx: PlatformTx,
  tenantId: string,
  limitKey: string,
  startDay: string,
  endDay: string,
): Promise<number | null> {
  const inPeriod = await maxHeldInPeriodRow(
    tx,
    tenantId,
    limitKey,
    startDay,
    endDay,
  );
  if (inPeriod !== null) return inPeriod;
  return latestHeldRow(tx, tenantId, limitKey, endDay);
}

export interface SnapshotScanRow {
  tenantId: string;
  slug: string;
  pricing: unknown;
}

/** snapshotPricedLimits scan (tenantId ASC pins unspecified order). */
export async function snapshotScanRows(
  tx: PlatformTx,
): Promise<SnapshotScanRow[]> {
  const rows = await query(
    tx,
    'SELECT s."tenantId", t.slug, pv.pricing FROM "Subscription" s ' +
      'JOIN "Tenant" t ON t.id = s."tenantId" ' +
      'JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'WHERE s.status IN ($1::"SubscriptionStatus", $2::"SubscriptionStatus", $3::"SubscriptionStatus") ' +
      'ORDER BY s."tenantId" ASC',
    ['ACTIVE', 'TRIAL', 'PAST_DUE'],
  );
  return rows.map((row) => ({
    tenantId: row.tenantId as string,
    slug: row.slug as string,
    pricing: row.pricing,
  }));
}

// ── Margin legs ────────────────────────────────────────────────

export interface MarginPlanVersionRow {
  id: string;
  priceText: string;
  pricing: unknown;
  planName: string | null;
}

export interface MarginTenantRow {
  id: string;
  slug: string;
  name: string;
  status: string;
  planVersion: MarginPlanVersionRow | null;
  subscriptionPlanVersion: MarginPlanVersionRow | null;
}

export async function marginTenantRows(
  tx: PlatformTx,
  onlyTenantId?: string,
): Promise<MarginTenantRow[]> {
  const params: unknown[] = ['DELETED'];
  let only = '';
  if (onlyTenantId) {
    params.push(onlyTenantId);
    only = `AND t.id = $${params.length} `;
  }
  const rows = await query(
    tx,
    'SELECT t.id, t.slug, t.name, t.status, ' +
      'pv.id AS "pvId", pv.price::text AS "pvPrice", pv.pricing AS "pvPricing", ' +
      'p.name AS "pvPlanName", spv.id AS "spvId", ' +
      'spv.price::text AS "spvPrice", spv.pricing AS "spvPricing", ' +
      'sp.name AS "spvPlanName" FROM "Tenant" t ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId" ' +
      'LEFT JOIN "Plan" p ON p.id = pv."planId" ' +
      'LEFT JOIN "Subscription" s ON s."tenantId" = t.id ' +
      'LEFT JOIN "PlanVersion" spv ON spv.id = s."planVersionId" ' +
      'LEFT JOIN "Plan" sp ON sp.id = spv."planId" ' +
      'WHERE t.status <> $1::"TenantStatus" AND t."isSystem" = false ' +
      only +
      'ORDER BY t.name ASC, t.id ASC',
    params,
  );
  const pv = (
    row: Record<string, unknown>,
    prefix: string,
  ): MarginPlanVersionRow | null =>
    row[`${prefix}Id`]
      ? {
          id: row[`${prefix}Id`] as string,
          priceText: row[`${prefix}Price`] as string,
          pricing: row[`${prefix}Pricing`],
          planName: row[`${prefix}PlanName`] as string | null,
        }
      : null;
  return rows.map((row) => ({
    id: row.id as string,
    slug: row.slug as string,
    name: row.name as string,
    status: row.status as string,
    planVersion: pv(row, 'pv'),
    subscriptionPlanVersion: pv(row, 'spv'),
  }));
}

export interface UsageDailyRow {
  tenantId: string;
  /** YYYY-MM-DD (date column). */
  date: string;
  metric: string;
  valueText: string;
}

export async function usageDailyWindowRows(
  tx: PlatformTx,
  tenantIds: string[],
  windowStart: Date,
): Promise<UsageDailyRow[]> {
  if (tenantIds.length === 0) return [];
  const rows = await query(
    tx,
    'SELECT "tenantId", date::text AS date, metric, ' +
      'value::text AS value FROM "UsageDaily" ' +
      'WHERE "tenantId" = ANY($1) AND date::timestamp >= $2::timestamp ' +
      'ORDER BY date ASC, id ASC',
    [tenantIds, wallTime(windowStart)],
  );
  return rows.map((row) => ({
    tenantId: row.tenantId as string,
    date: row.date as string,
    metric: row.metric as string,
    valueText: row.value as string,
  }));
}

export async function usageTrendRows(
  tx: PlatformTx,
  tenantId: string,
  windowStart: Date,
): Promise<Array<{ date: string; valueText: string }>> {
  const rows = await query(
    tx,
    'SELECT date::text AS date, value::text AS value ' +
      'FROM "UsageDaily" WHERE "tenantId" = $1 AND metric = $2 ' +
      'AND date::timestamp >= $3::timestamp ORDER BY date ASC, id ASC',
    [tenantId, 'orders_per_month', wallTime(windowStart)],
  );
  return rows.map((row) => ({
    date: row.date as string,
    valueText: row.value as string,
  }));
}
