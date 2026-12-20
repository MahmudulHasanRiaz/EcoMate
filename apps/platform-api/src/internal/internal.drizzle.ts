import { Prisma } from '../generated/prisma/client';
import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for the internal service surface
 * (internal.reads closure, P3-D; blog.reads pattern). Pure functions
 * on a PlatformTx the caller minted via withPlatform — this file
 * opens no pool, holds no flag logic, never falls back to Prisma.
 * Parameterized pure SQL only ($1 placeholders); no raw-SQL escape.
 *
 * Identity: every caller sits behind InternalServiceGuard (shared
 * service token, no operator) — the controller mints a SYSTEM
 * context (job 'internal-service'), never a fake operator (D2).
 *
 * Converted (read-only, exact consumed shapes): tenant registry,
 * resolve-host (slug + custom domain), organization-limit setting,
 * inbox-binding resolve, public payment methods, tenant invoices,
 * invoice-PDF ownership guard, tenant entitlements.
 *
 * PINNED on Prisma (never split a write closure):
 * - impersonations/consumed converted P11-C as a whole-op under
 *   internal.writes (see internal.writes.drizzle.ts).
 * - inbox-bindings/claim: existence/race re-reads guard the claim
 *   write (409 ownership rule); release is a delete.
 * - Settings-secret proxies (oauth/shopify/inbox/marketing) read via
 *   SettingsService caches — secret-bearing, pinned there.
 *
 * Secrets: TenantDomain.verificationToken is NEVER selected (the
 * Prisma selects never asked for it either). Entitlements selects
 * only the fields the controller consumes, not full Tenant /
 * Subscription / PlanVersion rows. PaymentMethod.accountNumber is
 * the tenant-facing payout account the endpoint exists to publish
 * (ACTIVE + PUBLIC only, as Prisma filtered) — not a credential.
 *
 * Decimals (plan price, pricing-override value, invoice/line/proof/
 * payment/credit-note amounts) are selected ::text and rebuilt as
 * Prisma.Decimal — byte-identical value/JSON to the Prisma path.
 * Dates: timestamp(3) wall time = UTC; `(col AT TIME ZONE 'UTC')`
 * reproduces the instant on any session TZ. The active-add-on
 * cutoff binds wall-time text (Z stripped) so the comparison is
 * wall-time to wall-time regardless of session TimeZone.
 *
 * Ordering divergences (only where Prisma left it unspecified):
 * registry tenants createdAt ASC + id; nested domains/add-ons by
 * id, limit/pricing overrides by key, purchases appliedAt ASC
 * NULLS LAST + id (appliedAt was the specified key); invoice lines/
 * payments/credit-notes by id, proofs createdAt DESC + id DESC
 * (createdAt was specified); payment methods sortOrder, name + id.
 * Nested collections batch-load by tenant/invoice id set on the
 * SAME tx (one read-only snapshot, never N+1).
 */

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

function toJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function toDecimal(value: unknown): Prisma.Decimal {
  return new Prisma.Decimal(String(value));
}

/** Wall-time text for timestamp(3) comparisons (see header). */
function wallTime(now: Date): string {
  return now.toISOString().replace('Z', '');
}

function placeholders(count: number, start = 1): string {
  return Array.from({ length: count }, (_, i) => `$${start + i}`).join(', ');
}

// ── tenant registry ─────────────────────────────────────────────────

