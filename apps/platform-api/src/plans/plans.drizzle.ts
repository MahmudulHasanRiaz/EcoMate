import { randomUUID } from "node:crypto";
import { BadRequestException } from "@nestjs/common";
import BigNumber from "bignumber.js";
import type { PlatformTx } from "../database";

/**
 * Drizzle/SQL-first read path for platform plans (plans.reads, P2-A;
 * follows the leads.reads pilot pattern). Pure functions on a
 * PlatformTx the caller minted via withPlatform — this file opens no
 * pool, holds no flag logic, and never falls back to Prisma on error
 * (flag-off is the rollback; PlansService wires the dual-path
 * selection). Parameterized pure SQL only ($1 placeholders,
 * Rust/SQLx-shareable); no raw-SQL escape hatch, no bare pool.
 *
 * Shape contract: exact Prisma shape of the reads replaced —
 * PlansService.list/detail (plan + versions orderBy version desc),
 * scalar pre-write reads (plan by id/slug, latest version,
 * version + plan select for set-default / apply, current default
 * {id}, affected subscriptions + tenant{id,name,slug} select), and
 * assertPaygSafeRate's active plans {slug, versions take 1
 * {pricing}}. All scalar columns, camelCase quoted (platform schema
 * has no @map/@@map: "Plan", "PlanVersion", "Subscription",
 * "Tenant" verbatim). Includes assembled from batch queries on the
 * SAME tx. Public plans/add-ons converted P10-D at the bottom
 * (plans.public-reads closure / plans.public-read SYSTEM
 * purpose; coordinator registration pending, guarded
 * fail-to-Prisma in PublicPlansController).
 *
 * Secrets: none exist on Plan/PlanVersion/Subscription/Tenant
 * selects used here; nothing secret is selected.
 *
 * Dates: DateTime columns are timestamp(3) without time zone, wall
 * time = UTC (Prisma's reading). `(col AT TIME ZONE 'UTC')`
 * reproduces that instant as timestamptz on any host/session TZ
 * (leads convention); the mapper normalises to Date objects even if
 * a driver/fake returns UTC text.
 *
 * Decimals: pg returns numeric as text ("1500.00"); Prisma returns a
 * Decimal whose JSON form normalises trailing zeros ("1500"), and
 * PlansService then normalises price to a JSON number via
 * normalizePlanPrices/decimalToNumber (Number(...) either way). The
 * mapper applies String(Number(v)) so the pre-normalisation shape
 * matches Prisma's exactly (Decimal(12,2) cents fit a double).
 *
 * Deliberate divergences (ordering only where Prisma left it
 * unspecified): plans sortOrder ASC, createdAt ASC, id ASC (Prisma:
 * sortOrder/createdAt alone); versions version DESC, id DESC
 * (version is unique per plan, tiebreaker is belt-and-braces);
 * affected subscriptions createdAt ASC, id ASC (Prisma: no orderBy);
 * active-plan rates sortOrder ASC, createdAt ASC, id ASC (Prisma:
 * no orderBy; the PAYG check is order-insensitive).
 */

export type PlanRow = Record<string, unknown> & {
  id: string;
  slug: string;
};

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

/** Prisma Decimal JSON-string form (see header). */
function decimalString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(Number(value));
}

function columns(
  prefix: string,
  plain: string[],
  dates: string[] = [],
): string {
  const parts = plain.map((name) => `${prefix}"${name}"`);
  for (const name of dates) {
    parts.push(`(${prefix}"${name}" AT TIME ZONE 'UTC') AS "${name}"`);
  }
  return parts.join(", ");
}

const PLAN_COLUMNS = columns(
  "p.",
  [
    "id",
    "slug",
    "name",
    "description",
    "isActive",
    "isPublic",
    "isFree",
    "sortOrder",
    "badge",
  ],
  ["createdAt", "updatedAt"],
);

