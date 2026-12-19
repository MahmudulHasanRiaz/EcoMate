import BigNumber from 'bignumber.js';
import {
  mintSystemContext,
  type ClosureFlagsService,
  type PlatformDatabaseService,
  type PlatformTx,
} from '../database';

/**
 * Drizzle/SQL-first read path for platform jobs (closure
 * `jobs.reads`, purpose `jobs.read`, platform P9-A; follows the
 * P7/P8 pattern). Pure functions on a PlatformTx minted via
 * withPlatform under SYSTEM identity (no operator roles — jobs
 * run on the hourly tick or an operator trigger that already
 * passed the controller guard; the scan itself is system work),
 * operationClass 'read' (READ ONLY tx, no audit row).
 * Parameterized pure SQL only ($1 placeholders,
 * Rust/SQLx-shareable). Secrets are never selected:
 * PlatformUser.passwordHash/mfa*, TenantDomain.verificationToken
 * stay out of every projection.
 *
 * Registered P9 integration: closure `jobs.reads` (env
 * PLATFORM_DRIZZLE_CLOSURE_JOBS_READS, OFF) + purpose `jobs.read`
 * (roles [] system-only, default 'read', context allowlist
 * ['read']) + env companions. Flag OFF = Prisma byte-identical;
 * jobsReadsEnabled() snapshot-guards fail-to-Prisma.
 *
 * CONVERTED (BillingJobsService + TlsHealthService +
 * EmailBalanceService.warnExpiringLots scan/decision reads):
 * trial-ending + expired-trial scans, renewal scan, reminder
 * invoice scan, grace/stale tenant scans, cancel-at-period-end
 * scan, ceiling scan, held-limit subscription lookup, ops
 * operator list, TLS domain scan, expiring email-lot scan,
 * InvoiceReminder dedupe existence (5 job sites + email warn),
 * existing trial/metered/fixed invoice guards, filed coupon
 * code lookup, metered add-on count, mid-cycle credit sum
 * (exact bignumber, rounding once — see midCycleCredit).
 *
 * Scan grain: each scan is its own READ ONLY tx and returns
 * before any mail/external call or write, exactly like the
 * Prisma findMany it replaces; per-row effects then run under
 * `jobs.sweeps` (writes) or their owning module's closure.
 * Ordering keeps the Prisma orderBy column and adds `id ASC`
 * as a unique tiebreaker (Prisma left ties unspecified);
 * operator/TLS scans had no Prisma orderBy and gain a stable
 * email/host order (mail/probe order only).
 */

export const JOBS_READS_CLOSURE = 'jobs.reads' as const;
export const JOBS_READ_PURPOSE = 'jobs.read' as const;

export interface JobsDeps {
  platformDb?: PlatformDatabaseService;
  closureFlags?: ClosureFlagsService;
}

/** Flag check, fail-to-Prisma (snapshot guard, P7/P8 shape). */
export function jobsReadsEnabled(deps: JobsDeps): boolean {
  if (!deps.platformDb || !deps.closureFlags) return false;
  const known = deps.closureFlags
    .snapshot()
    .some((state) => state.key === (JOBS_READS_CLOSURE as string));
  return known && deps.closureFlags.isEnabled(JOBS_READS_CLOSURE);
}

/** Run one jobs read closure under SYSTEM identity. */
export function runJobsRead<T>(
  deps: JobsDeps,
  job: string,
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  return deps.platformDb!.withPlatform(
    mintSystemContext({
      job,
      purpose: JOBS_READ_PURPOSE,
      operationClass: 'read',
    }),
    fn,
  );
}

/** Date -> Prisma timestamp(3) wall-time text (UTC, no zone). */
export function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, '');
}

/** timestamp(3) text (selected ::text) -> Date at the same instant. */
export function parseWall(value: string | null): Date | null {
  return value === null ? null : new Date(`${value}Z`);
}

function date(value: string | null): Date {
  const parsed = parseWall(value);
  if (!parsed) throw new Error('Expected non-null timestamp in jobs scan');
  return parsed;
}

export interface JobsTenantRef {
  id: string;
  name: string;
  ownerEmail: string;
  status: string;
}