export interface RegistryTenantRow {
  id: string;
  slug: string;
  isSystem: boolean;
  name: string;
  status: string;
  trialEndsAt: Date | null;
  graceEndsAt: Date | null;
  domains: Array<{
    host: string;
    type: string;
    status: string;
    isPrimary: boolean;
    role: string;
  }>;
  subscription: {
    status: string;
    trialEndsAt: Date | null;
    currentPeriodStart: Date;
    currentPeriodEnd: Date;
    addOns: Array<{
      quantity: number;
      addOn: { slug: string; features: string[]; limits: unknown };
    }>;
  } | null;
  planVersion: {
    price: Prisma.Decimal;
    currency: string;
    features: string[];
    limits: unknown;
    pricing: unknown;
    plan: { name: string };
  } | null;
  limitOverrides: Array<{ key: string; value: number }>;
  blockingOverride: { mode: string; blockedAreas: string[] } | null;
  pricingOverrides: Array<{ key: string; value: Prisma.Decimal }>;
  purchases: Array<{ type: string; feeKey: string; effect: unknown }>;
}

/** Registry tenants (status <> DELETED) with every nested select. */
export async function listRegistryTenants(
  tx: PlatformTx,
  now: Date,
): Promise<RegistryTenantRow[]> {
  const rows = await tx.query(
    `SELECT t.id, t.slug, t."isSystem", t.name, t.status, ` +
      `(t."trialEndsAt" AT TIME ZONE 'UTC') AS "trialEndsAt", ` +
      `(t."graceEndsAt" AT TIME ZONE 'UTC') AS "graceEndsAt", ` +
      `s.id AS "sub_id", s.status AS "sub_status", ` +
      `(s."trialEndsAt" AT TIME ZONE 'UTC') AS "sub_trialEndsAt", ` +
      `(s."currentPeriodStart" AT TIME ZONE 'UTC') AS "sub_currentPeriodStart", ` +
      `(s."currentPeriodEnd" AT TIME ZONE 'UTC') AS "sub_currentPeriodEnd", ` +
      `pv.id AS "pv_id", pv.price::text AS "pv_price", ` +
      `pv.currency AS "pv_currency", pv.features AS "pv_features", ` +
      `pv.limits AS "pv_limits", pv.pricing AS "pv_pricing", ` +
      `pl.name AS "pv_planName", ` +
      `bo.mode AS "bo_mode", bo."blockedAreas" AS "bo_blockedAreas" ` +
      `FROM "Tenant" t ` +
      `LEFT JOIN "Subscription" s ON s."tenantId" = t.id ` +
      `LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId" ` +
      `LEFT JOIN "Plan" pl ON pl.id = pv."planId" ` +
      `LEFT JOIN "TenantBlockingOverride" bo ON bo."tenantId" = t.id ` +
      `WHERE t.status <> 'DELETED' ` +
      `ORDER BY t."createdAt" ASC, t.id ASC`,
  );
  const tenants: RegistryTenantRow[] = rows.map((row) => ({
    id: row.id as string,
    slug: row.slug as string,
    isSystem: row.isSystem as boolean,
    name: row.name as string,
    status: row.status as string,
    trialEndsAt: toDateOrNull(row.trialEndsAt),
    graceEndsAt: toDateOrNull(row.graceEndsAt),
    domains: [],
    subscription:
      row.sub_id === null || row.sub_id === undefined
        ? null
        : {
            status: row.sub_status as string,
            trialEndsAt: toDateOrNull(row.sub_trialEndsAt),
            currentPeriodStart: toDate(row.sub_currentPeriodStart),
            currentPeriodEnd: toDate(row.sub_currentPeriodEnd),
            addOns: [],
          },
    planVersion:
      row.pv_id === null || row.pv_id === undefined
        ? null
        : {
            price: toDecimal(row.pv_price),
            currency: row.pv_currency as string,
            features: (row.pv_features as string[] | null) ?? [],
            limits: toJson(row.pv_limits),
            pricing: toJson(row.pv_pricing),
            plan: { name: row.pv_planName as string },
          },
    limitOverrides: [],
    blockingOverride:
      row.bo_mode === null || row.bo_mode === undefined
        ? null
        : {
            mode: row.bo_mode as string,
            blockedAreas: (row.bo_blockedAreas as string[] | null) ?? [],
          },
    pricingOverrides: [],
    purchases: [],
  }));
  if (tenants.length === 0) return tenants;
  const byId = new Map(tenants.map((tenant) => [tenant.id, tenant]));
  const ids = tenants.map((tenant) => tenant.id);
  const inList = placeholders(ids.length);

  const domains = await tx.query(
    `SELECT "tenantId", host, type, status, "isPrimary", role ` +
      `FROM "TenantDomain" WHERE "tenantId" IN (${inList}) ORDER BY id ASC`,
    ids,
  );
  for (const domain of domains) {
    byId.get(domain.tenantId as string)?.domains.push({
      host: domain.host as string,
      type: domain.type as string,
      status: domain.status as string,
      isPrimary: domain.isPrimary as boolean,
      role: domain.role as string,
    });
  }

  // Active add-ons only — activeAddOnWhere(now) parity:
  // startedAt <= now AND (endedAt IS NULL OR endedAt > now).
  const addOns = await tx.query(
    `SELECT s."tenantId" AS "tenantId", sa.quantity, ` +
      `a.slug AS "addOnSlug", a.features AS "addOnFeatures", ` +
      `a.limits AS "addOnLimits" ` +
      `FROM "SubscriptionAddOn" sa ` +
      `JOIN "Subscription" s ON s.id = sa."subscriptionId" ` +
      `JOIN "AddOn" a ON a.id = sa."addOnId" ` +
      `WHERE s."tenantId" IN (${inList}) ` +
      `AND sa."startedAt" <= $${ids.length + 1} ` +
      `AND (sa."endedAt" IS NULL OR sa."endedAt" > $${ids.length + 1}) ` +
      `ORDER BY sa.id ASC`,
    [...ids, wallTime(now)],
  );
  for (const addOn of addOns) {
    byId.get(addOn.tenantId as string)?.subscription?.addOns.push({
      quantity: addOn.quantity as number,
      addOn: {
        slug: addOn.addOnSlug as string,
        features: (addOn.addOnFeatures as string[] | null) ?? [],
        limits: toJson(addOn.addOnLimits),
      },
    });
  }

  const limitOverrides = await tx.query(
    `SELECT "tenantId", key, value FROM "TenantLimitOverride" ` +
      `WHERE "tenantId" IN (${inList}) ORDER BY key ASC, id ASC`,
    ids,
  );
  for (const override of limitOverrides) {
    byId.get(override.tenantId as string)?.limitOverrides.push({
      key: override.key as string,
      value: override.value as number,
    });
  }

  const pricingOverrides = await tx.query(
    `SELECT "tenantId", key, value::text AS value ` +
      `FROM "TenantPricingOverride" ` +
      `WHERE "tenantId" IN (${inList}) ORDER BY key ASC, id ASC`,
    ids,
  );
  for (const override of pricingOverrides) {
    byId.get(override.tenantId as string)?.pricingOverrides.push({
      key: override.key as string,
      value: toDecimal(override.value),
    });
  }

  const purchases = await tx.query(
    `SELECT "tenantId", type, "feeKey", effect FROM "TenantPurchase" ` +
      `WHERE "tenantId" IN (${inList}) AND status = 'APPLIED' ` +
      `AND type IN ('RATE_TIER', 'FEATURE_UNLOCK') ` +
      `ORDER BY "appliedAt" ASC NULLS LAST, id ASC`,
    ids,
  );
  for (const purchase of purchases) {
    byId.get(purchase.tenantId as string)?.purchases.push({
      type: purchase.type as string,
      feeKey: purchase.feeKey as string,
      effect: toJson(purchase.effect),
    });
  }

  return tenants;
}