function mapPlan(row: Record<string, unknown>): PlanRow {
  return {
    id: row.id as string,
    slug: row.slug as string,
    name: row.name as string,
    description: row.description as string | null,
    isActive: row.isActive as boolean,
    isPublic: row.isPublic as boolean,
    isFree: row.isFree as boolean,
    sortOrder: row.sortOrder as number,
    badge: row.badge as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const PLAN_VERSION_COLUMNS = columns(
  "pv.",
  [
    "id",
    "planId",
    "version",
    "price",
    "currency",
    "interval",
    "intervalDays",
    "trialDays",
    "features",
    "limits",
    "pricing",
    "graceDays",
    "isDefault",
  ],
  ["effectiveFrom", "archivedAt", "createdAt", "updatedAt"],
);

function mapPlanVersion(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    planId: row.planId,
    version: row.version,
    price: decimalString(row.price),
    currency: row.currency,
    interval: row.interval,
    intervalDays: row.intervalDays,
    trialDays: row.trialDays,
    features: row.features,
    limits: row.limits,
    pricing: row.pricing,
    graceDays: row.graceDays,
    effectiveFrom: toDate(row.effectiveFrom),
    archivedAt: toDateOrNull(row.archivedAt),
    isDefault: row.isDefault,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

function placeholders(count: number, offset = 0): string {
  return Array.from({ length: count }, (_, i) => `$${offset + i + 1}`).join(
    ", ",
  );
}

async function versionsForPlans(
  tx: PlatformTx,
  planIds: string[],
): Promise<Map<string, Record<string, unknown>[]>> {
  const byPlan = new Map<string, Record<string, unknown>[]>();
  if (planIds.length === 0) return byPlan;
  const rows = await tx.query(
    `SELECT ${PLAN_VERSION_COLUMNS} FROM "PlanVersion" pv ` +
      `WHERE pv."planId" IN (${placeholders(planIds.length)}) ` +
      `ORDER BY pv.version DESC, pv.id DESC`,
    planIds,
  );
  for (const row of rows) {
    const list = byPlan.get(row.planId as string) ?? [];
    list.push(mapPlanVersion(row));
    byPlan.set(row.planId as string, list);
  }
  return byPlan;
}

/** All plans with versions (console list), Prisma order + tiebreak. */
export async function listPlans(
  tx: PlatformTx,
): Promise<Record<string, unknown>[]> {
  const rows = await tx.query(
    `SELECT ${PLAN_COLUMNS} FROM "Plan" p ` +
      `ORDER BY p."sortOrder" ASC, p."createdAt" ASC, p.id ASC`,
  );
  const plans = rows.map(mapPlan);
  const versions = await versionsForPlans(
    tx,
    plans.map((plan) => plan.id),
  );
  return plans.map((plan) => ({
    ...plan,
    versions: versions.get(plan.id) ?? [],
  }));
}

/** Single plan with versions, or null (caller throws 404). */
export async function detailPlan(
  tx: PlatformTx,
  id: string,
): Promise<Record<string, unknown> | null> {
  const rows = await tx.query(
    `SELECT ${PLAN_COLUMNS} FROM "Plan" p WHERE p.id = $1 LIMIT 1`,
    [id],
  );
  if (rows.length === 0) return null;
  const plan = mapPlan(rows[0]);
  const versions = await versionsForPlans(tx, [id]);
  return { ...plan, versions: versions.get(id) ?? [] };
}

/** Scalar plan by id (pre-write guard reads), or null. */
export async function planById(
  tx: PlatformTx,
  id: string,
): Promise<PlanRow | null> {
  const rows = await tx.query(
    `SELECT ${PLAN_COLUMNS} FROM "Plan" p WHERE p.id = $1 LIMIT 1`,
    [id],
  );
  return rows.length > 0 ? mapPlan(rows[0]) : null;
}

/** Scalar plan by slug (create conflict check), or null. */
export async function planBySlug(
  tx: PlatformTx,
  slug: string,
): Promise<PlanRow | null> {
  const rows = await tx.query(
    `SELECT ${PLAN_COLUMNS} FROM "Plan" p WHERE p.slug = $1 LIMIT 1`,
    [slug],
  );
  return rows.length > 0 ? mapPlan(rows[0]) : null;
}

/** Latest version of a plan (add-version inheritance), or null. */
export async function latestPlanVersion(
  tx: PlatformTx,
  planId: string,
): Promise<Record<string, unknown> | null> {
  const rows = await tx.query(
    `SELECT ${PLAN_VERSION_COLUMNS} FROM "PlanVersion" pv ` +
      `WHERE pv."planId" = $1 ORDER BY pv.version DESC, pv.id DESC LIMIT 1`,
    [planId],
  );
  return rows.length > 0 ? mapPlanVersion(rows[0]) : null;
}

/**
 * assertPaygSafeRate shape: active plans {slug, versions: [{pricing}]
 * | []} — latest version's pricing only, via LATERAL take-1.
 */
export async function activePlanRates(
  tx: PlatformTx,
): Promise<Array<{ slug: string; versions: Array<{ pricing: unknown }> }>> {
  const rows = await tx.query(
    `SELECT p.slug AS slug, lv.pricing AS "latestPricing" ` +
      `FROM "Plan" p LEFT JOIN LATERAL (` +
      `SELECT pv.pricing FROM "PlanVersion" pv WHERE pv."planId" = p.id ` +
      `ORDER BY pv.version DESC, pv.id DESC LIMIT 1` +
      `) lv ON true ` +
      `WHERE p."isActive" = true ` +
      `ORDER BY p."sortOrder" ASC, p."createdAt" ASC, p.id ASC`,
  );
  return rows.map((row) => ({
    slug: row.slug as string,
    versions:
      row.latestPricing === null || row.latestPricing === undefined
        ? []
        : [{ pricing: row.latestPricing }],
  }));
}

/**
 * Version + plan select for setDefaultVersion: plan {id, name,
 * isActive} exactly. Null when the version does not exist (caller
 * also checks planId match, as on the Prisma path).
 */
export async function planVersionForSetDefault(
  tx: PlatformTx,
  versionId: string,
): Promise<Record<string, unknown> | null> {
  const rows = await tx.query(
    `SELECT ${PLAN_VERSION_COLUMNS}, p.id AS "plan_id", p.name AS "plan_name", ` +
      `p."isActive" AS "plan_isActive" ` +
      `FROM "PlanVersion" pv JOIN "Plan" p ON p.id = pv."planId" ` +
      `WHERE pv.id = $1 LIMIT 1`,
    [versionId],
  );
  if (rows.length === 0) return null;
  return {
    ...mapPlanVersion(rows[0]),
    plan: {
      id: rows[0].plan_id,
      name: rows[0].plan_name,
      isActive: rows[0].plan_isActive,
    },
  };
}

/** Current signup-default version {id} exactly, or null. */
export async function currentDefaultVersion(
  tx: PlatformTx,
): Promise<{ id: string } | null> {
  const rows = await tx.query(
    `SELECT pv.id FROM "PlanVersion" pv WHERE pv."isDefault" = true LIMIT 1`,
  );
  return rows.length > 0 ? { id: rows[0].id as string } : null;
}

/**
 * Version + plan select for applyVersion: plan {id, name} exactly.
 * Null when the version does not exist.
 */
export async function planVersionForApply(
  tx: PlatformTx,
  versionId: string,
): Promise<Record<string, unknown> | null> {
  const rows = await tx.query(
    `SELECT ${PLAN_VERSION_COLUMNS}, p.id AS "plan_id", p.name AS "plan_name" ` +
      `FROM "PlanVersion" pv JOIN "Plan" p ON p.id = pv."planId" ` +
      `WHERE pv.id = $1 LIMIT 1`,
    [versionId],
  );
  if (rows.length === 0) return null;
  return {
    ...mapPlanVersion(rows[0]),
    plan: { id: rows[0].plan_id, name: rows[0].plan_name },
  };
}

const SUBSCRIPTION_COLUMNS = columns(
  "s.",
  [
    "id",
    "tenantId",
    "planVersionId",
    "status",
    "cancelAtPeriodEnd",
    "pendingPlanVersionId",
    "entitlementsSnapshot",
    "freePeriodsRemaining",
  ],
  [
    "startedAt",
    "currentPeriodStart",
    "currentPeriodEnd",
    "trialEndsAt",
    "canceledAt",
    "endedAt",
    "pendingPlanEffectiveAt",
    "createdAt",
    "updatedAt",
  ],
);

function mapSubscription(
  row: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenantId,
    planVersionId: row.planVersionId,
    status: row.status,
    startedAt: toDate(row.startedAt),
    currentPeriodStart: toDate(row.currentPeriodStart),
    currentPeriodEnd: toDate(row.currentPeriodEnd),
    trialEndsAt: toDateOrNull(row.trialEndsAt),
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    canceledAt: toDateOrNull(row.canceledAt),
    endedAt: toDateOrNull(row.endedAt),
    pendingPlanVersionId: row.pendingPlanVersionId,
    pendingPlanEffectiveAt: toDateOrNull(row.pendingPlanEffectiveAt),
    entitlementsSnapshot: row.entitlementsSnapshot,
    freePeriodsRemaining: row.freePeriodsRemaining,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const AFFECTED_STATUSES = ["TRIAL", "ACTIVE", "PAST_DUE"] as const;

/**
 * applyVersion affected set: subscriptions on OTHER versions of the
 * same plan in TRIAL/ACTIVE/PAST_DUE, each with tenant {id, name,
 * slug} select exactly. Write loop: applyPlanVersionToSubscription
 * below (P11-C, plans.writes).
 */
export async function affectedSubscriptions(
  tx: PlatformTx,
  planId: string,
  versionId: string,
): Promise<Record<string, unknown>[]> {
  const params: unknown[] = [planId, versionId];
  const statuses = AFFECTED_STATUSES.map((status) => {
    params.push(status);
    return `$${params.length}::"SubscriptionStatus"`;
  }).join(", ");
  const rows = await tx.query(
    `SELECT ${SUBSCRIPTION_COLUMNS}, t.id AS "tenant_id", ` +
      `t.name AS "tenant_name", t.slug AS "tenant_slug" ` +
      `FROM "Subscription" s ` +
      `JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ` +
      `JOIN "Tenant" t ON t.id = s."tenantId" ` +
      `WHERE pv."planId" = $1 AND s."planVersionId" <> $2 ` +
      `AND s.status IN (${statuses}) ` +
      `ORDER BY s."createdAt" ASC, s.id ASC`,
    params,
  );
  return rows.map((row) => ({
    ...mapSubscription(row),
    tenant: { id: row.tenant_id, name: row.tenant_name, slug: row.tenant_slug },
  }));
}

/**
 * plans.writes (platform P4-E): SAFE NON-MONEY writes only —
 * plan metadata update/archive (name/description/isActive/isPublic/
 * isFree/sortOrder/badge; NO price/pricing/credit column is ever in
 * the SET list) and the signup-default flip (isDefault only).
 * create + addVersion converted in P6-D (see below).
 * applyVersion converted P11-C at the bottom (per-subscription
 * tx + per-tenant audit, exact Prisma loop shape). Caller runs these inside withPlatform
 * operationClass 'write' with an audit descriptor (D1 fail-closed:
 * audit failure rolls the mutation back).
 *
 * updatedAt: Prisma @updatedAt is client-side; SQL stamps
 * (now() AT TIME ZONE 'UTC') into the naive timestamp(3) column,
 * the same UTC wall time Prisma writes. setDefault preserves the
 * Prisma path exactly: advisory xact lock, clear-all WITHOUT an
 * updatedAt bump (the $executeRaw clear), then set WITH the bump
 * (the planVersion.update) — clear-then-set in separate statements
 * because Postgres checks the partial unique index per row.
 */

/** Metadata patch: whitelist columns only, undefined = untouched. */
export interface PlanMetadataPatch {
  name?: string;
  description?: string | null;
  isActive?: boolean;
  isPublic?: boolean;
  isFree?: boolean;
  sortOrder?: number;
  badge?: string | null;
}

const PLAN_METADATA_COLUMNS = [
  "name",
  "description",
  "isActive",
  "isPublic",
  "isFree",
  "sortOrder",
  "badge",
] as const;

const PLAN_RETURNING_COLUMNS = columns(
  "",
  [
    "id",
    "slug",
    "name",
    "description",
    "isActive",
    "isPublic",
    "isFree",
    "sortOrder",
    "badge",
  ],
  ["createdAt", "updatedAt"],
);

/**
 * Metadata UPDATE ... RETURNING the exact Prisma plan scalar shape,
 * or null when the row is gone (caller 404s inside the tx so the
 * audit descriptor never lands for a no-op). An empty patch still
 * bumps updatedAt, mirroring Prisma update({data:{}}).
 */
export async function updatePlanMetadata(
  tx: PlatformTx,
  planId: string,
  patch: PlanMetadataPatch,
): Promise<PlanRow | null> {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const column of PLAN_METADATA_COLUMNS) {
    const value = patch[column];
    if (value === undefined) continue;
    params.push(value);
    sets.push(`"${column}" = $${params.length}`);
  }
  sets.push(`"updatedAt" = (now() AT TIME ZONE 'UTC')`);
  params.push(planId);
  const rows = await tx.query(
    `UPDATE "Plan" SET ${sets.join(", ")} WHERE id = $${params.length} ` +
      `RETURNING ${PLAN_RETURNING_COLUMNS}`,
    params,
  );
  return rows.length > 0 ? mapPlan(rows[0]) : null;
}

/**
 * Signup-default flip: advisory lock + clear + set, one tx.
 * Returns false when the version row is gone — the caller MUST
 * throw inside the tx so the clear rolls back with it (a committed
 * clear with no set would leave no signup default). A concurrent
 * flip surfaces the partial-unique-index 23505 naming
 * PlanVersion_single_default_idx, as on the Prisma path.
 */
export async function setDefaultPlanVersion(
  tx: PlatformTx,
  versionId: string,
): Promise<boolean> {
  await tx.query(
    `SELECT pg_advisory_xact_lock(hashtext('ecomate:plan-version-default'))`,
  );
  await tx.query(
    `UPDATE "PlanVersion" SET "isDefault" = false WHERE "isDefault" = true`,
  );
  const rows = await tx.query(
    `UPDATE "PlanVersion" SET "isDefault" = true, ` +
      `"updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1 RETURNING id`,
    [versionId],
  );
  return rows.length > 0;
}

/**
 * plans.writes harder subset (platform P6-D): plan create (Plan +
 * version 1 in ONE tx) and addVersion (append-only version insert).
 * Money-config, not money-posting: price binds as exact decimal text
 * (bignumber from the number's shortest decimal text, rounded once
 * HALF_UP at the Decimal(12,2) column scale — DEC-13, billing.writes
 * moneyText precedent); pricing/limits bind ::jsonb; features ::text[].
 * applyVersion converted P11-C at the bottom. Caller runs inside withPlatform 'write' + audit
 * descriptor (D1 fail-closed). Slug/version unique races surface
 * SQLSTATE 23505 (Prisma: P2002) — the service pre-checks slug and
 * computes version from the latest row exactly as on the Prisma
 * path, so the race window is unchanged.
 */
export interface CreatePlanInput {
  slug: string;
  name: string;
  description?: string;
  isPublic: boolean;
  isFree: boolean;
  sortOrder: number;
  badge?: string;
  version: PlanVersionInput;
}

export interface PlanVersionInput {
  version: number;
  price: number;
  currency: string;
  interval: string;
  intervalDays?: number | null;
  trialDays: number;
  features: string[];
  limits: unknown;
  pricing: unknown;
  graceDays: number;
  effectiveFrom?: Date;
}

const PLAN_VERSION_RETURNING_COLUMNS = columns(
  "",
  [
    "id",
    "planId",
    "version",
    "price",
    "currency",
    "interval",
    "intervalDays",
    "trialDays",
    "features",
    "limits",
    "pricing",
    "graceDays",
    "isDefault",
  ],
  ["effectiveFrom", "archivedAt", "createdAt", "updatedAt"],
);

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, "");
}

/** Exact Decimal(12,2) bind text (DEC-13; billing moneyText shape). */
function moneyText(value: number): string {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new BadRequestException("Amount must be a finite number");
  }
  return new BigNumber(String(value))
    .decimalPlaces(2, BigNumber.ROUND_HALF_UP)
    .toFixed(2);
}

