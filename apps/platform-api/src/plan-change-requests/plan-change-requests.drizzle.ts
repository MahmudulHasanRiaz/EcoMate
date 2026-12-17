import type { PlatformTx } from "../database";
import { Prisma } from "../generated/prisma/client";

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
 * selected ::text and wrapped in Prisma.Decimal (byte-identical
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
  price: Prisma.Decimal;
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
  price: Prisma.Decimal;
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
        price: Prisma.Decimal;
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
      `ORDER BY r."createdAt" DESC, r.id DESC`,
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
              price: new Prisma.Decimal(String(row.pv_price)),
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
          `ORDER BY r."createdAt" DESC, r.id DESC`,
        [status],
      )
    : await tx.query(
        `SELECT ${CONSOLE_COLUMNS} ${CONSOLE_FROM} ` +
          `ORDER BY r."createdAt" DESC, r.id DESC`,
      );
  const mapped = rows.map(mapConsoleRow);
  return { rows: mapped, addOnRows: await resolveAddOnRows(tx, mapped) };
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
        price: new Prisma.Decimal(String(ao.ao_price)),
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

/** Add-on resolution shared by the console list and single-row read. */
async function resolveAddOnRows(
  tx: PlatformTx,
  rows: ConsolePlanChangeRequestRow[],
): Promise<RequestedAddOnRow[]> {
  const ids = [
    ...new Set(
      rows.flatMap((row) =>
        row.addOnChoiceMade ? row.requestedAddOnIds : [],
      ),
    ),
  ];
  if (ids.length === 0) return [];
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(", ");
  const addOnRows = await tx.query(
    `SELECT id, name, price::text AS price, currency FROM "AddOn" ` +
      `WHERE id IN (${placeholders}) ORDER BY id ASC`,
    ids,
  );
  return addOnRows.map((row) => ({
    id: row.id as string,
    name: row.name as string,
    price: new Prisma.Decimal(String(row.price)),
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
  return { row, addOnRows: await resolveAddOnRows(tx, [row]) };
}
