import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import {
  mintOperatorContext,
  type PlatformAuditDescriptor,
  type PlatformPurpose,
  type PlatformRole,
  type PlatformTx,
} from '../database';
import { Prisma } from '../generated/prisma/client';
import type { PricingActor } from './pricing-reads';
import {
  pricingWritesEnabled,
  type PricingWriteDeps,
} from './pricing.writes.drizzle';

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
 * PINNED PRISMA (multi-tx / external / cascade / exactly-once
 * across services): add-on attach IMMEDIATE (claim + prorated
 * invoice via InvoiceService + rollback claim), convertFrom-
 * Feature (plans service cascade), purchase create (invoice +
 * open-credit settle + BillingService effect claim), ceiling
 * checkTenant (external usage fetch + mid-cycle invoice +
 * mail), commercial-config approve/activate/activateDue/
 * previewCascade (cascade run rows written by the cascade
 * itself — converting only the final flip would split writes
 * across pools), quotes-accept remainder (billing-owned;
 * its pricing leg, setOverride, is already pricing.writes
 * with actor threaded). SMS/email balances live outside this
 * batch's edit scope (src/sms-balance, src/email-balance) —
 * grant/consume/topup/adjust stay pinned there; see report.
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
 * Prisma.Decimal, never Number().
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
}

const SUB_ADDON_RETURNING =
  'id, "subscriptionId", "addOnId", ' +
  '("startedAt" AT TIME ZONE \'UTC\') AS "startedAt", ' +
  '("endedAt" AT TIME ZONE \'UTC\') AS "endedAt", ' +
  '"trialGranted", quantity, ' +
  '("confirmedAt" AT TIME ZONE \'UTC\') AS "confirmedAt"';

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
      '"endedAt" = NULL' +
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
  amount: Prisma.Decimal;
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
    amount: new Prisma.Decimal(row.amount as string),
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
