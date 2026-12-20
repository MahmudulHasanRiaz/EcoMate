import { Prisma } from '../generated/prisma/client';
import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for pricing console reads
 * (pricing.reads, P2-D; leads.reads pilot pattern). Pure functions
 * on a PlatformTx — no pool, no flag logic, no Prisma fallback
 * (flag-off is the rollback). Parameterized pure SQL only.
 *
 * Sites (7): PricingService.preview plan-version + subscription
 * existence, listOverrides tenant/subscription/plan-version select +
 * overrides, getBlockingOverride tenant/blocking/subscription/
 * plan-version select; PurchasesService.listPurchases tenant
 * existence + purchases with invoice select. Exact Prisma shapes;
 * service shaping (planValues, blocking resolution) shared verbatim.
 *
 * PINNED (money path): resolveForSubscription (billing input —
 * jobs/ceiling/tenants call it with no operator; reads feed money
 * writes), fetchPeriodUsage email-ledger count, every override/
 * purchase write guard read. Preview's resolveForSubscription half
 * therefore stays Prisma even when this closure is on.
 *
 * Decimals: override value / purchase amount / invoice total /
 * plan-version price pinned ::text -> Prisma.Decimal (accounting
 * precedent) — purchase rows return raw, so JSON form stays the
 * Prisma Decimal string. Dates: timestamp(3) wall time = UTC;
 * `(col AT TIME ZONE 'UTC')` + mapper normalisation. No secret
 * columns on the selects used here.
 *
 * Divergences (ordering only where Prisma left it unspecified):
 * purchases createdAt DESC, id DESC. Overrides key ASC is unique
 * per tenant (@@unique tenantId+key).
 */

export interface PreviewVersionRow {
  id: string;
  planId: string;
  version: number;
  price: Prisma.Decimal;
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
  plan: { id: string; name: string };
}

export interface OverridesTenantRow {
  id: string;
  subscription: {
    planVersion: { id: string; pricing: unknown };
  } | null;
}