export interface JobsPlanVersionRow {
  id: string;
  planId: string;
  version: number;
  /** Decimal text (Prisma returned a Decimal; Number() parity). */
  price: string;
  currency: string;
  interval: 'MONTHLY' | 'YEARLY' | 'CUSTOM' | 'ONE_TIME';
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
  plan: { id: string; name: string; slug: string; isFree: boolean };
}

const PLAN_VERSION_COLS = (alias: string, prefix: string) =>
  `${alias}.id AS "${prefix}_id", ${alias}."planId" AS "${prefix}_planId", ` +
  `${alias}.version AS "${prefix}_version", ${alias}.price::text AS "${prefix}_price", ` +
  `${alias}.currency AS "${prefix}_currency", ${alias}.interval::text AS "${prefix}_interval", ` +
  `${alias}."intervalDays" AS "${prefix}_intervalDays", ${alias}."trialDays" AS "${prefix}_trialDays", ` +
  `${alias}.features AS "${prefix}_features", ${alias}.limits AS "${prefix}_limits", ` +
  `${alias}.pricing AS "${prefix}_pricing", ${alias}."graceDays" AS "${prefix}_graceDays", ` +
  `${alias}."effectiveFrom"::text AS "${prefix}_effectiveFrom", ` +
  `${alias}."archivedAt"::text AS "${prefix}_archivedAt", ` +
  `${alias}."isDefault" AS "${prefix}_isDefault", ` +
  `${alias}."createdAt"::text AS "${prefix}_createdAt", ` +
  `${alias}."updatedAt"::text AS "${prefix}_updatedAt"`;

const PLAN_COLS = (alias: string, prefix: string) =>
  `${alias}.id AS "${prefix}_plan_id", ${alias}.name AS "${prefix}_plan_name", ` +
  `${alias}.slug AS "${prefix}_plan_slug", ${alias}."isFree" AS "${prefix}_plan_isFree"`;

function mapPlanVersion(
  row: Record<string, unknown>,
  prefix: string,
): JobsPlanVersionRow {
  const get = (field: string) => row[`${prefix}_${field}`];
  return {
    id: get('id') as string,
    planId: get('planId') as string,
    version: get('version') as number,
    price: get('price') as string,
    currency: get('currency') as string,
    interval: get('interval') as JobsPlanVersionRow['interval'],
    intervalDays: get('intervalDays') as number | null,
    trialDays: get('trialDays') as number,
    features: get('features') as string[],
    limits: get('limits'),
    pricing: get('pricing'),
    graceDays: get('graceDays') as number,
    effectiveFrom: date(get('effectiveFrom') as string),
    archivedAt: parseWall(get('archivedAt') as string | null),
    isDefault: get('isDefault') as boolean,
    createdAt: date(get('createdAt') as string),
    updatedAt: date(get('updatedAt') as string),
    plan: {
      id: row[`${prefix}_plan_id`] as string,
      name: row[`${prefix}_plan_name`] as string,
      slug: row[`${prefix}_plan_slug`] as string,
      isFree: row[`${prefix}_plan_isFree`] as boolean,
    },
  };
}

const TENANT_REF_COLS =
  't.id AS "tenant_id", t.name AS "tenant_name", ' +
  't."ownerEmail" AS "tenant_ownerEmail", t.status::text AS "tenant_status"';

function mapTenantRef(row: Record<string, unknown>): JobsTenantRef {
  return {
    id: row.tenant_id as string,
    name: row.tenant_name as string,
    ownerEmail: row.tenant_ownerEmail as string,
    status: row.tenant_status as string,
  };
}

// ── trial-expiry scans ─────────────────────────────────────────

export interface TrialEndingRow {
  id: string;
  tenantId: string;
  trialEndsAt: Date | null;
  tenant: JobsTenantRef;
  planVersion: JobsPlanVersionRow;
}