async function insertPlanVersion(
  tx: PlatformTx,
  planId: string,
  input: PlanVersionInput,
  now: Date,
): Promise<Record<string, unknown>> {
  const rows = await tx.query(
    'INSERT INTO "PlanVersion" (id, "planId", version, price, currency, ' +
      'interval, "intervalDays", "trialDays", features, limits, pricing, ' +
      '"graceDays", "effectiveFrom", "isDefault", "createdAt", "updatedAt") ' +
      "VALUES ($1, $2, $3, $4::numeric, $5, $6::\"BillingInterval\", $7, $8, " +
      "$9::text[], $10::jsonb, $11::jsonb, $12, $13, false, $14, $14) " +
      `RETURNING ${PLAN_VERSION_RETURNING_COLUMNS}`,
    [
      randomUUID(),
      planId,
      input.version,
      moneyText(input.price),
      input.currency,
      input.interval,
      input.intervalDays ?? null,
      input.trialDays,
      input.features,
      JSON.stringify(input.limits ?? {}),
      JSON.stringify(input.pricing ?? {}),
      input.graceDays,
      wallTime(input.effectiveFrom ?? now),
      wallTime(now),
    ],
  );
  return mapPlanVersion(rows[0]);
}

/** Plan + version 1, one tx; returns the Prisma create shape. */
export async function createPlanWithVersion(
  tx: PlatformTx,
  input: CreatePlanInput,
): Promise<Record<string, unknown>> {
  const now = new Date();
  const rows = await tx.query(
    'INSERT INTO "Plan" (id, slug, name, description, "isActive", ' +
      '"isPublic", "isFree", "sortOrder", badge, "createdAt", "updatedAt") ' +
      "VALUES ($1, $2, $3, $4, true, $5, $6, $7, $8, $9, $9) " +
      `RETURNING ${PLAN_RETURNING_COLUMNS}`,
    [
      randomUUID(),
      input.slug,
      input.name,
      input.description ?? null,
      input.isPublic,
      input.isFree,
      input.sortOrder,
      input.badge ?? null,
      wallTime(now),
    ],
  );
  const plan = mapPlan(rows[0]);
  const version = await insertPlanVersion(tx, plan.id, input.version, now);
  return { ...plan, versions: [version] };
}