export interface PricingOverrideRow {
  id: string;
  tenantId: string;
  key: string;
  value: Prisma.Decimal;
  note: string | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface BlockingTenantRow {
  id: string;
  status: string;
  graceEndsAt: Date | null;
  blockingOverride: {
    tenantId: string;
    mode: string;
    blockedAreas: string[];
    note: string | null;
    createdBy: string | null;
    updatedBy: string | null;
    createdAt: Date;
    updatedAt: Date;
  } | null;
  subscription: {
    status: string;
    planVersion: { pricing: unknown };
  } | null;
}

export interface PurchaseRow {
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
  invoice: {
    id: string;
    number: string;
    status: string;
    total: Prisma.Decimal;
    currency: string;
  } | null;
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

/** preview: plan version by id + plan {id,name}, or null. */
export async function previewPlanVersion(
  tx: PlatformTx,
  versionId: string,
): Promise<PreviewVersionRow | null> {
  const rows = await tx.query(
    'SELECT v.id, v."planId", v.version, v.price::text AS price, ' +
      'v.currency, v.interval, v."intervalDays", v."trialDays", ' +
      'v.features, v.limits, v.pricing, v."graceDays", ' +
      '(v."effectiveFrom" AT TIME ZONE \'UTC\') AS "effectiveFrom", ' +
      '(v."archivedAt" AT TIME ZONE \'UTC\') AS "archivedAt", ' +
      'v."isDefault", ' +
      '(v."createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
      '(v."updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt", ' +
      'p.id AS "plan_id", p.name AS "plan_name" ' +
      'FROM "PlanVersion" v JOIN "Plan" p ON p.id = v."planId" ' +
      'WHERE v.id = $1 LIMIT 1',
    [versionId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id as string,
    planId: row.planId as string,
    version: row.version as number,
    price: new Prisma.Decimal(row.price as string),
    currency: row.currency as string,
    interval: row.interval as PreviewVersionRow['interval'],
    intervalDays: row.intervalDays as number | null,
    trialDays: row.trialDays as number,
    features: (row.features as string[]) ?? [],
    limits: row.limits,
    pricing: row.pricing,
    graceDays: row.graceDays as number,
    effectiveFrom: toDate(row.effectiveFrom),
    archivedAt: toDateOrNull(row.archivedAt),
    isDefault: row.isDefault as boolean,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    plan: { id: row.plan_id as string, name: row.plan_name as string },
  };
}

/** preview: subscription id for a tenant, or null. */
export async function subscriptionIdForTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ id: string } | null> {
  const rows = await tx.query(
    'SELECT id FROM "Subscription" WHERE "tenantId" = $1 LIMIT 1',
    [tenantId],
  );
  return rows.length > 0 ? { id: rows[0].id as string } : null;
}

/** listOverrides: tenant + subscription plan-version pricing select. */
export async function overridesTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<OverridesTenantRow | null> {
  const rows = await tx.query(
    'SELECT t.id, pv.id AS "planVersion_id", pv.pricing AS "planVersion_pricing" ' +
      'FROM "Tenant" t ' +
      'LEFT JOIN "Subscription" s ON s."tenantId" = t.id ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'WHERE t.id = $1 LIMIT 1',
    [tenantId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id as string,
    subscription:
      row.planVersion_id === null || row.planVersion_id === undefined
        ? null
        : {
            planVersion: {
              id: row.planVersion_id as string,
              pricing: row.planVersion_pricing,
            },
          },
  };
}

/** listOverrides: tenant pricing overrides, key order. */
export async function tenantPricingOverrides(
  tx: PlatformTx,
  tenantId: string,
): Promise<PricingOverrideRow[]> {
  const rows = await tx.query(
    'SELECT id, "tenantId", key, value::text AS value, note, ' +
      '"createdBy", "updatedBy", ' +
      '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
      '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt" ' +
      'FROM "TenantPricingOverride" WHERE "tenantId" = $1 ' +
      'ORDER BY key ASC',
    [tenantId],
  );
  return rows.map((row) => ({
    id: row.id as string,
    tenantId: row.tenantId as string,
    key: row.key as string,
    value: new Prisma.Decimal(row.value as string),
    note: row.note as string | null,
    createdBy: row.createdBy as string | null,
    updatedBy: row.updatedBy as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  }));
}

/** getBlockingOverride: tenant + blocking override + subscription select. */
export async function blockingTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<BlockingTenantRow | null> {
  const rows = await tx.query(
    'SELECT t.id, t.status, ' +
      '(t."graceEndsAt" AT TIME ZONE \'UTC\') AS "graceEndsAt", ' +
      'b."tenantId" AS "blocking_tenantId", b.mode AS "blocking_mode", ' +
      'b."blockedAreas" AS "blocking_blockedAreas", ' +
      'b.note AS "blocking_note", ' +
      'b."createdBy" AS "blocking_createdBy", ' +
      'b."updatedBy" AS "blocking_updatedBy", ' +
      '(b."createdAt" AT TIME ZONE \'UTC\') AS "blocking_createdAt", ' +
      '(b."updatedAt" AT TIME ZONE \'UTC\') AS "blocking_updatedAt", ' +
      's.status AS "subscription_status", ' +
      'pv.pricing AS "planVersion_pricing" ' +
      'FROM "Tenant" t ' +
      'LEFT JOIN "TenantBlockingOverride" b ON b."tenantId" = t.id ' +
      'LEFT JOIN "Subscription" s ON s."tenantId" = t.id ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'WHERE t.id = $1 LIMIT 1',
    [tenantId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id as string,
    status: row.status as string,
    graceEndsAt: toDateOrNull(row.graceEndsAt),
    blockingOverride:
      row.blocking_tenantId === null || row.blocking_tenantId === undefined
        ? null
        : {
            tenantId: row.blocking_tenantId as string,
            mode: row.blocking_mode as string,
            blockedAreas: (row.blocking_blockedAreas as string[]) ?? [],
            note: row.blocking_note as string | null,
            createdBy: row.blocking_createdBy as string | null,
            updatedBy: row.blocking_updatedBy as string | null,
            createdAt: toDate(row.blocking_createdAt),
            updatedAt: toDate(row.blocking_updatedAt),
          },
    subscription:
      row.subscription_status === null ||
      row.subscription_status === undefined
        ? null
        : {
            status: row.subscription_status as string,
            planVersion: { pricing: row.planVersion_pricing },
          },
  };
}

/** listPurchases existence check. */
export async function tenantExists(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ id: string } | null> {
  const rows = await tx.query(
    'SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  return rows.length > 0 ? { id: rows[0].id as string } : null;
}

/** listPurchases: purchases + invoice select, newest first. */
export async function tenantPurchases(
  tx: PlatformTx,
  tenantId: string,
  status?: string,
): Promise<PurchaseRow[]> {
  const params: unknown[] = [tenantId];
  let where = 'p."tenantId" = $1';
  if (status) {
    params.push(status);
    where += ` AND p.status = $${params.length}::"PurchaseStatus"`;
  }
  const rows = await tx.query(
    'SELECT p.id, p."tenantId", p."subscriptionId", p.type, p."feeKey", ' +
      'p.label, p.amount::text AS amount, p.currency, p.effect, p.status, ' +
      'p."invoiceId", p."createdBy", ' +
      '(p."appliedAt" AT TIME ZONE \'UTC\') AS "appliedAt", ' +
      '(p."createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
      '(p."updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt", ' +
      'i.id AS "invoice_id", i.number AS "invoice_number", ' +
      'i.status AS "invoice_status", i.total::text AS "invoice_total", ' +
      'i.currency AS "invoice_currency" ' +
      'FROM "TenantPurchase" p ' +
      'LEFT JOIN "Invoice" i ON i.id = p."invoiceId" ' +
      `WHERE ${where} ORDER BY p."createdAt" DESC, p.id DESC`,
    params,
  );
  return rows.map((row) => ({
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
    invoice:
      row.invoice_id === null || row.invoice_id === undefined
        ? null
        : {
            id: row.invoice_id as string,
            number: row.invoice_number as string,
            status: row.invoice_status as string,
            total: new Prisma.Decimal(row.invoice_total as string),
            currency: row.invoice_currency as string,
          },
  }));
}

// ── provider basket reads (P9-D, pricing.reads) ────────────────────

/** ProviderBasketService.getLatestPrices rows, fetchedAt DESC. */
export async function providerPriceRows(tx: PlatformTx): Promise<
  Array<{
    provider: string;
    specKey: string;
    amountBdt: Prisma.Decimal;
    currency: string;
    source: string;
    fetchedAt: Date;
  }>
> {
  const rows = await tx.query<Record<string, unknown>>(
    'SELECT provider, "specKey", "amountBdt"::text AS "amountBdt", ' +
      'currency, source::text AS source, ' +
      '("fetchedAt" AT TIME ZONE \'UTC\') AS "fetchedAt" ' +
      'FROM "ProviderPrice" ORDER BY "fetchedAt" DESC NULLS LAST, id DESC',
    [],
  );
  return rows.map((row) => ({
    provider: row.provider as string,
    specKey: row.specKey as string,
    amountBdt: new Prisma.Decimal(row.amountBdt as string),
    currency: row.currency as string,
    source: row.source as string,
    fetchedAt: toDate(row.fetchedAt),
  }));
}

/** ACTIVE superadmin emails (basket reminders; email only, no secrets). */
export async function activeSuperadminEmails(
  tx: PlatformTx,
): Promise<Array<{ email: string }>> {
  const rows = await tx.query<{ email: string }>(
    'SELECT email FROM "PlatformUser" WHERE role = $1::"PlatformUserRole" ' +
      'AND status = $2::"PlatformUserStatus" ORDER BY email ASC',
    ['SUPERADMIN', 'ACTIVE'],
  );
  return rows.map((row) => ({ email: row.email }));
}