// ── resolve-host ────────────────────────────────────────────────────

export interface ResolveTenantRow {
  id: string;
  slug: string;
  status: string;
}

export async function tenantBySlugForResolve(
  tx: PlatformTx,
  slug: string,
): Promise<ResolveTenantRow | null> {
  const rows = await tx.query(
    `SELECT id, slug, status FROM "Tenant" WHERE slug = $1 LIMIT 1`,
    [slug],
  );
  if (rows.length === 0) return null;
  return {
    id: rows[0].id as string,
    slug: rows[0].slug as string,
    status: rows[0].status as string,
  };
}

export interface ResolveDomainRow {
  type: string;
  status: string;
  tenant: ResolveTenantRow;
}

/** Custom-domain lookup; verificationToken is never selected. */
export async function domainByHostForResolve(
  tx: PlatformTx,
  host: string,
): Promise<ResolveDomainRow | null> {
  const rows = await tx.query(
    `SELECT d.type, d.status, t.id AS "tenantId", t.slug AS "tenantSlug", ` +
      `t.status AS "tenantStatus" ` +
      `FROM "TenantDomain" d JOIN "Tenant" t ON t.id = d."tenantId" ` +
      `WHERE d.host = $1 LIMIT 1`,
    [host],
  );
  if (rows.length === 0) return null;
  return {
    type: rows[0].type as string,
    status: rows[0].status as string,
    tenant: {
      id: rows[0].tenantId as string,
      slug: rows[0].tenantSlug as string,
      status: rows[0].tenantStatus as string,
    },
  };
}