/** Append one version; returns the Prisma create shape. */
export async function createPlanVersion(
  tx: PlatformTx,
  planId: string,
  input: PlanVersionInput,
): Promise<Record<string, unknown>> {
  return insertPlanVersion(tx, planId, input, new Date());
}

/**
 * Public catalogue reads (platform P10-D, closure
 * `plans.public-reads`, purpose `plans.public-read` —
 * SYSTEM-only public identity, no operator roles; coordinator
 * registration pending, guarded fail-to-Prisma in the
 * controller). Exact Prisma shapes of PublicPlansController:
 * active+public plans in sortOrder/createdAt order (+ id
 * tiebreaker) with versions take-1 latest, and active+public
 * add-ons. Money: price selected ::text exact (Decimal(12,2));
 * the controller's decimalToNumber normalises to the JSON
 * number contract exactly as on Prisma — no float arithmetic
 * here. Private/inactive rows never selected.
 */
export interface PublicPlanSqlRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  isFree: boolean;
  badge: string | null;
  sortOrder: number;
  versions: Array<Record<string, unknown>>;
}

export async function publicPlans(
  tx: PlatformTx,
): Promise<PublicPlanSqlRow[]> {
  const rows = await tx.query(
    `SELECT ${PLAN_COLUMNS} FROM "Plan" p ` +
      'WHERE p."isActive" = true AND p."isPublic" = true ' +
      'ORDER BY p."sortOrder" ASC, p."createdAt" ASC, p.id ASC',
  );
  const plans = rows.map(mapPlan);
  if (plans.length === 0) return [];
  // Latest version per plan only (Prisma versions take 1,
  // version DESC) via LATERAL — never fetch all versions.
  const versionRows = await tx.query(
    `SELECT ${PLAN_VERSION_COLUMNS} FROM "Plan" p ` +
      'JOIN LATERAL (' +
      'SELECT * FROM "PlanVersion" pv0 WHERE pv0."planId" = p.id ' +
      'ORDER BY pv0.version DESC, pv0.id DESC LIMIT 1' +
      ') pv ON true ' +
      'WHERE p."isActive" = true AND p."isPublic" = true',
  );
  const latestByPlan = new Map<string, Record<string, unknown>>();
  for (const row of versionRows) {
    latestByPlan.set(row.planId as string, mapPlanVersion(row));
  }
  return plans.map((plan) => ({
    id: plan.id,
    slug: plan.slug,
    name: plan.name as string,
    description: plan.description as string | null,
    isFree: plan.isFree as boolean,
    badge: plan.badge as string | null,
    sortOrder: plan.sortOrder as number,
    versions: latestByPlan.has(plan.id)
      ? [latestByPlan.get(plan.id) as Record<string, unknown>]
      : [],
  }));
}