export async function trialEndingSubscriptions(
  tx: PlatformTx,
  now: Date,
  horizon: Date,
  batchSize: number,
): Promise<TrialEndingRow[]> {
  const rows = await tx.query(
    'SELECT s.id, s."tenantId", s."trialEndsAt"::text AS "trialEndsAt", ' +
      `${TENANT_REF_COLS}, ${PLAN_VERSION_COLS('pv', 'pv')}, ${PLAN_COLS('p', 'pv')} ` +
      'FROM "Subscription" s ' +
      'JOIN "Tenant" t ON t.id = s."tenantId" ' +
      'JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'JOIN "Plan" p ON p.id = pv."planId" ' +
      'WHERE t."isSystem" = false AND s.status = $1::"SubscriptionStatus" ' +
      'AND s."trialEndsAt" > $2::timestamp AND s."trialEndsAt" <= $3::timestamp ' +
      'ORDER BY s."trialEndsAt" ASC, s.id ASC LIMIT $4',
    ['TRIAL', wallTime(now), wallTime(horizon), batchSize],
  );
  return rows.map((row) => ({
    id: row.id as string,
    tenantId: row.tenantId as string,
    trialEndsAt: parseWall(row.trialEndsAt as string | null),
    tenant: mapTenantRef(row),
    planVersion: mapPlanVersion(row, 'pv'),
  }));
}

export interface ExpiredTrialRow extends TrialEndingRow {
  freePeriodsRemaining: number;
}

export async function expiredTrialSubscriptions(
  tx: PlatformTx,
  now: Date,
  batchSize: number,
): Promise<ExpiredTrialRow[]> {
  const rows = await tx.query(
    'SELECT s.id, s."tenantId", s."trialEndsAt"::text AS "trialEndsAt", ' +
      's."freePeriodsRemaining", ' +
      `${TENANT_REF_COLS}, ${PLAN_VERSION_COLS('pv', 'pv')}, ${PLAN_COLS('p', 'pv')} ` +
      'FROM "Subscription" s ' +
      'JOIN "Tenant" t ON t.id = s."tenantId" ' +
      'JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'JOIN "Plan" p ON p.id = pv."planId" ' +
      'WHERE s.status = $1::"SubscriptionStatus" ' +
      'AND s."trialEndsAt" <= $2::timestamp AND t."isSystem" = false ' +
      'ORDER BY s."trialEndsAt" ASC, s.id ASC LIMIT $3',
    ['TRIAL', wallTime(now), batchSize],
  );
  return rows.map((row) => ({
    id: row.id as string,
    tenantId: row.tenantId as string,
    trialEndsAt: parseWall(row.trialEndsAt as string | null),
    freePeriodsRemaining: row.freePeriodsRemaining as number,
    tenant: mapTenantRef(row),
    planVersion: mapPlanVersion(row, 'pv'),
  }));
}

// ── renewal scan ───────────────────────────────────────────────

export interface RenewalSubscriptionRow {
  id: string;
  tenantId: string;
  planVersionId: string;
  pendingPlanVersionId: string | null;
  pendingPlanEffectiveAt: Date | null;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  freePeriodsRemaining: number;
  tenant: JobsTenantRef & { slug: string };
  planVersion: JobsPlanVersionRow;
  pendingPlanVersion: JobsPlanVersionRow | null;
}