// ── settings / binding / payment methods ────────────────────────────

/**
 * One PlatformSetting value by key (organization_limit — a plain
 * limit, no secret material in the row shape). Callers must only
 * pass non-secret keys; secret-bearing settings stay pinned.
 */
export async function platformSettingValue(
  tx: PlatformTx,
  key: string,
): Promise<unknown> {
  const rows = await tx.query(
    `SELECT value FROM "PlatformSetting" WHERE key = $1 LIMIT 1`,
    [key],
  );
  if (rows.length === 0) return null;
  return toJson(rows[0].value) ?? null;
}

export interface InboxBindingResolveRow {
  tenantId: string;
  connectionId: string;
  status: string;
}

export async function inboxBindingForResolve(
  tx: PlatformTx,
  channel: string,
  externalAccountId: string,
): Promise<InboxBindingResolveRow | null> {
  const rows = await tx.query(
    `SELECT "tenantId", "connectionId", status FROM "InboxAccountBinding" ` +
      `WHERE channel = $1 AND "externalAccountId" = $2 LIMIT 1`,
    [channel, externalAccountId],
  );
  if (rows.length === 0) return null;
  return {
    tenantId: rows[0].tenantId as string,
    connectionId: rows[0].connectionId as string,
    status: rows[0].status as string,
  };
}

export interface PublicPaymentMethodRow {
  id: string;
  type: string;
  name: string;
  accountNumber: string | null;
  accountName: string | null;
  instructions: string | null;
  qrMediaUrl: string | null;
  sortOrder: number;
}

/** ACTIVE + PUBLIC payment methods, Prisma select + order parity. */
export async function listPublicPaymentMethods(
  tx: PlatformTx,
): Promise<PublicPaymentMethodRow[]> {
  const rows = await tx.query(
    `SELECT id, type, name, "accountNumber", "accountName", instructions, ` +
      `"qrMediaUrl", "sortOrder" FROM "PaymentMethod" ` +
      `WHERE "isActive" = true AND visibility = 'PUBLIC' ` +
      `ORDER BY "sortOrder" ASC, name ASC, id ASC`,
  );
  return rows.map((row) => ({
    id: row.id as string,
    type: row.type as string,
    name: row.name as string,
    accountNumber: row.accountNumber as string | null,
    accountName: row.accountName as string | null,
    instructions: row.instructions as string | null,
    qrMediaUrl: row.qrMediaUrl as string | null,
    sortOrder: row.sortOrder as number,
  }));
}

// ── tenant invoices ─────────────────────────────────────────────────