export interface PublicAddOnSqlRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  price: string;
  currency: string;
  interval: string;
  intervalDays: number | null;
  features: string[];
  sortOrder: number;
}

export async function publicAddOns(
  tx: PlatformTx,
): Promise<PublicAddOnSqlRow[]> {
  const rows = await tx.query(
    'SELECT id, slug, name, description, price::text AS price, ' +
      'currency, interval, "intervalDays", features, "sortOrder" ' +
      'FROM "AddOn" WHERE "isActive" = true AND "isPublic" = true ' +
      'ORDER BY "sortOrder" ASC, "createdAt" ASC, id ASC',
  );
  return rows.map((row) => ({
    id: row.id as string,
    slug: row.slug as string,
    name: row.name as string,
    description: row.description as string | null,
    price: String(row.price),
    currency: row.currency as string,
    interval: row.interval as string,
    intervalDays: row.intervalDays as number | null,
    features: row.features as string[],
    sortOrder: row.sortOrder as number,
  }));
}

/**
 * applyVersion write leg (platform P11-C, plans.writes): ONE
 * subscription + its tenant move to the target version, exactly
 * the Prisma per-subscription $transaction pair (subscription
 * planVersionId + entitlementsSnapshot, tenant planVersionId).
 * The service loops one withPlatform tx per subscription with the
 * per-tenant audit descriptor in-tx (D1), so audit count,
 * per-subscription atomicity and mid-loop failure semantics
 * (earlier subscriptions stay applied) match Prisma exactly;
 * only the audit row now commits atomically with its mutation
 * instead of landing post-commit. No money column is written —
 * price/pricing live on the version row, untouched here.
 * updatedAt stamps the apply instant (Prisma @updatedAt).
 * A vanished subscription/tenant synthesises Prisma P2025 and
 * rolls the pair back, as the Prisma tx did.
 */