export async function renewalSubscriptions(
  tx: PlatformTx,
  until: Date,
  batchSize: number,
): Promise<RenewalSubscriptionRow[]> {
  const rows = await tx.query(
    'SELECT s.id, s."tenantId", s."planVersionId", s."pendingPlanVersionId", ' +
      's."pendingPlanEffectiveAt"::text AS "pendingPlanEffectiveAt", ' +
      's."currentPeriodStart"::text AS "currentPeriodStart", ' +
      's."currentPeriodEnd"::text AS "currentPeriodEnd", ' +
      's."freePeriodsRemaining", ' +
      `${TENANT_REF_COLS}, t.slug AS "tenant_slug", ` +
      `${PLAN_VERSION_COLS('pv', 'pv')}, ${PLAN_COLS('p', 'pv')}, ` +
      `${PLAN_VERSION_COLS('ppv', 'ppv')}, ${PLAN_COLS('pp', 'ppv')} ` +
      'FROM "Subscription" s ' +
      'JOIN "Tenant" t ON t.id = s."tenantId" ' +
      'JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'JOIN "Plan" p ON p.id = pv."planId" ' +
      'LEFT JOIN "PlanVersion" ppv ON ppv.id = s."pendingPlanVersionId" ' +
      'LEFT JOIN "Plan" pp ON pp.id = ppv."planId" ' +
      'WHERE t."isSystem" = false AND s.status = $1::"SubscriptionStatus" ' +
      'AND s."currentPeriodEnd" <= $2::timestamp ' +
      'ORDER BY s."currentPeriodEnd" ASC, s.id ASC LIMIT $3',
    ['ACTIVE', wallTime(until), batchSize],
  );
  return rows.map((row) => ({
    id: row.id as string,
    tenantId: row.tenantId as string,
    planVersionId: row.planVersionId as string,
    pendingPlanVersionId: row.pendingPlanVersionId as string | null,
    pendingPlanEffectiveAt: parseWall(
      row.pendingPlanEffectiveAt as string | null,
    ),
    currentPeriodStart: date(row.currentPeriodStart as string),
    currentPeriodEnd: date(row.currentPeriodEnd as string),
    freePeriodsRemaining: row.freePeriodsRemaining as number,
    tenant: { ...mapTenantRef(row), slug: row.tenant_slug as string },
    planVersion: mapPlanVersion(row, 'pv'),
    pendingPlanVersion:
      row.ppv_id === null ? null : mapPlanVersion(row, 'ppv'),
  }));
}

// ── reminders / grace / cancel / ceiling scans ─────────────────

export interface ReminderInvoiceRow {
  id: string;
  tenantId: string;
  number: string;
  /** Decimal text (Prisma Decimal; Number() parity at mail site). */
  total: string;
  currency: string;
  dueAt: Date;
  periodStart: Date | null;
  periodEnd: Date | null;
  tenant: JobsTenantRef;
}

export async function openInvoicesForReminders(
  tx: PlatformTx,
  until: Date,
  batchSize: number,
): Promise<ReminderInvoiceRow[]> {
  const rows = await tx.query(
    'SELECT i.id, i."tenantId", i.number, i.total::text AS total, i.currency, ' +
      'i."dueAt"::text AS "dueAt", i."periodStart"::text AS "periodStart", ' +
      `i."periodEnd"::text AS "periodEnd", ${TENANT_REF_COLS} ` +
      'FROM "Invoice" i JOIN "Tenant" t ON t.id = i."tenantId" ' +
      'WHERE t."isSystem" = false AND i.status = $1::"InvoiceStatus" ' +
      'AND i."dueAt" <= $2::timestamp ' +
      'ORDER BY i."dueAt" ASC, i.id ASC LIMIT $3',
    ['OPEN', wallTime(until), batchSize],
  );
  return rows.map((row) => ({
    id: row.id as string,
    tenantId: row.tenantId as string,
    number: row.number as string,
    total: row.total as string,
    currency: row.currency as string,
    dueAt: date(row.dueAt as string),
    periodStart: parseWall(row.periodStart as string | null),
    periodEnd: parseWall(row.periodEnd as string | null),
    tenant: mapTenantRef(row),
  }));
}

export async function tenantsPastGrace(
  tx: PlatformTx,
  now: Date,
  batchSize: number,
): Promise<Array<{ id: string; slug: string }>> {
  const rows = await tx.query(
    'SELECT id, slug FROM "Tenant" ' +
      'WHERE status = $1::"TenantStatus" AND "graceEndsAt" <= $2::timestamp ' +
      'AND "isSystem" = false ORDER BY "graceEndsAt" ASC, id ASC LIMIT $3',
    ['PAST_DUE', wallTime(now), batchSize],
  );
  return rows.map((row) => ({
    id: row.id as string,
    slug: row.slug as string,
  }));
}

export async function staleSuspendedTenants(
  tx: PlatformTx,
  suspendedBefore: Date,
  batchSize: number,
): Promise<Array<{ id: string }>> {
  const rows = await tx.query(
    'SELECT id FROM "Tenant" ' +
      'WHERE status = $1::"TenantStatus" AND "suspendedAt" <= $2::timestamp ' +
      'AND "isSystem" = false ORDER BY "suspendedAt" ASC, id ASC LIMIT $3',
    ['SUSPENDED', wallTime(suspendedBefore), batchSize],
  );
  return rows.map((row) => ({ id: row.id as string }));
}

