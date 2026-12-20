import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common";
import BigNumber from "bignumber.js";
import { couponValidationRows } from "../billing/billing.drizzle";
import type {
  ChangePlanRowFn,
  ChangePlanRowResult,
} from "../billing/change-plan-row";
import type { PlatformTx } from "../database";

/**
 * Drizzle/SQL-first READ path for plan-change requests
 * (plan-change-requests.reads closure, platform P3-C; follows the
 * blog.reads pattern). Pure functions on a PlatformTx the caller
 * minted via withPlatform — no pool, no flag logic, never falls
 * back to Prisma on error (flag-off is the rollback; the service
 * wires dual-path selection). Parameterized pure SQL only
 * ($1 placeholders, Rust/SQLx-shareable); no raw-SQL escape hatch.
 *
 * Scope: SAFE READS ONLY — trial-review, tenant list/detail,
 * console list (+ its requested-add-on resolution, same tx).
 * PINNED on Prisma: every write and every money/plan mutation
 * pre-read — create (tenant/plan/version/proof/pending/subscription
 * probes), apply/approvePayment/reject existence + claim reads,
 * amountDueFor (tenant/version/request/coupon), proof + PAID-invoice
 * verification, post-write re-reads, and resolveRequestedAddOns as
 * called from apply/reject. Quote reads/writes live in billing
 * (QuotesService) and are untouched by this closure.
 *
 * Shape contract: exact Prisma shapes of the reads replaced — all
 * PlanChangeRequest scalars in model order + targetPlan {name}
 * (VIEW_INCLUDE); console adds tenant {id,name,slug,planVersion}
 * where planVersion is the FULL PlanVersion row + plan {name}
 * (CONSOLE_INCLUDE's include, not a select); trial-review is the
 * service's exact select tree (subscription add-on rows carry all
 * SubscriptionAddOn scalars + the addOn select). The service's
 * toView/toConsoleView/trial mapping consume these unchanged.
 *
 * Decimal: AddOn.price / PlanVersion.price are Decimal(12,2),
 * selected ::text and wrapped in BigNumber (byte-identical
 * value/JSON; the service's existing Number(...) display mapping
 * is unchanged). Dates: timestamp(3) wall time = UTC, selected
 * AT TIME ZONE 'UTC', normalised to Date. Json columns
 * (limits/pricing) arrive parsed; JSON text also accepted.
 * requestedAddOnIds/features are text[] (pg array, passed through).
 *
 * Deliberate divergences (ordering only where Prisma left it
 * unspecified): id DESC tiebreaker on createdAt DESC lists,
 * addOn id tiebreaker on trial add-ons (sortOrder), add-on
 * resolution ordered by id (consumed as a map). No search/ILIKE
 * surface exists in this module.
 */

export interface PlanChangeTargetPlan {
  name: string;
}

export interface PlanChangePlanVersionRow {
  id: string;
  planId: string;
  version: number;
  price: BigNumber;
  currency: string;
  interval: string;
  intervalDays: number | null;
  trialDays: number;
  features: string[];
  limits: unknown;
  pricing: unknown;
  graceDays: number;
  effectiveFrom: Date;
  archivedAt: Date | null;
  isDefault: boolean;
  createdAt: Date;
  updatedAt: Date;
  plan: { name: string };
}

/** PlanChangeRequest scalars (model order) + VIEW_INCLUDE relation. */
export interface PlanChangeRequestRow {
  id: string;
  tenantId: string;
  targetPlanId: string;
  targetPlanVersionId: string;
  status: string;
  note: string | null;
  rejectionReason: string | null;
  requestedAddOnIds: string[];
  addOnChoiceMade: boolean;
  requestedBy: string | null;
  decidedBy: string | null;
  decidedAt: Date | null;
  paymentStatus: string;
  paymentProofId: string | null;
  couponCode: string | null;
  createdAt: Date;
  updatedAt: Date;
  targetPlan: PlanChangeTargetPlan;
}

export interface ConsolePlanChangeRequestRow extends PlanChangeRequestRow {
  tenant: {
    id: string;
    name: string;
    slug: string;
    planVersion: PlanChangePlanVersionRow | null;
  };
}

export interface RequestedAddOnRow {
  id: string;
  name: string;
  price: BigNumber;
  currency: string;
}