export async function applyPlanVersionToSubscription(
  tx: PlatformTx,
  input: {
    subscriptionId: string;
    tenantId: string;
    versionId: string;
    snapshot: unknown;
    now: Date;
  },
): Promise<void> {
  const nowWall = wallTime(input.now);
  const subscription = await tx.query(
    'UPDATE "Subscription" SET "planVersionId" = $2, ' +
      '"entitlementsSnapshot" = $3::jsonb, "updatedAt" = $4::timestamp ' +
      'WHERE id = $1 RETURNING id',
    [
      input.subscriptionId,
      input.versionId,
      JSON.stringify(input.snapshot),
      nowWall,
    ],
  );
  if (subscription.length === 0) {
    throw Object.assign(
      new Error('An operation failed because it depends on one or more records that were required but not found.'),
      { code: 'P2025' },
    );
  }
  const tenant = await tx.query(
    'UPDATE "Tenant" SET "planVersionId" = $2, ' +
      '"updatedAt" = $3::timestamp WHERE id = $1 RETURNING id',
    [input.tenantId, input.versionId, nowWall],
  );
  if (tenant.length === 0) {
    throw Object.assign(
      new Error('An operation failed because it depends on one or more records that were required but not found.'),
      { code: 'P2025' },
    );
  }
}