export interface CancelDueRow {
  id: string;
  tenantId: string;
  tenant: { id: string; status: string };
}

export async function cancelDueSubscriptions(
  tx: PlatformTx,
  now: Date,
  batchSize: number,
): Promise<CancelDueRow[]> {
  const rows = await tx.query(
    'SELECT s.id, s."tenantId", t.id AS "tenant_id", ' +
      't.status::text AS "tenant_status" ' +
      'FROM "Subscription" s JOIN "Tenant" t ON t.id = s."tenantId" ' +
      'WHERE s."cancelAtPeriodEnd" = true ' +
      'AND s."currentPeriodEnd" <= $1::timestamp AND t."isSystem" = false ' +
      'ORDER BY s."currentPeriodEnd" ASC, s.id ASC LIMIT $2',
    [wallTime(now), batchSize],
  );
  return rows.map((row) => ({
    id: row.id as string,
    tenantId: row.tenantId as string,
    tenant: {
      id: row.tenant_id as string,
      status: row.tenant_status as string,
    },
  }));
}

export interface CeilingSubscriptionRow {
  tenantId: string;
  tenant: { status: string };
  planVersion: { pricing: unknown };
}

export async function ceilingSubscriptions(
  tx: PlatformTx,
  batchSize: number,
): Promise<CeilingSubscriptionRow[]> {
  const rows = await tx.query(
    'SELECT s."tenantId", t.status::text AS "tenant_status", ' +
      'pv.pricing AS "pv_pricing" ' +
      'FROM "Subscription" s ' +
      'JOIN "Tenant" t ON t.id = s."tenantId" ' +
      'JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'WHERE s.status IN ($1::"SubscriptionStatus", $2::"SubscriptionStatus") ' +
      'AND t."isSystem" = false ' +
      'ORDER BY s."currentPeriodEnd" ASC, s.id ASC LIMIT $3',
    ['ACTIVE', 'PAST_DUE', batchSize],
  );
  return rows.map((row) => ({
    tenantId: row.tenantId as string,
    tenant: { status: row.tenant_status as string },
    planVersion: { pricing: row.pv_pricing },
  }));
}

// ── decision reads ─────────────────────────────────────────────

/** InvoiceReminder once-only dedupe existence. */
export async function reminderExists(
  tx: PlatformTx,
  tenantId: string,
  kind: string,
  referenceId: string,
): Promise<boolean> {
  const rows = await tx.query(
    'SELECT id FROM "InvoiceReminder" ' +
      'WHERE "tenantId" = $1 AND kind = $2 AND "referenceId" = $3',
    [tenantId, kind, referenceId],
  );
  return rows.length > 0;
}

export interface ExistingInvoiceRow {
  id: string;
  status: string;
  periodStart: Date | null;
  periodEnd: Date | null;
}

/** Trial-conversion idempotency guard (OPEN/PAID SUBSCRIPTION). */
export async function existingTrialInvoice(
  tx: PlatformTx,
  subscriptionId: string,
  createdSince: Date,
): Promise<ExistingInvoiceRow | null> {
  const rows = await tx.query(
    'SELECT id, status::text AS status, ' +
      '"periodStart"::text AS "periodStart", "periodEnd"::text AS "periodEnd" ' +
      'FROM "Invoice" WHERE "subscriptionId" = $1 AND kind = $2::"InvoiceKind" ' +
      'AND status IN ($3::"InvoiceStatus", $4::"InvoiceStatus") ' +
      'AND "createdAt" >= $5::timestamp ' +
      'ORDER BY "createdAt" ASC, id ASC LIMIT 1',
    [subscriptionId, 'SUBSCRIPTION', 'OPEN', 'PAID', wallTime(createdSince)],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id as string,
    status: row.status as string,
    periodStart: parseWall(row.periodStart as string | null),
    periodEnd: parseWall(row.periodEnd as string | null),
  };
}