export interface TrialReviewTenantRow {
  id: string;
  name: string;
  graceEndsAt: Date | null;
  subscription: {
    status: string;
    trialEndsAt: Date | null;
    addOns: Array<{
      id: string;
      subscriptionId: string;
      addOnId: string;
      startedAt: Date;
      endedAt: Date | null;
      trialGranted: boolean;
      quantity: number;
      confirmedAt: Date | null;
      addOn: {
        id: string;
        slug: string;
        name: string;
        price: BigNumber;
        currency: string;
      };
    }>;
  } | null;
  planVersion: { plan: { name: string; slug: string } } | null;
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(" ", "T")}Z` : text);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function toJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

const REQUEST_COLUMNS =
  'r.id, r."tenantId", r."targetPlanId", r."targetPlanVersionId", ' +
  'r.status, r.note, r."rejectionReason", r."requestedAddOnIds", ' +
  'r."addOnChoiceMade", r."requestedBy", r."decidedBy", ' +
  `(r."decidedAt" AT TIME ZONE 'UTC') AS "decidedAt", ` +
  'r."paymentStatus", r."paymentProofId", r."couponCode", ' +
  `(r."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
  `(r."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
  'tp.name AS "targetPlan_name"';

const REQUEST_FROM =
  'FROM "PlanChangeRequest" r ' + 'JOIN "Plan" tp ON tp.id = r."targetPlanId"';

function mapRequestRow(row: Record<string, unknown>): PlanChangeRequestRow {
  return {
    id: row.id as string,
    tenantId: row.tenantId as string,
    targetPlanId: row.targetPlanId as string,
    targetPlanVersionId: row.targetPlanVersionId as string,
    status: row.status as string,
    note: row.note as string | null,
    rejectionReason: row.rejectionReason as string | null,
    requestedAddOnIds: (row.requestedAddOnIds as string[] | null) ?? [],
    addOnChoiceMade: row.addOnChoiceMade as boolean,
    requestedBy: row.requestedBy as string | null,
    decidedBy: row.decidedBy as string | null,
    decidedAt: toDateOrNull(row.decidedAt),
    paymentStatus: row.paymentStatus as string,
    paymentProofId: row.paymentProofId as string | null,
    couponCode: row.couponCode as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    targetPlan: { name: row.targetPlan_name as string },
  };
}

/** Tenant's own requests, newest first (listMine). */
export async function listPlanChangeRequestsForTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<PlanChangeRequestRow[]> {
  const rows = await tx.query(
    `SELECT ${REQUEST_COLUMNS} ${REQUEST_FROM} ` +
      `WHERE r."tenantId" = $1 ` +
      `ORDER BY r."createdAt" DESC, r.id DESC LIMIT 200`,
    [tenantId],
  );
  return rows.map(mapRequestRow);
}

/** Tenant-scoped detail (getOne): id AND tenantId, or null. */
export async function planChangeRequestForTenant(
  tx: PlatformTx,
  tenantId: string,
  id: string,
): Promise<PlanChangeRequestRow | null> {
  const rows = await tx.query(
    `SELECT ${REQUEST_COLUMNS} ${REQUEST_FROM} ` +
      `WHERE r.id = $1 AND r."tenantId" = $2 LIMIT 1`,
    [id, tenantId],
  );
  return rows.length === 0 ? null : mapRequestRow(rows[0]);
}

const CONSOLE_COLUMNS =
  `${REQUEST_COLUMNS}, ` +
  't.id AS "tenant_id", t.name AS "tenant_name", t.slug AS "tenant_slug", ' +
  'pv.id AS "pv_id", pv."planId" AS "pv_planId", pv.version AS "pv_version", ' +
  'pv.price::text AS "pv_price", pv.currency AS "pv_currency", ' +
  'pv.interval AS "pv_interval", pv."intervalDays" AS "pv_intervalDays", ' +
  'pv."trialDays" AS "pv_trialDays", pv.features AS "pv_features", ' +
  'pv.limits AS "pv_limits", pv.pricing AS "pv_pricing", ' +
  'pv."graceDays" AS "pv_graceDays", ' +
  `(pv."effectiveFrom" AT TIME ZONE 'UTC') AS "pv_effectiveFrom", ` +
  `(pv."archivedAt" AT TIME ZONE 'UTC') AS "pv_archivedAt", ` +
  'pv."isDefault" AS "pv_isDefault", ' +
  `(pv."createdAt" AT TIME ZONE 'UTC') AS "pv_createdAt", ` +
  `(pv."updatedAt" AT TIME ZONE 'UTC') AS "pv_updatedAt", ` +
  'cp.name AS "pv_plan_name"';

const CONSOLE_FROM =
  `${REQUEST_FROM} ` +
  'JOIN "Tenant" t ON t.id = r."tenantId" ' +
  'LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId" ' +
  'LEFT JOIN "Plan" cp ON cp.id = pv."planId"';

function mapConsoleRow(
  row: Record<string, unknown>,
): ConsolePlanChangeRequestRow {
  return {
    ...mapRequestRow(row),
    tenant: {
      id: row.tenant_id as string,
      name: row.tenant_name as string,
      slug: row.tenant_slug as string,
      planVersion:
        row.pv_id === null || row.pv_id === undefined
          ? null
          : {
              id: row.pv_id as string,
              planId: row.pv_planId as string,
              version: row.pv_version as number,
              price: new BigNumber(String(row.pv_price)),
              currency: row.pv_currency as string,
              interval: row.pv_interval as string,
              intervalDays: row.pv_intervalDays as number | null,
              trialDays: row.pv_trialDays as number,
              features: (row.pv_features as string[] | null) ?? [],
              limits: toJson(row.pv_limits),
              pricing: toJson(row.pv_pricing),
              graceDays: row.pv_graceDays as number,
              effectiveFrom: toDate(row.pv_effectiveFrom),
              archivedAt: toDateOrNull(row.pv_archivedAt),
              isDefault: row.pv_isDefault as boolean,
              createdAt: toDate(row.pv_createdAt),
              updatedAt: toDate(row.pv_updatedAt),
              plan: { name: row.pv_plan_name as string },
            },
    },
  };
}

/**
 * Console list + requested-add-on resolution on the SAME tx (one
 * read-only snapshot; the add-on query is skipped when no row made
 * an add-on choice, mirroring resolveRequestedAddOns' empty case).
 * Status filter is the controller-validated enum value, bound and
 * cast — never interpolated.
 */
export async function listConsolePlanChangeRequests(
  tx: PlatformTx,
  status?: string,
): Promise<{
  rows: ConsolePlanChangeRequestRow[];
  addOnRows: RequestedAddOnRow[];
}> {
  const rows = status
    ? await tx.query(
        `SELECT ${CONSOLE_COLUMNS} ${CONSOLE_FROM} ` +
          `WHERE r.status = $1::"PlanChangeRequestStatus" ` +
          `ORDER BY r."createdAt" DESC, r.id DESC LIMIT 200`,
        [status],
      )
    : await tx.query(
        `SELECT ${CONSOLE_COLUMNS} ${CONSOLE_FROM} ` +
          `ORDER BY r."createdAt" DESC, r.id DESC LIMIT 200`,
      );
  const mapped = rows.map(mapConsoleRow);
  return { rows: mapped, addOnRows: await resolveRequestedAddOnRows(
      tx,
      mapped.flatMap((row) =>
        row.addOnChoiceMade ? row.requestedAddOnIds : [],
      ),
    ) };
}

/**
 * Trial-review raw rows: tenant select tree + pending existence,
 * one tx. Add-on rows are a follow-up query on the same tx
 * (parent-first, never N+1), ordered by addOn sortOrder.
 * Returns tenant=null when absent (caller 404s, as Prisma path).
 */
export async function trialReviewRows(
  tx: PlatformTx,
  tenantId: string,
): Promise<{
  tenant: TrialReviewTenantRow | null;
  hasPendingRequest: boolean;
}> {
  const rows = await tx.query(
    "SELECT t.id, t.name, " +
      `(t."graceEndsAt" AT TIME ZONE 'UTC') AS "graceEndsAt", ` +
      's.id AS "sub_id", s.status AS "sub_status", ' +
      `(s."trialEndsAt" AT TIME ZONE 'UTC') AS "sub_trialEndsAt", ` +
      'p.name AS "plan_name", p.slug AS "plan_slug" ' +
      'FROM "Tenant" t ' +
      'LEFT JOIN "Subscription" s ON s."tenantId" = t.id ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId" ' +
      'LEFT JOIN "Plan" p ON p.id = pv."planId" ' +
      "WHERE t.id = $1 LIMIT 1",
    [tenantId],
  );
  if (rows.length === 0) {
    return { tenant: null, hasPendingRequest: false };
  }
  const row = rows[0];
  const pending = await tx.query(
    'SELECT id FROM "PlanChangeRequest" ' +
      `WHERE "tenantId" = $1 AND status = 'PENDING'::"PlanChangeRequestStatus" ` +
      "LIMIT 1",
    [tenantId],
  );

  let addOns: NonNullable<TrialReviewTenantRow["subscription"]>["addOns"] = [];
  if (row.sub_id !== null && row.sub_id !== undefined) {
    const addOnRows = await tx.query(
      'SELECT sa.id, sa."subscriptionId", sa."addOnId", ' +
        `(sa."startedAt" AT TIME ZONE 'UTC') AS "startedAt", ` +
        `(sa."endedAt" AT TIME ZONE 'UTC') AS "endedAt", ` +
        'sa."trialGranted", sa.quantity, ' +
        `(sa."confirmedAt" AT TIME ZONE 'UTC') AS "confirmedAt", ` +
        'ao.id AS "ao_id", ao.slug AS "ao_slug", ao.name AS "ao_name", ' +
        'ao.price::text AS "ao_price", ao.currency AS "ao_currency" ' +
        'FROM "SubscriptionAddOn" sa ' +
        'JOIN "AddOn" ao ON ao.id = sa."addOnId" ' +
        'WHERE sa."subscriptionId" = $1 ' +
        'AND sa."trialGranted" = true AND sa."endedAt" IS NULL ' +
        'ORDER BY ao."sortOrder" ASC, ao.id ASC',
      [row.sub_id],
    );
    addOns = addOnRows.map((ao) => ({
      id: ao.id as string,
      subscriptionId: ao.subscriptionId as string,
      addOnId: ao.addOnId as string,
      startedAt: toDate(ao.startedAt),
      endedAt: toDateOrNull(ao.endedAt),
      trialGranted: ao.trialGranted as boolean,
      quantity: ao.quantity as number,
      confirmedAt: toDateOrNull(ao.confirmedAt),
      addOn: {
        id: ao.ao_id as string,
        slug: ao.ao_slug as string,
        name: ao.ao_name as string,
        price: new BigNumber(String(ao.ao_price)),
        currency: ao.ao_currency as string,
      },
    }));
  }

  return {
    tenant: {
      id: row.id as string,
      name: row.name as string,
      graceEndsAt: toDateOrNull(row.graceEndsAt),
      subscription:
        row.sub_id === null || row.sub_id === undefined
          ? null
          : {
              status: row.sub_status as string,
              trialEndsAt: toDateOrNull(row.sub_trialEndsAt),
              addOns,
            },
      planVersion:
        row.plan_name === null || row.plan_name === undefined
          ? null
          : {
              plan: {
                name: row.plan_name as string,
                slug: row.plan_slug as string,
              },
            },
    },
    hasPendingRequest: pending.length > 0,
  };
}

/**
 * plan-change-requests.writes (platform P4-E): SAFE writes only —
 * create (the INSERT alone; every money decision read that derives
 * paymentStatus/coupon/proof stays pinned on Prisma in the service)
 * and reject (the cancel-type claim). PINNED on Prisma: apply
 * (claim/rollback/finalize + changePlan billing), approvePayment
 * (payment verification + apply), amountDueFor. Caller runs these
 * inside withPlatform operationClass 'write' with an audit
 * descriptor (D1 fail-closed).
 */

export interface InsertPlanChangeRequestInput {
  /** Client-generated UUID (Prisma @default(uuid()) is client-side). */
  id: string;
  tenantId: string;
  targetPlanId: string;
  targetPlanVersionId: string;
  note: string | null;
  paymentStatus: string;
  paymentProofId: string | null;
  couponCode: string | null;
  requestedAddOnIds: string[];
  addOnChoiceMade: boolean;
  requestedBy: string | null;
}

/**
 * INSERT one PENDING request, RETURNING the exact Prisma
 * VIEW_INCLUDE shape (scalars + targetPlan {name}) via a CTE join.
 * createdAt/updatedAt stamped (now() AT TIME ZONE 'UTC') — the
 * naive timestamp(3) UTC wall time Prisma writes (@updatedAt has
 * no DB default, so it must be supplied).
 */
export async function insertPlanChangeRequest(
  tx: PlatformTx,
  input: InsertPlanChangeRequestInput,
): Promise<PlanChangeRequestRow> {
  const rows = await tx.query(
    `WITH r AS (` +
      `INSERT INTO "PlanChangeRequest" (` +
      `id, "tenantId", "targetPlanId", "targetPlanVersionId", status, ` +
      `note, "rejectionReason", "requestedAddOnIds", "addOnChoiceMade", ` +
      `"requestedBy", "decidedBy", "decidedAt", "paymentStatus", ` +
      `"paymentProofId", "couponCode", "createdAt", "updatedAt") ` +
      `VALUES ($1, $2, $3, $4, 'PENDING'::"PlanChangeRequestStatus", ` +
      `$5, NULL, $6, $7, $8, NULL, NULL, $9, $10, $11, ` +
      `(now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC')) ` +
      `RETURNING *) ` +
      `SELECT ${REQUEST_COLUMNS} FROM r ` +
      `JOIN "Plan" tp ON tp.id = r."targetPlanId"`,
    [
      input.id,
      input.tenantId,
      input.targetPlanId,
      input.targetPlanVersionId,
      input.note,
      input.requestedAddOnIds,
      input.addOnChoiceMade,
      input.requestedBy,
      input.paymentStatus,
      input.paymentProofId,
      input.couponCode,
    ],
  );
  return mapRequestRow(rows[0]);
}

/**
 * Reject claim+finalize in one conditional UPDATE (the Prisma
 * updateMany): only a still-PENDING, unclaimed row transitions, so
 * a concurrent apply/reject loses. Returns false on a lost claim
 * (caller 409s inside the tx; no audit row lands). decidedAt and
 * the @updatedAt bump share the caller's instant.
 */
export async function rejectPlanChangeRequest(
  tx: PlatformTx,
  input: {
    id: string;
    reason: string;
    decidedBy: string | null;
    decidedAt: Date;
  },
): Promise<boolean> {
  const rows = await tx.query(
    `UPDATE "PlanChangeRequest" SET ` +
      `status = 'REJECTED'::"PlanChangeRequestStatus", ` +
      `"rejectionReason" = $2, "decidedBy" = $3, ` +
      `"decidedAt" = ($4::timestamptz AT TIME ZONE 'UTC'), ` +
      `"updatedAt" = ($4::timestamptz AT TIME ZONE 'UTC') ` +
      `WHERE id = $1 AND status = 'PENDING'::"PlanChangeRequestStatus" ` +
      `AND "decidedAt" IS NULL RETURNING id`,
    [input.id, input.reason, input.decidedBy, input.decidedAt.toISOString()],
  );
  return rows.length > 0;
}

/**
 * Add-on resolution shared by the console list and single-row read.
 * Exported (P8-D) as the tx form of the service's pinned Prisma
 * resolveRequestedAddOns: converted callers (reject, apply
 * since P9-C, console list) resolve on their own tx here.
 */
export async function resolveRequestedAddOnRows(
  tx: PlatformTx,
  ids: string[],
): Promise<RequestedAddOnRow[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  ids = unique;
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(", ");
  const addOnRows = await tx.query(
    `SELECT id, name, price::text AS price, currency FROM "AddOn" ` +
      `WHERE id IN (${placeholders}) ORDER BY id ASC`,
    ids,
  );
  return addOnRows.map((row) => ({
    id: row.id as string,
    name: row.name as string,
    price: new BigNumber(String(row.price)),
    currency: row.currency as string,
  }));
}

/**
 * Single console row (CONSOLE_INCLUDE shape) + add-on resolution on
 * the same tx, or null. Used by the reject write closure for its
 * guard read and post-claim re-read.
 */
export async function consolePlanChangeRequest(
  tx: PlatformTx,
  id: string,
): Promise<{
  row: ConsolePlanChangeRequestRow;
  addOnRows: RequestedAddOnRow[];
} | null> {
  const rows = await tx.query(
    `SELECT ${CONSOLE_COLUMNS} ${CONSOLE_FROM} WHERE r.id = $1 LIMIT 1`,
    [id],
  );
  if (rows.length === 0) return null;
  const row = mapConsoleRow(rows[0]);
  return { row, addOnRows: await resolveRequestedAddOnRows(
      tx,
      row.addOnChoiceMade ? row.requestedAddOnIds : [],
    ) };
}

/**
 * plan-change-requests.money (platform P8-D): whole-op money legs
 * on ONE PlatformTx — create (all six shared pre-reads + coupon
 * validation via billing's exported couponValidationRows(tx) +
 * INSERT) and approvePayment's payment-approval leg (guard read
 * FOR UPDATE + amountDueFor's four reads + proof/PAID-invoice
 * verification + conditional paymentStatus claim). Caller runs
 * these inside withPlatform operationClass 'money' with a D1 audit
 * descriptor (fail-closed); a thrown guard rolls the tx back, so
 * no audit row lands on a refused create/approval.
 *
 * apply() converted in P9-C (applyPlanChangeRequestRow below)
 * against the locally-declared changePlanRow(tx) interface
 * (billing/change-plan-row.ts; batch B concurrent, coordinator
 * wires). Flag ON without changePlanRow fails closed pre-tx —
 * converting claim/finalize around a Prisma changePlan would
 * split one money operation across two pools; refused.
 * approvePayment still commits its approval leg first (exactly
 * the commit boundary the Prisma path already has: paymentStatus
 * + audit commit BEFORE apply runs), then apply() runs its own
 * whole-op tx. See service header for coordinator registration.
 *
 * Money (DEC-13): exact bignumber.js end-to-end. Prices/proof/
 * invoice totals travel ::text; amount-due and coupon discount
 * are computed exact and rounded ONCE HALF_UP to 2dp. The Prisma
 * path floats (Math.round(x*100)/100, offers.discountFor); the
 * only divergence is a >2dp intermediate (PERCENT coupon on a
 * 2dp price), pinned in the golden. Error messages/order mirror
 * the Prisma service exactly, including approvePayment's
 * amountDue=0 quirk (no proof + zero due is still unverified).
 */

const bn = (text: string): BigNumber => new BigNumber(text);
const text2 = (value: BigNumber): string =>
  value.decimalPlaces(2, BigNumber.ROUND_HALF_UP).toFixed(2);

/** Exact coupon discount on a subtotal (offers.discountFor parity,
 * never above the subtotal; PERCENT rounds once HALF_UP). */
export function couponDiscountText(
  coupon: { type: string; value: unknown },
  subtotalText: string,
): string {
  const subtotal = bn(subtotalText);
  const raw =
    coupon.type === "PERCENT"
      ? subtotal.multipliedBy(bn(String(coupon.value))).dividedBy(100)
      : bn(String(coupon.value));
  return text2(BigNumber.minimum(raw, subtotal));
}

export interface CreatePlanChangeRequestMoneyInput {
  id: string;
  tenantId: string;
  targetPlanId: string;
  note: string | null;
  requestedBy: string | null;
  addOnIds?: string[];
  payment?: { method: "manual" | "verified"; proofId?: string };
  couponCode?: string;
  /** OffersService wired (service @Optional): a couponCode without
   * it fails closed, exactly as the Prisma path. */
  couponsAvailable: boolean;
}

export interface CreatePlanChangeRequestMoneyResult {
  row: PlanChangeRequestRow;
  couponDiscountText: string | null;
  amountDueText: string;
  paymentStatus: string;
  couponCode: string | null;
}

/**
 * Create whole-op: advisory xact lock per tenant serialises the
 * pending-check + INSERT (Prisma raced two creates into two
 * PENDING rows — no unique constraint backs the check; divergence
 * pinned in the golden), then every decision read and the INSERT
 * run on this tx. Validation order/errors = Prisma create().
 */
export async function createPlanChangeRequestRow(
  tx: PlatformTx,
  input: CreatePlanChangeRequestMoneyInput,
): Promise<CreatePlanChangeRequestMoneyResult> {
  await tx.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [`plan-change-requests.create:${input.tenantId}`],
  );
  const tenantRows = await tx.query(
    'SELECT t.id, t."planVersionId", pv.price::text AS "currentPrice" ' +
      'FROM "Tenant" t ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId" ' +
      "WHERE t.id = $1 LIMIT 1",
    [input.tenantId],
  );
  if (tenantRows.length === 0) {
    throw new NotFoundException("Tenant not found");
  }
  const tenant = tenantRows[0];

  const planRows = await tx.query(
    'SELECT id, name, "isActive", "isPublic" FROM "Plan" WHERE id = $1 LIMIT 1',
    [input.targetPlanId],
  );
  if (planRows.length === 0) {
    throw new BadRequestException("Plan not found");
  }
  const plan = planRows[0];
  if (!plan.isActive || !plan.isPublic) {
    throw new BadRequestException(
      "This plan is not available for plan change requests",
    );
  }

  const versionRows = await tx.query(
    'SELECT id, price::text AS price FROM "PlanVersion" ' +
      'WHERE "planId" = $1 AND "archivedAt" IS NULL ' +
      "ORDER BY version DESC LIMIT 1",
    [plan.id],
  );
  if (versionRows.length === 0) {
    throw new BadRequestException("This plan has no active version");
  }
  const version = versionRows[0];

  if (tenant.planVersionId && tenant.planVersionId === version.id) {
    throw new BadRequestException("This tenant is already on this plan");
  }

  const amountDue = bn(String(version.price)).minus(
    bn(tenant.currentPrice === null ? "0" : String(tenant.currentPrice)),
  );
  const amountDueText = text2(amountDue);
  let paymentStatus = "NOT_REQUIRED";
  let paymentProofId: string | null = null;
  if (amountDue.isGreaterThan(0)) {
    if (input.payment?.method === "verified") {
      throw new BadRequestException(
        "Automatic payment verification is not available yet — submit a manual payment proof instead",
      );
    }
    paymentStatus = "PENDING_APPROVAL";
    if (input.payment?.proofId) {
      const proofRows = await tx.query(
        'SELECT id, "tenantId", status FROM "PaymentProof" WHERE id = $1 LIMIT 1',
        [input.payment.proofId],
      );
      const proof = proofRows[0];
      if (!proof || proof.tenantId !== input.tenantId) {
        throw new BadRequestException(
          "Payment proof not found for this tenant",
        );
      }
      paymentProofId = proof.id as string;
      if (proof.status === "APPROVED") paymentStatus = "APPROVED";
    }
  }

  let couponCode: string | null = null;
  let discountText: string | null = null;
  if (input.couponCode?.trim()) {
    if (!input.couponsAvailable) {
      throw new BadRequestException("Coupons are not available right now");
    }
    const normalized = input.couponCode.trim().toUpperCase();
    const { coupon, alreadyRedeemed } = await couponValidationRows(
      tx,
      normalized,
      input.tenantId,
    );
    // offers.validateCoupon parity: same order, same errors.
    if (!coupon) throw new NotFoundException("Coupon code not found");
    if (!coupon.isActive) {
      throw new BadRequestException("This coupon is not active");
    }
    if (
      coupon.expiresAt &&
      new Date(coupon.expiresAt as string).getTime() <= Date.now()
    ) {
      throw new BadRequestException("This coupon has expired");
    }
    if (
      coupon.maxRedemptions !== null &&
      (coupon.redeemedCount as number) >= (coupon.maxRedemptions as number)
    ) {
      throw new BadRequestException(
        "This coupon has reached its redemption limit",
      );
    }
    const planIds = (coupon.planIds as string[] | null) ?? [];
    if (planIds.length > 0 && !planIds.includes(plan.id as string)) {
      throw new BadRequestException("This coupon does not apply to this plan");
    }
    if (alreadyRedeemed) {
      throw new ConflictException(
        "This tenant has already redeemed this coupon",
      );
    }
    couponCode = coupon.code as string;
    discountText = couponDiscountText(
      { type: coupon.type as string, value: coupon.value },
      String(version.price),
    );
    if (
      amountDue.isGreaterThan(0) &&
      bn(discountText).isGreaterThanOrEqualTo(bn(amountDueText))
    ) {
      paymentStatus = "APPROVED";
    }
  }

  const pending = await tx.query(
    'SELECT id FROM "PlanChangeRequest" ' +
      `WHERE "tenantId" = $1 AND status = 'PENDING'::"PlanChangeRequestStatus" ` +
      "LIMIT 1",
    [input.tenantId],
  );
  if (pending.length > 0) {
    throw new ConflictException(
      "This tenant already has a pending plan change request",
    );
  }

  let requestedAddOnIds: string[] | null = null;
  if (input.addOnIds !== undefined) {
    const addOnRows = await tx.query(
      'SELECT sa."addOnId" FROM "Subscription" s ' +
        'JOIN "SubscriptionAddOn" sa ON sa."subscriptionId" = s.id ' +
        'WHERE s."tenantId" = $1 AND sa."trialGranted" = true ' +
        'AND sa."endedAt" IS NULL',
      [input.tenantId],
    );
    const attachable = new Set(addOnRows.map((row) => row.addOnId as string));
    const unknown = input.addOnIds.filter((id) => !attachable.has(id));
    if (unknown.length > 0) {
      throw new BadRequestException(
        "One or more selected add-ons are not part of this trial",
      );
    }
    requestedAddOnIds = [...new Set(input.addOnIds)];
  }

  const row = await insertPlanChangeRequest(tx, {
    id: input.id,
    tenantId: input.tenantId,
    targetPlanId: plan.id as string,
    targetPlanVersionId: version.id as string,
    note: input.note,
    paymentStatus,
    paymentProofId,
    couponCode,
    requestedAddOnIds: requestedAddOnIds ?? [],
    addOnChoiceMade: requestedAddOnIds !== null,
    requestedBy: input.requestedBy,
  });
  return {
    row,
    couponDiscountText: discountText,
    amountDueText,
    paymentStatus,
    couponCode,
  };
}

/**
 * amountDueFor on a tx: target price minus the tenant's CURRENT
 * version price (never below 0), minus the filed coupon's exact
 * discount on the target price (capped at the step-up; an expired
 * coupon still discounts here — Prisma parity, re-validation
 * happens at redemption). No discount when offers is unwired.
 */
export async function amountDueForRow(
  tx: PlatformTx,
  tenantId: string,
  targetPlanVersionId: string,
  couponsAvailable: boolean,
): Promise<string> {
  const tenantRows = await tx.query(
    'SELECT pv.price::text AS "currentPrice" FROM "Tenant" t ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId" ' +
      "WHERE t.id = $1 LIMIT 1",
    [tenantId],
  );
  const targetRows = await tx.query(
    'SELECT price::text AS price FROM "PlanVersion" WHERE id = $1 LIMIT 1',
    [targetPlanVersionId],
  );
  if (targetRows.length === 0) {
    throw new NotFoundException("Target plan version not found");
  }
  const targetPrice = String(targetRows[0].price);
  const currentPrice =
    tenantRows.length === 0 || tenantRows[0].currentPrice === null
      ? "0"
      : String(tenantRows[0].currentPrice);
  const stepUp = BigNumber.maximum(0, bn(targetPrice).minus(bn(currentPrice)));
  const stepUpText = text2(stepUp);

  const requestRows = await tx.query(
    'SELECT "couponCode" FROM "PlanChangeRequest" ' +
      'WHERE "tenantId" = $1 AND "targetPlanVersionId" = $2 ' +
      `AND status = 'PENDING'::"PlanChangeRequestStatus" ` +
      'ORDER BY "createdAt" DESC, id DESC LIMIT 1',
    [tenantId, targetPlanVersionId],
  );
  const filedCoupon = requestRows[0]?.couponCode as string | null;
  if (filedCoupon && couponsAvailable) {
    const couponRows = await tx.query(
      'SELECT type, value::text AS value FROM "Coupon" WHERE code = $1 LIMIT 1',
      [filedCoupon],
    );
    if (couponRows.length > 0) {
      const discount = couponDiscountText(
        {
          type: couponRows[0].type as string,
          value: couponRows[0].value,
        },
        targetPrice,
      );
      return text2(
        BigNumber.maximum(0, bn(stepUpText).minus(bn(discount))),
      );
    }
  }
  return stepUpText;
}

export interface ApprovePlanChangePaymentResult {
  tenantId: string;
  amountDueText: string;
}

/**
 * approvePayment leg: guard read FOR UPDATE (concurrent approves
 * serialise; the loser re-reads APPROVED and 409s — Prisma let
 * both update+audit and left the loser to apply's claim),
 * amountDueFor + proof/PAID-invoice verification exact, then the
 * conditional paymentStatus claim. Throws leave the tx (and its
 * audit) uncommitted. Caller then runs apply() (own tx).
 */
export async function approvePlanChangePaymentRow(
  tx: PlatformTx,
  id: string,
  couponsAvailable: boolean,
): Promise<ApprovePlanChangePaymentResult> {
  const rows = await tx.query(
    'SELECT id, "tenantId", "targetPlanVersionId", status, ' +
      '"paymentStatus", "paymentProofId" FROM "PlanChangeRequest" ' +
      "WHERE id = $1 FOR UPDATE",
    [id],
  );
  if (rows.length === 0) {
    throw new NotFoundException("Plan change request not found");
  }
  const existing = rows[0];
  if (existing.status !== "PENDING") {
    throw new ConflictException(
      "This plan change request has already been decided",
    );
  }
  if (existing.paymentStatus === "NOT_REQUIRED") {
    throw new BadRequestException(
      "No payment is required for this plan change",
    );
  }
  if (
    existing.paymentStatus === "APPROVED" ||
    existing.paymentStatus === "VERIFIED"
  ) {
    throw new ConflictException("This payment has already been approved");
  }

  const amountDueText = await amountDueForRow(
    tx,
    existing.tenantId as string,
    existing.targetPlanVersionId as string,
    couponsAvailable,
  );
  let verified = false;
  if (existing.paymentProofId) {
    const proofRows = await tx.query(
      'SELECT status, amount::text AS amount FROM "PaymentProof" WHERE id = $1 LIMIT 1',
      [existing.paymentProofId],
    );
    const proof = proofRows[0];
    verified =
      !!proof &&
      proof.status === "APPROVED" &&
      bn(String(proof.amount)).isGreaterThanOrEqualTo(bn(amountDueText));
  }
  if (!verified && bn(amountDueText).isGreaterThan(0)) {
    const paid = await tx.query(
      'SELECT id FROM "Invoice" WHERE "tenantId" = $1 ' +
        `AND status = 'PAID'::"InvoiceStatus" AND total >= $2::numeric ` +
        "LIMIT 1",
      [existing.tenantId, amountDueText],
    );
    verified = paid.length > 0;
  }
  if (!verified) {
    throw new ConflictException(
      "No approved payment found for this plan change — approve the payment proof or wait for the invoice to be paid",
    );
  }
  const claimed = await tx.query(
    `UPDATE "PlanChangeRequest" SET ` +
      `"paymentStatus" = 'APPROVED'::"PlanChangePaymentStatus", ` +
      `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
      `WHERE id = $1 AND status = 'PENDING'::"PlanChangeRequestStatus" ` +
      `AND "paymentStatus" = 'PENDING_APPROVAL'::"PlanChangePaymentStatus" ` +
      `RETURNING id`,
    [id],
  );
  if (claimed.length === 0) {
    throw new ConflictException(
      "This plan change request has already been decided",
    );
  }
  return {
    tenantId: existing.tenantId as string,
    amountDueText,
  };
}

export interface ApplyPlanChangeRequestResult {
  row: ConsolePlanChangeRequestRow;
  addOnRows: RequestedAddOnRow[];
  tenantId: string;
  targetPlanVersionId: string;
  effectiveAt: "immediate" | "next_period";
  requestedAddOnIds: string[] | null;
  addOnChoiceMade: boolean;
  /** changePlanRow post-commit intents, run by the caller. */
  afterCommit?: () => Promise<void>;
}

/**
 * apply() whole-op (platform P9-C, plan-change-requests.money):
 * guard read FOR UPDATE + claim + changePlanRow(tx) + APPLIED
 * finalize + console re-read, ONE tx. The Prisma path claimed in
 * one commit, ran changePlan in its own $transaction, then
 * finalized — a crash stranded a claimed-but-PENDING row and a
 * changePlan failure needed a claim-rollback write. Here a throw
 * anywhere (including inside changePlanRow) rolls the claim back
 * with everything else: the request is a clean PENDING again and
 * no audit row lands. Atomicity gain, pinned in the golden.
 *
 * Guard order/messages mirror Prisma apply() exactly: 404,
 * already-decided 409, payment-not-approved 409, lost-claim 409.
 * The claim stays a conditional UPDATE (decidedAt IS NULL) even
 * under FOR UPDATE so a concurrent reject's conditional claim
 * loses against the committed decidedAt exactly as before.
 *
 * `prepared` is the opaque prepareChangePlanRow result (external
 * usage fetch) the caller computed pre-tx; undefined when batch B
 * exposes no prepare leg.
 */
export async function applyPlanChangeRequestRow(
  tx: PlatformTx,
  id: string,
  dto: { effectiveAt?: "immediate" | "next_period" },
  actorId: string | undefined,
  changePlanRow: ChangePlanRowFn,
  prepared?: unknown,
): Promise<ApplyPlanChangeRequestResult> {
  const rows = await tx.query(
    'SELECT id, "tenantId", "targetPlanVersionId", status, ' +
      '"paymentStatus", "couponCode", "requestedAddOnIds", ' +
      '"addOnChoiceMade" FROM "PlanChangeRequest" ' +
      "WHERE id = $1 FOR UPDATE",
    [id],
  );
  if (rows.length === 0) {
    throw new NotFoundException("Plan change request not found");
  }
  const existing = rows[0];
  if (existing.status !== "PENDING") {
    throw new ConflictException(
      "This plan change request has already been decided",
    );
  }
  if (existing.paymentStatus === "PENDING_APPROVAL") {
    throw new ConflictException(
      "Payment not yet approved — the operator must approve the payment first",
    );
  }

  const claimedAt = new Date();
  const claimed = await tx.query(
    `UPDATE "PlanChangeRequest" SET "decidedBy" = $2, ` +
      `"decidedAt" = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
      `"updatedAt" = ($3::timestamptz AT TIME ZONE 'UTC') ` +
      `WHERE id = $1 AND status = 'PENDING'::"PlanChangeRequestStatus" ` +
      `AND "decidedAt" IS NULL RETURNING id`,
    [id, actorId ?? null, claimedAt.toISOString()],
  );
  if (claimed.length === 0) {
    throw new ConflictException(
      "This plan change request has already been decided",
    );
  }

  const addOnChoiceMade = existing.addOnChoiceMade as boolean;
  const requestedAddOnIds = addOnChoiceMade
    ? ((existing.requestedAddOnIds as string[] | null) ?? [])
    : null;
  const planChange: ChangePlanRowResult = await changePlanRow(
    tx,
    existing.tenantId as string,
    {
      planVersionId: existing.targetPlanVersionId as string,
      effectiveAt: dto.effectiveAt,
      // The flag — never the list's emptiness — decides (Prisma
      // apply parity): no choice leaves trial add-ons untouched.
      keepAddOnIds: requestedAddOnIds ?? undefined,
      couponCode: (existing.couponCode as string | null) ?? undefined,
    },
    actorId,
    prepared,
  );

  const finalized = await tx.query(
    `UPDATE "PlanChangeRequest" SET ` +
      `status = 'APPLIED'::"PlanChangeRequestStatus", ` +
      `"updatedAt" = (now() AT TIME ZONE 'UTC') ` +
      `WHERE id = $1 AND status = 'PENDING'::"PlanChangeRequestStatus" ` +
      `RETURNING id`,
    [id],
  );
  if (finalized.length === 0) {
    throw new ConflictException(
      "This plan change request has already been decided",
    );
  }

  const decided = await consolePlanChangeRequest(tx, id);
  if (!decided) {
    throw new NotFoundException("Plan change request not found");
  }
  return {
    row: decided.row,
    addOnRows: decided.addOnRows,
    tenantId: existing.tenantId as string,
    targetPlanVersionId: existing.targetPlanVersionId as string,
    effectiveAt: dto.effectiveAt ?? "immediate",
    requestedAddOnIds,
    addOnChoiceMade,
    afterCommit: planChange?.afterCommit,
  };
}