export interface TenantInvoiceRow {
  id: string;
  tenantId: string;
  subscriptionId: string | null;
  number: string;
  status: string;
  subtotal: Prisma.Decimal;
  discount: Prisma.Decimal;
  tax: Prisma.Decimal;
  total: Prisma.Decimal;
  currency: string;
  dueAt: Date;
  paidAt: Date | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  notes: string | null;
  kind: string;
  metadata: unknown;
  createdAt: Date;
  updatedAt: Date;
  lines: Array<{
    id: string;
    invoiceId: string;
    description: string;
    quantity: number;
    unitPrice: Prisma.Decimal;
    amount: Prisma.Decimal;
  }>;
  payments: Array<{ amount: Prisma.Decimal }>;
  creditNotes: Array<{ amount: Prisma.Decimal }>;
  proofs: Array<{
    id: string;
    status: string;
    amount: Prisma.Decimal;
    transactionId: string;
    createdAt: Date;
    rejectionReason: string | null;
  }>;
}

/**
 * Tenant existence + invoices with lines/payments/creditNotes/proofs
 * in one read-only tx. Null = tenant missing (caller 404s), matching
 * the Prisma existence-then-list pair.
 */
export async function listTenantInvoices(
  tx: PlatformTx,
  tenantId: string,
  filter: {
    invoiceId?: string;
    status?: string;
    limit: number;
    offset: number;
  } = { limit: 201, offset: 0 },
): Promise<TenantInvoiceRow[] | null> {
  const tenant = await tx.query(
    `SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1`,
    [tenantId],
  );
  if (tenant.length === 0) return null;
  const where = [`"tenantId" = $1`];
  const params: unknown[] = [tenantId];
  if (filter.invoiceId) {
    params.push(filter.invoiceId);
    where.push(`id = $${params.length}`);
  }
  if (filter.status) {
    params.push(filter.status);
    where.push(`status = $${params.length}::"InvoiceStatus"`);
  }
  params.push(filter.limit, filter.offset);
  const rows = await tx.query(
    `SELECT id, "tenantId", "subscriptionId", number, status, ` +
      `subtotal::text AS subtotal, discount::text AS discount, ` +
      `tax::text AS tax, total::text AS total, currency, ` +
      `("dueAt" AT TIME ZONE 'UTC') AS "dueAt", ` +
      `("paidAt" AT TIME ZONE 'UTC') AS "paidAt", ` +
      `("periodStart" AT TIME ZONE 'UTC') AS "periodStart", ` +
      `("periodEnd" AT TIME ZONE 'UTC') AS "periodEnd", ` +
      `notes, kind, metadata, ` +
      `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
      `("updatedAt" AT TIME ZONE 'UTC') AS "updatedAt" ` +
      `FROM "Invoice" WHERE ${where.join(' AND ')} ` +
      `ORDER BY "createdAt" DESC, id DESC ` +
      `LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  const invoices: TenantInvoiceRow[] = rows.map((row) => ({
    id: row.id as string,
    tenantId: row.tenantId as string,
    subscriptionId: row.subscriptionId as string | null,
    number: row.number as string,
    status: row.status as string,
    subtotal: toDecimal(row.subtotal),
    discount: toDecimal(row.discount),
    tax: toDecimal(row.tax),
    total: toDecimal(row.total),
    currency: row.currency as string,
    dueAt: toDate(row.dueAt),
    paidAt: toDateOrNull(row.paidAt),
    periodStart: toDateOrNull(row.periodStart),
    periodEnd: toDateOrNull(row.periodEnd),
    notes: row.notes as string | null,
    kind: row.kind as string,
    metadata: toJson(row.metadata),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
    lines: [],
    payments: [],
    creditNotes: [],
    proofs: [],
  }));
  if (invoices.length === 0) return invoices;
  const byId = new Map(invoices.map((invoice) => [invoice.id, invoice]));
  const ids = invoices.map((invoice) => invoice.id);
  const inList = placeholders(ids.length);

  const lines = await tx.query(
    `SELECT id, "invoiceId", description, quantity, ` +
      `"unitPrice"::text AS "unitPrice", amount::text AS amount ` +
      `FROM "InvoiceLine" WHERE "invoiceId" IN (${inList}) ORDER BY id ASC`,
    ids,
  );
  for (const line of lines) {
    byId.get(line.invoiceId as string)?.lines.push({
      id: line.id as string,
      invoiceId: line.invoiceId as string,
      description: line.description as string,
      quantity: line.quantity as number,
      unitPrice: toDecimal(line.unitPrice),
      amount: toDecimal(line.amount),
    });
  }

  const payments = await tx.query(
    `SELECT "invoiceId", amount::text AS amount FROM "Payment" ` +
      `WHERE "invoiceId" IN (${inList}) ORDER BY id ASC`,
    ids,
  );
  for (const payment of payments) {
    byId.get(payment.invoiceId as string)?.payments.push({
      amount: toDecimal(payment.amount),
    });
  }

  // Prisma relation is appliedInvoiceId (CreditNote.appliedInvoice).
  const creditNotes = await tx.query(
    `SELECT "appliedInvoiceId" AS "invoiceId", amount::text AS amount ` +
      `FROM "CreditNote" WHERE "appliedInvoiceId" IN (${inList}) ` +
      `ORDER BY id ASC`,
    ids,
  );
  for (const note of creditNotes) {
    byId.get(note.invoiceId as string)?.creditNotes.push({
      amount: toDecimal(note.amount),
    });
  }

  const proofs = await tx.query(
    `SELECT id, "invoiceId", status, amount::text AS amount, ` +
      `"transactionId", ("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
      `"rejectionReason" FROM "PaymentProof" ` +
      `WHERE "invoiceId" IN (${inList}) ` +
      `ORDER BY "createdAt" DESC, id DESC`,
    ids,
  );
  for (const proof of proofs) {
    byId.get(proof.invoiceId as string)?.proofs.push({
      id: proof.id as string,
      status: proof.status as string,
      amount: toDecimal(proof.amount),
      transactionId: proof.transactionId as string,
      createdAt: toDate(proof.createdAt),
      rejectionReason: proof.rejectionReason as string | null,
    });
  }

  return invoices;
}

/** Invoice-PDF ownership guard read: id + tenantId only. */
export async function invoiceOwner(
  tx: PlatformTx,
  invoiceId: string,
): Promise<{ id: string; tenantId: string } | null> {
  const rows = await tx.query(
    `SELECT id, "tenantId" FROM "Invoice" WHERE id = $1 LIMIT 1`,
    [invoiceId],
  );
  if (rows.length === 0) return null;
  return {
    id: rows[0].id as string,
    tenantId: rows[0].tenantId as string,
  };
}

// ── entitlements ────────────────────────────────────────────────────

export interface EntitlementPlanVersionRow {
  id: string;
  version: number;
  features: string[];
  limits: unknown;
  trialDays: number;
  graceDays: number;
  plan: { name: string };
}

export interface TenantEntitlementsRow {
  id: string;
  slug: string;
  status: string;
  trialEndsAt: Date | null;
  graceEndsAt: Date | null;
  subscription: {
    status: string;
    trialEndsAt: Date | null;
    currentPeriodStart: Date;
    currentPeriodEnd: Date;
    planVersion: EntitlementPlanVersionRow;
  } | null;
  planVersion: EntitlementPlanVersionRow | null;
  limitOverrides: Array<{
    key: string;
    value: number;
    note: string | null;
  }>;
}

const ENTITLEMENT_PV_COLUMNS = (alias: string, prefix: string): string =>
  [
    `${alias}.id AS "${prefix}id"`,
    `${alias}.version AS "${prefix}version"`,
    `${alias}.features AS "${prefix}features"`,
    `${alias}.limits AS "${prefix}limits"`,
    `${alias}."trialDays" AS "${prefix}trialDays"`,
    `${alias}."graceDays" AS "${prefix}graceDays"`,
  ].join(', ');

function mapEntitlementPlanVersion(
  row: Record<string, unknown>,
  prefix: string,
): EntitlementPlanVersionRow | null {
  if (row[`${prefix}id`] === null || row[`${prefix}id`] === undefined) {
    return null;
  }
  return {
    id: row[`${prefix}id`] as string,
    version: row[`${prefix}version`] as number,
    features: (row[`${prefix}features`] as string[] | null) ?? [],
    limits: toJson(row[`${prefix}limits`]),
    trialDays: row[`${prefix}trialDays`] as number,
    graceDays: row[`${prefix}graceDays`] as number,
    plan: { name: row[`${prefix}planName`] as string },
  };
}

/**
 * Entitlements read: only the fields the controller consumes (the
 * Prisma include pulled full Tenant/Subscription/PlanVersion/Plan
 * rows; the wire shape is unchanged and no unused column — owner
 * contact, snapshots — is selected on the SQL path).
 */
export async function tenantEntitlements(
  tx: PlatformTx,
  tenantId: string,
): Promise<TenantEntitlementsRow | null> {
  const rows = await tx.query(
    `SELECT t.id, t.slug, t.status, ` +
      `(t."trialEndsAt" AT TIME ZONE 'UTC') AS "trialEndsAt", ` +
      `(t."graceEndsAt" AT TIME ZONE 'UTC') AS "graceEndsAt", ` +
      `s.id AS "sub_id", s.status AS "sub_status", ` +
      `(s."trialEndsAt" AT TIME ZONE 'UTC') AS "sub_trialEndsAt", ` +
      `(s."currentPeriodStart" AT TIME ZONE 'UTC') AS "sub_currentPeriodStart", ` +
      `(s."currentPeriodEnd" AT TIME ZONE 'UTC') AS "sub_currentPeriodEnd", ` +
      `${ENTITLEMENT_PV_COLUMNS('spv', 'spv_')}, spl.name AS "spv_planName", ` +
      `${ENTITLEMENT_PV_COLUMNS('pv', 'pv_')}, pl.name AS "pv_planName" ` +
      `FROM "Tenant" t ` +
      `LEFT JOIN "Subscription" s ON s."tenantId" = t.id ` +
      `LEFT JOIN "PlanVersion" spv ON spv.id = s."planVersionId" ` +
      `LEFT JOIN "Plan" spl ON spl.id = spv."planId" ` +
      `LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId" ` +
      `LEFT JOIN "Plan" pl ON pl.id = pv."planId" ` +
      `WHERE t.id = $1 LIMIT 1`,
    [tenantId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  const overrides = await tx.query(
    `SELECT key, value, note FROM "TenantLimitOverride" ` +
      `WHERE "tenantId" = $1 ORDER BY key ASC, id ASC`,
    [tenantId],
  );
  const subscriptionPlanVersion = mapEntitlementPlanVersion(row, 'spv_');
  return {
    id: row.id as string,
    slug: row.slug as string,
    status: row.status as string,
    trialEndsAt: toDateOrNull(row.trialEndsAt),
    graceEndsAt: toDateOrNull(row.graceEndsAt),
    subscription:
      row.sub_id === null || row.sub_id === undefined
        ? null
        : {
            status: row.sub_status as string,
            trialEndsAt: toDateOrNull(row.sub_trialEndsAt),
            currentPeriodStart: toDate(row.sub_currentPeriodStart),
            currentPeriodEnd: toDate(row.sub_currentPeriodEnd),
            // Subscription.planVersionId is NOT NULL — always present.
            planVersion: subscriptionPlanVersion as EntitlementPlanVersionRow,
          },
    planVersion: mapEntitlementPlanVersion(row, 'pv_'),
    limitOverrides: overrides.map((override) => ({
      key: override.key as string,
      value: override.value as number,
      note: override.note as string | null,
    })),
  };
}