/** Coupon code filed with the latest APPLIED plan-change request. */
export async function filedCouponCode(
  tx: PlatformTx,
  tenantId: string,
): Promise<string | null> {
  const rows = await tx.query(
    'SELECT "couponCode" FROM "PlanChangeRequest" ' +
      'WHERE "tenantId" = $1 AND status = $2::"PlanChangeRequestStatus" ' +
      'AND "couponCode" IS NOT NULL ' +
      'ORDER BY "createdAt" DESC, id DESC LIMIT 1',
    [tenantId, 'APPLIED'],
  );
  return rows.length === 0 ? null : (rows[0].couponCode as string);
}

/** Active metered add-ons attached to a subscription (postpaid test). */
export async function meteredAddOnCount(
  tx: PlatformTx,
  subscriptionId: string,
): Promise<number> {
  const rows = await tx.query(
    'SELECT count(*)::int AS c FROM "SubscriptionAddOn" sa ' +
      'JOIN "AddOn" a ON a.id = sa."addOnId" ' +
      'WHERE sa."subscriptionId" = $1 AND sa."endedAt" IS NULL ' +
      'AND (a.metering IS NOT NULL OR sa."meteringOverride" IS NOT NULL)',
    [subscriptionId],
  );
  return rows[0].c as number;
}

/**
 * Σ pre-tax subtotals of OPEN + PAID mid-cycle (E4) METERED
 * invoices for a period. Exact bignumber: subtotals travel as
 * ::text, summed exactly, rounded ONCE HALF_UP 2dp at the end
 * (Prisma: float sum + Math.round — identical for 2dp inputs;
 * >2dp subtotal text is the only divergence, exact wins).
 */
export async function midCycleCredit(
  tx: PlatformTx,
  subscriptionId: string,
  periodStart: Date,
): Promise<number> {
  const rows = await tx.query(
    'SELECT subtotal::text AS subtotal FROM "Invoice" ' +
      'WHERE "subscriptionId" = $1 AND kind = $2::"InvoiceKind" ' +
      'AND status IN ($3::"InvoiceStatus", $4::"InvoiceStatus") ' +
      'AND "periodStart" = $5::timestamp ' +
      'AND metadata @> $6::jsonb',
    [
      subscriptionId,
      'METERED',
      'OPEN',
      'PAID',
      wallTime(periodStart),
      JSON.stringify({ midCycle: true }),
    ],
  );
  const sum = rows.reduce(
    (acc, row) => acc.plus(new BigNumber(row.subtotal as string)),
    new BigNumber(0),
  );
  return Number(
    sum.decimalPlaces(2, BigNumber.ROUND_HALF_UP).toFixed(2),
  );
}

/**
 * Final metered-invoice idempotency guard: OPEN/PAID METERED
 * invoice for the exact period, mid-cycle partials excluded
 * (metadata @> false when the key is absent — Prisma NOT
 * path-equals parity).
 */
export async function existingMeteredInvoice(
  tx: PlatformTx,
  subscriptionId: string,
  periodStart: Date,
): Promise<{ id: string; status: string } | null> {
  const rows = await tx.query(
    'SELECT id, status::text AS status FROM "Invoice" ' +
      'WHERE "subscriptionId" = $1 ' +
      'AND status IN ($2::"InvoiceStatus", $3::"InvoiceStatus") ' +
      'AND kind = $4::"InvoiceKind" AND "periodStart" = $5::timestamp ' +
      'AND NOT (metadata @> $6::jsonb) ' +
      'ORDER BY id ASC LIMIT 1',
    [
      subscriptionId,
      'OPEN',
      'PAID',
      'METERED',
      wallTime(periodStart),
      JSON.stringify({ midCycle: true }),
    ],
  );
  return rows.length === 0
    ? null
    : { id: rows[0].id as string, status: rows[0].status as string };
}

/** Fixed-renewal idempotency guard (OPEN/PAID SUBSCRIPTION, period >=). */
export async function existingFixedInvoice(
  tx: PlatformTx,
  subscriptionId: string,
  periodStartFrom: Date,
): Promise<ExistingInvoiceRow | null> {
  const rows = await tx.query(
    'SELECT id, status::text AS status, ' +
      '"periodStart"::text AS "periodStart", "periodEnd"::text AS "periodEnd" ' +
      'FROM "Invoice" WHERE "subscriptionId" = $1 ' +
      'AND status IN ($2::"InvoiceStatus", $3::"InvoiceStatus") ' +
      'AND kind = $4::"InvoiceKind" AND "periodStart" >= $5::timestamp ' +
      'ORDER BY "periodStart" ASC, id ASC LIMIT 1',
    [subscriptionId, 'OPEN', 'PAID', 'SUBSCRIPTION', wallTime(periodStartFrom)],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id as string,
    status: row.status as string,
    periodStart: parseWall(row.periodStart as string | null),
    periodEnd: parseWall(row.periodEnd as string | null),
  };
}

/** Held-limit snapshot fetcher period lookup (tenantId is unique). */
export async function heldLimitSubscription(
  tx: PlatformTx,
  tenantId: string,
): Promise<{
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
} | null> {
  const rows = await tx.query(
    'SELECT "currentPeriodStart"::text AS "currentPeriodStart", ' +
      '"currentPeriodEnd"::text AS "currentPeriodEnd" ' +
      'FROM "Subscription" WHERE "tenantId" = $1 AND status IN ' +
      '($2::"SubscriptionStatus", $3::"SubscriptionStatus", ' +
      '$4::"SubscriptionStatus") LIMIT 1',
    [tenantId, 'ACTIVE', 'TRIAL', 'PAST_DUE'],
  );
  if (rows.length === 0) return null;
  return {
    currentPeriodStart: date(rows[0].currentPeriodStart as string),
    currentPeriodEnd: date(rows[0].currentPeriodEnd as string),
  };
}

/** Ops-alert recipients. Email only — passwordHash/mfa* never selected. */
export async function operatorEmails(
  tx: PlatformTx,
): Promise<Array<{ email: string }>> {
  const rows = await tx.query(
    'SELECT email FROM "PlatformUser" ' +
      'WHERE role = $1::"PlatformUserRole" AND status = $2::"PlatformUserStatus" ' +
      'ORDER BY email ASC',
    ['SUPERADMIN', 'ACTIVE'],
  );
  return rows.map((row) => ({ email: row.email as string }));
}

/** TLS probe scan. verificationToken never selected. */
export async function tlsDomains(
  tx: PlatformTx,
): Promise<Array<{ id: string; host: string; tlsStatus: string | null }>> {
  const rows = await tx.query(
    'SELECT id, host, "tlsStatus" FROM "TenantDomain" ' +
      'WHERE type = $1::"TenantDomainType" AND status IN ' +
      '($2::"TenantDomainStatus", $3::"TenantDomainStatus") ' +
      'ORDER BY host ASC',
    ['CUSTOM', 'VERIFIED', 'ACTIVE'],
  );
  return rows.map((row) => ({
    id: row.id as string,
    host: row.host as string,
    tlsStatus: row.tlsStatus as string | null,
  }));
}

export interface ExpiringEmailLotRow {
  id: string;
  tenantId: string;
  emailsRemaining: number;
  expiresAt: Date | null;
  tenant: JobsTenantRef;
}

/** Email-balance expiry-warning scan (warnExpiringLots). */
export async function expiringEmailLots(
  tx: PlatformTx,
  now: Date,
  horizon: Date,
  batchSize: number,
): Promise<ExpiringEmailLotRow[]> {
  const rows = await tx.query(
    'SELECT l.id, l."tenantId", l."emailsRemaining", ' +
      `l."expiresAt"::text AS "expiresAt", ${TENANT_REF_COLS} ` +
      'FROM "EmailBalanceLot" l JOIN "Tenant" t ON t.id = l."tenantId" ' +
      'WHERE l."expiresAt" > $1::timestamp AND l."expiresAt" <= $2::timestamp ' +
      'AND l."emailsRemaining" > 0 ' +
      'ORDER BY l."expiresAt" ASC, l.id ASC LIMIT $3',
    [wallTime(now), wallTime(horizon), batchSize],
  );
  return rows.map((row) => ({
    id: row.id as string,
    tenantId: row.tenantId as string,
    emailsRemaining: row.emailsRemaining as number,
    expiresAt: parseWall(row.expiresAt as string | null),
    tenant: mapTenantRef(row),
  }));
}
