import BigNumber from 'bignumber.js';
import type { PlatformTx } from "../database";

/**
 * Drizzle/SQL-first read path for platform tenants (tenants.reads,
 * P2-A; follows the leads.reads pilot pattern). Pure functions on a
 * PlatformTx the caller minted via withPlatform — this file opens no
 * pool, holds no flag logic, and never falls back to Prisma on error
 * (flag-off is the rollback; TenantsService / TenantLifecycleService /
 * ImpersonationService wire the dual-path selection). Parameterized
 * pure SQL only ($1 placeholders, Rust/SQLx-shareable); no raw-SQL
 * escape hatch, no bare pool.
 *
 * Shape contract: exact Prisma shape of the reads replaced —
 * TenantsService.list (findMany + count, include domains /
 * planVersion / subscription{planVersion}), detail (findUnique +
 * domains / externalStoreBindings / planVersion /
 * subscription{planVersion} / invoices take 20 / provisioningJobs
 * take 1 / _count{invoices,payments}), and the scalar pre-write
 * reads (tenant by id/slug, planVersion by id, latest provisioning
 * job, subscription by tenantId, impersonation {id,slug,status}
 * select). All scalar columns, camelCase quoted (platform schema has
 * no @map/@@map: "Tenant", "TenantDomain", "PlanVersion",
 * "Subscription", "Invoice", "ProvisioningJob",
 * "TenantExternalStoreBinding" verbatim). Includes are assembled
 * from batch queries on the SAME tx (one read-only tx, consistent
 * snapshot — mirrors the Prisma $transaction array form for list).
 *
 * Secrets: TenantDomain.verificationToken is NEVER selected (parent
 * rule: secrets never selected); the key is present as null so the
 * shape holds. The Prisma leg of TenantsService.list/detail/summary
 * redacts it to null too (shadow-replay run94: Prisma's domains
 * include leaked the stored token string where this leg carried
 * null) — both legs now agree and neither exposes it. The console
 * DNS-token UI reads the domains endpoints (domains.secret leg),
 * never this payload. No other secret columns exist on these
 * models (no password/MFA material).
 *
 * Dates: DateTime columns are timestamp(3) without time zone, wall
 * time = UTC (Prisma's reading). `(col AT TIME ZONE 'UTC')`
 * reproduces that instant as timestamptz on any host/session TZ
 * (leads convention); the mapper normalises to Date objects even if
 * a driver/fake returns UTC text.
 *
 * Decimals: pg returns numeric as text ("1500.00"); Prisma returns
 * a Decimal. The mapper wraps the exact DB text in BigNumber
 * (billing.reads precedent), so value, toString() and JSON form
 * ("1500") are byte-identical on both legs — a plain string here
 * serialised the same over HTTP but diverged in-process (run94
 * detail.invoices[0].discount Decimal-shape diff).
 *
 * Filter semantics replicate TenantsService.list exactly: system
 * tenant always excluded; status bound raw with a TenantStatus cast
 * (an invalid status errors in PG, as it errors in Prisma — neither
 * path silently ignores it, unlike leads); search trimmed, empty =
 * absent, case-insensitive contains over name/slug/ownerEmail with
 * LIKE wildcards (% _ \) escaped and ESCAPE '\'.
 *
 * Deliberate divergences (ordering only where Prisma left it
 * unspecified): list tenants createdAt DESC, id DESC; included
 * domains createdAt ASC, id ASC; detail invoices createdAt DESC,
 * id DESC; provisioningJobs createdAt DESC, id DESC (latest-job
 * reads likewise); externalStoreBindings keeps Prisma's createdAt
 * ASC plus storeId ASC tiebreaker.
 */

export type TenantRow = Record<string, unknown> & {
  id: string;
  slug: string;
  status: string;
  planVersionId: string | null;
};

/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, "\\$&")}%`;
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

/** Exact DB numeric text -> BigNumber (see header). */
function toDecimal(value: unknown): BigNumber | null {
  if (value === null || value === undefined) return null;
  return new BigNumber(String(value));
}

/**
 * Column list builder: `dates` get the AT TIME ZONE treatment,
 * `decimals` are aliased plain (mapper normalises), everything else
 * plain. Aliases pin Prisma field names.
 */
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

/** Exported for tenants.writes.drizzle.ts RETURNING (alias t). */
export const TENANT_COLUMNS = columns(
  "t.",
  [
    "id",
    "slug",
    "name",
    "status",
    "isSystem",
    "ownerEmail",
    "ownerPhone",
    "mediaRetentionDays",
    "planVersionId",
  ],
  [
    "trialEndsAt",
    "currentPeriodStart",
    "currentPeriodEnd",
    "graceEndsAt",
    "suspendedAt",
    "deletedAt",
    "createdAt",
    "updatedAt",
  ],
);

/** Exported for tenants.writes.drizzle.ts RETURNING rows. */
export function mapTenant(row: Record<string, unknown>): TenantRow {
  return {
    id: row.id as string,
    slug: row.slug as string,
    name: row.name as string,
    status: row.status as string,
    isSystem: row.isSystem as boolean,
    ownerEmail: row.ownerEmail as string,
    ownerPhone: row.ownerPhone as string | null,
    mediaRetentionDays: row.mediaRetentionDays as number | null,
    planVersionId: row.planVersionId as string | null,
    trialEndsAt: toDateOrNull(row.trialEndsAt),
    currentPeriodStart: toDateOrNull(row.currentPeriodStart),
    currentPeriodEnd: toDateOrNull(row.currentPeriodEnd),
    graceEndsAt: toDateOrNull(row.graceEndsAt),
    suspendedAt: toDateOrNull(row.suspendedAt),
    deletedAt: toDateOrNull(row.deletedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

// verificationToken deliberately absent from the SELECT (see header);
// the mapper emits it as null to hold the Prisma key shape.
export const DOMAIN_COLUMNS = columns(
  "d.",
  [
    "id",
    "tenantId",
    "host",
    "type",
    "baseDomain",
    "isPrimary",
    "role",
    "isApex",
    "makePrimaryOnVerify",
    "status",
    "tlsStatus",
  ],
  ["verifiedAt", "lastCheckedAt", "createdAt", "updatedAt"],
);

export function mapDomain(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenantId,
    host: row.host,
    type: row.type,
    baseDomain: row.baseDomain,
    isPrimary: row.isPrimary,
    role: row.role,
    isApex: row.isApex,
    makePrimaryOnVerify: row.makePrimaryOnVerify,
    verificationToken: null,
    status: row.status,
    tlsStatus: row.tlsStatus,
    verifiedAt: toDateOrNull(row.verifiedAt),
    lastCheckedAt: toDateOrNull(row.lastCheckedAt),
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

export const PLAN_VERSION_COLUMNS = columns(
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

export function mapPlanVersion(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    planId: row.planId,
    version: row.version,
    price: toDecimal(row.price),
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

export const SUBSCRIPTION_COLUMNS = columns(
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

export function mapSubscription(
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

const INVOICE_COLUMNS = columns(
  "i.",
  [
    "id",
    "tenantId",
    "subscriptionId",
    "number",
    "status",
    "subtotal",
    "discount",
    "tax",
    "total",
    "currency",
    "notes",
    "kind",
    "metadata",
  ],
  ["dueAt", "paidAt", "periodStart", "periodEnd", "createdAt", "updatedAt"],
);

function mapInvoice(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenantId,
    subscriptionId: row.subscriptionId,
    number: row.number,
    status: row.status,
    subtotal: toDecimal(row.subtotal),
    discount: toDecimal(row.discount),
    tax: toDecimal(row.tax),
    total: toDecimal(row.total),
    currency: row.currency,
    dueAt: toDate(row.dueAt),
    paidAt: toDateOrNull(row.paidAt),
    periodStart: toDateOrNull(row.periodStart),
    periodEnd: toDateOrNull(row.periodEnd),
    notes: row.notes,
    kind: row.kind,
    metadata: row.metadata,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const PROVISIONING_JOB_COLUMNS = columns(
  "j.",
  ["id", "tenantId", "signupId", "status", "step", "error", "attempts"],
  ["createdAt", "updatedAt"],
);

function mapProvisioningJob(
  row: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id: row.id,
    tenantId: row.tenantId,
    signupId: row.signupId,
    status: row.status,
    step: row.step,
    error: row.error,
    attempts: row.attempts,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

const BINDING_COLUMNS = columns(
  "b.",
  [
    "storeId",
    "tenantId",
    "provider",
    "providerStoreId",
    "domainNormalised",
    "identityFingerprint",
    "status",
    "lastError",
  ],
  ["lastSyncAt", "createdAt", "updatedAt"],
);

function mapBinding(row: Record<string, unknown>): Record<string, unknown> {
  return {
    storeId: row.storeId,
    tenantId: row.tenantId,
    provider: row.provider,
    providerStoreId: row.providerStoreId,
    domainNormalised: row.domainNormalised,
    identityFingerprint: row.identityFingerprint,
    status: row.status,
    lastSyncAt: toDateOrNull(row.lastSyncAt),
    lastError: row.lastError,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

/** $n placeholders for an IN list starting after `offset` params. */
function placeholders(count: number, offset = 0): string {
  return Array.from({ length: count }, (_, i) => `$${offset + i + 1}`).join(
    ", ",
  );
}

async function domainsForTenants(
  tx: PlatformTx,
  tenantIds: string[],
): Promise<Map<string, Record<string, unknown>[]>> {
  const byTenant = new Map<string, Record<string, unknown>[]>();
  if (tenantIds.length === 0) return byTenant;
  const rows = await tx.query(
    `SELECT ${DOMAIN_COLUMNS} FROM "TenantDomain" d ` +
      `WHERE d."tenantId" IN (${placeholders(tenantIds.length)}) ` +
      `ORDER BY d."createdAt" ASC, d.id ASC`,
    tenantIds,
  );
  for (const row of rows) {
    const list = byTenant.get(row.tenantId as string) ?? [];
    list.push(mapDomain(row));
    byTenant.set(row.tenantId as string, list);
  }
  return byTenant;
}

async function planVersionsByIds(
  tx: PlatformTx,
  ids: Array<string | null | undefined>,
): Promise<Map<string, Record<string, unknown>>> {
  const unique = [...new Set(ids.filter((id): id is string => !!id))];
  const byId = new Map<string, Record<string, unknown>>();
  if (unique.length === 0) return byId;
  const rows = await tx.query(
    `SELECT ${PLAN_VERSION_COLUMNS} FROM "PlanVersion" pv ` +
      `WHERE pv.id IN (${placeholders(unique.length)})`,
    unique,
  );
  for (const row of rows) byId.set(row.id as string, mapPlanVersion(row));
  return byId;
}

/** Subscriptions for tenants, each with its planVersion include. */
async function subscriptionsForTenants(
  tx: PlatformTx,
  tenantIds: string[],
): Promise<Map<string, Record<string, unknown>>> {
  const byTenant = new Map<string, Record<string, unknown>>();
  if (tenantIds.length === 0) return byTenant;
  const rows = await tx.query(
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM "Subscription" s ` +
      `WHERE s."tenantId" IN (${placeholders(tenantIds.length)})`,
    tenantIds,
  );
  const versions = await planVersionsByIds(
    tx,
    rows.map((row) => row.planVersionId as string),
  );
  for (const row of rows) {
    byTenant.set(row.tenantId as string, {
      ...mapSubscription(row),
      planVersion: versions.get(row.planVersionId as string) ?? null,
    });
  }
  return byTenant;
}

function buildListWhere(query: { status?: string; search?: string }): {
  sql: string;
  params: unknown[];
} {
  const params: unknown[] = [];
  const where: string[] = ['t."isSystem" = false'];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  if (query.status) {
    where.push(`t.status = ${bind(query.status)}::"TenantStatus"`);
  }
  const search = query.search?.trim();
  if (search) {
    const pattern = bind(likePattern(search));
    where.push(
      `(t.name ILIKE ${pattern} ESCAPE '\\' OR ` +
        `t.slug ILIKE ${pattern} ESCAPE '\\' OR ` +
        `t."ownerEmail" ILIKE ${pattern} ESCAPE '\\')`,
    );
  }
  return { sql: `WHERE ${where.join(" AND ")} `, params };
}

/**
 * List page + total on the caller's one tx. page/limit clamped
 * exactly as TenantsService.list clamps them (page >= 1, limit
 * 1..100, defaults 1/20).
 */
export async function listTenants(
  tx: PlatformTx,
  query: { page?: number; limit?: number; status?: string; search?: string },
): Promise<{ data: Record<string, unknown>[]; total: number }> {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const { sql: whereSql, params } = buildListWhere(query);

  const rows = await tx.query(
    `SELECT ${TENANT_COLUMNS} FROM "Tenant" t ${whereSql}` +
      `ORDER BY t."createdAt" DESC, t.id DESC ` +
      `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, (page - 1) * limit],
  );
  const countRows = await tx.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM "Tenant" t ${whereSql}`.trimEnd(),
    params,
  );

  const tenants = rows.map(mapTenant);
  const ids = tenants.map((tenant) => tenant.id);
  const [domains, versions, subscriptions] = [
    await domainsForTenants(tx, ids),
    await planVersionsByIds(
      tx,
      tenants.map((tenant) => tenant.planVersionId),
    ),
    await subscriptionsForTenants(tx, ids),
  ];

  return {
    data: tenants.map((tenant) => ({
      ...tenant,
      domains: domains.get(tenant.id) ?? [],
      planVersion: tenant.planVersionId
        ? (versions.get(tenant.planVersionId) ?? null)
        : null,
      subscription: subscriptions.get(tenant.id) ?? null,
    })),
    total: Number(countRows[0]?.total ?? 0),
  };
}

/** Single tenant with the detail includes, or null (caller 404s). */
export async function detailTenant(
  tx: PlatformTx,
  id: string,
): Promise<Record<string, unknown> | null> {
  const rows = await tx.query(
    `SELECT ${TENANT_COLUMNS} FROM "Tenant" t WHERE t.id = $1 LIMIT 1`,
    [id],
  );
  if (rows.length === 0) return null;
  const tenant = mapTenant(rows[0]);

  const domains = await domainsForTenants(tx, [id]);
  const bindingRows = await tx.query(
    `SELECT ${BINDING_COLUMNS} FROM "TenantExternalStoreBinding" b ` +
      `WHERE b."tenantId" = $1 ORDER BY b."createdAt" ASC, b."storeId" ASC`,
    [id],
  );
  const versions = await planVersionsByIds(tx, [tenant.planVersionId]);
  const subscriptions = await subscriptionsForTenants(tx, [id]);
  const invoiceRows = await tx.query(
    `SELECT ${INVOICE_COLUMNS} FROM "Invoice" i ` +
      `WHERE i."tenantId" = $1 ORDER BY i."createdAt" DESC, i.id DESC LIMIT 20`,
    [id],
  );
  const jobRows = await tx.query(
    `SELECT ${PROVISIONING_JOB_COLUMNS} FROM "ProvisioningJob" j ` +
      `WHERE j."tenantId" = $1 ORDER BY j."createdAt" DESC, j.id DESC LIMIT 1`,
    [id],
  );
  const countRows = await tx.query<{ invoices: string; payments: string }>(
    `SELECT (SELECT count(*)::text FROM "Invoice" WHERE "tenantId" = $1) AS invoices, ` +
      `(SELECT count(*)::text FROM "Payment" WHERE "tenantId" = $1) AS payments`,
    [id],
  );

  return {
    ...tenant,
    domains: domains.get(id) ?? [],
    externalStoreBindings: bindingRows.map(mapBinding),
    planVersion: tenant.planVersionId
      ? (versions.get(tenant.planVersionId) ?? null)
      : null,
    subscription: subscriptions.get(id) ?? null,
    invoices: invoiceRows.map(mapInvoice),
    provisioningJobs: jobRows.map(mapProvisioningJob),
    _count: {
      invoices: Number(countRows[0]?.invoices ?? 0),
      payments: Number(countRows[0]?.payments ?? 0),
    },
  };
}

/** Scalar tenant by id (pre-write guard reads), or null. */
export async function tenantById(
  tx: PlatformTx,
  id: string,
): Promise<TenantRow | null> {
  const rows = await tx.query(
    `SELECT ${TENANT_COLUMNS} FROM "Tenant" t WHERE t.id = $1 LIMIT 1`,
    [id],
  );
  return rows.length > 0 ? mapTenant(rows[0]) : null;
}

/** Scalar tenant by slug (create conflict check), or null. */
export async function tenantBySlug(
  tx: PlatformTx,
  slug: string,
): Promise<TenantRow | null> {
  const rows = await tx.query(
    `SELECT ${TENANT_COLUMNS} FROM "Tenant" t WHERE t.slug = $1 LIMIT 1`,
    [slug],
  );
  return rows.length > 0 ? mapTenant(rows[0]) : null;
}

/** Impersonation guard select {id, slug, status} exactly, or null. */
export async function tenantSummaryById(
  tx: PlatformTx,
  id: string,
): Promise<{ id: string; slug: string; status: string } | null> {
  const rows = await tx.query(
    `SELECT t.id, t.slug, t.status FROM "Tenant" t WHERE t.id = $1 LIMIT 1`,
    [id],
  );
  if (rows.length === 0) return null;
  return {
    id: rows[0].id as string,
    slug: rows[0].slug as string,
    status: rows[0].status as string,
  };
}

/** Scalar plan version by id (tenant create), or null. */
export async function planVersionById(
  tx: PlatformTx,
  id: string,
): Promise<Record<string, unknown> | null> {
  const rows = await tx.query(
    `SELECT ${PLAN_VERSION_COLUMNS} FROM "PlanVersion" pv WHERE pv.id = $1 LIMIT 1`,
    [id],
  );
  return rows.length > 0 ? mapPlanVersion(rows[0]) : null;
}

/** Latest provisioning job for a tenant (retry guard), or null. */
export async function latestProvisioningJob(
  tx: PlatformTx,
  tenantId: string,
): Promise<Record<string, unknown> | null> {
  const rows = await tx.query(
    `SELECT ${PROVISIONING_JOB_COLUMNS} FROM "ProvisioningJob" j ` +
      `WHERE j."tenantId" = $1 ORDER BY j."createdAt" DESC, j.id DESC LIMIT 1`,
    [tenantId],
  );
  return rows.length > 0 ? mapProvisioningJob(rows[0]) : null;
}

/** Scalar subscription by tenantId (unique), or null. */
export async function subscriptionByTenantId(
  tx: PlatformTx,
  tenantId: string,
): Promise<Record<string, unknown> | null> {
  const rows = await tx.query(
    `SELECT ${SUBSCRIPTION_COLUMNS} FROM "Subscription" s ` +
      `WHERE s."tenantId" = $1 LIMIT 1`,
    [tenantId],
  );
  return rows.length > 0 ? mapSubscription(rows[0]) : null;
}

/**
 * Packet27-B public tenant-host lookup (GET /public/tenants/:id/host):
 * tenant identity + primary-first usable domain host in one read
 * tx. No PII (id/slug/name/host are public DNS info);
 * verificationToken never selected. Null tenant / null host =
 * the controller's two 404s, in Prisma order. Domain order:
 * isPrimary DESC, createdAt ASC, id ASC tiebreaker (Prisma left
 * same-instant order unspecified).
 */
export async function publicTenantHostRow(
  tx: PlatformTx,
  tenantId: string,
): Promise<{
  tenant: { id: string; slug: string; name: string } | null;
  host: string | null;
}> {
  const tenants = await tx.query(
    'SELECT id, slug, name FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  if (tenants.length === 0) return { tenant: null, host: null };
  const domains = await tx.query(
    'SELECT host FROM "TenantDomain" WHERE "tenantId" = $1 ' +
      "AND status IN ('VERIFIED', 'ACTIVE') " +
      'ORDER BY "isPrimary" DESC, "createdAt" ASC, id ASC LIMIT 1',
    [tenantId],
  );
  return {
    tenant: {
      id: tenants[0].id as string,
      slug: tenants[0].slug as string,
      name: tenants[0].name as string,
    },
    host: domains.length === 0 ? null : (domains[0].host as string),
  };
}

/**
 * Packet27-B purge-sweep due scan: soft-deleted tenants past the
 * retention cutoff, oldest first, bounded 25 (Prisma parity;
 * system tenant never purged). Guard fields only — the purge
 * itself (export + external fetch + deletes) stays pinned.
 */
export async function purgeDueTenantsRow(
  tx: PlatformTx,
  cutoff: Date,
): Promise<
  Array<{ id: string; slug: string; status: string; deletedAt: Date | null }>
> {
  const rows = await tx.query(
    'SELECT id, slug, status::text AS status, ' +
      '("deletedAt" AT TIME ZONE \'UTC\') AS "deletedAt" FROM "Tenant" ' +
      "WHERE status = 'DELETED' AND \"deletedAt\" <= $1 " +
      'AND "isSystem" = false ORDER BY "deletedAt" ASC, id ASC LIMIT 25',
    [cutoff.toISOString().replace(/Z$/, '')],
  );
  return rows.map((row) => ({
    id: row.id as string,
    slug: row.slug as string,
    status: row.status as string,
    deletedAt:
      row.deletedAt === null || row.deletedAt === undefined
        ? null
        : row.deletedAt instanceof Date
          ? row.deletedAt
          : new Date(row.deletedAt as string),
  }));
}

/** Status counts for the overview summary (isSystem=false). */
export async function tenantStatusCounts(
  tx: PlatformTx,
): Promise<Array<{ status: string; count: number }>> {
  const rows = await tx.query(
    `SELECT status, count(*)::text AS count FROM "Tenant" WHERE "isSystem" = false GROUP BY status`,
  );
  return rows.map((row) => ({
    status: row.status as string,
    count: Number(row.count ?? 0),
  }));
}

/** Prepare-leg pre-reads for a plan change (tenant + target plan
 * version with plan name + current subscription with its plan
 * version and plan name), Prisma include shapes. */
export async function changePlanPrepareRows(
  tx: PlatformTx,
  tenantId: string,
  planVersionId: string,
): Promise<{
  tenant: TenantRow | null;
  planVersion: Record<string, unknown> | null;
  subscription: Record<string, unknown> | null;
}> {
  const tenant = await tenantById(tx, tenantId);
  const pvRows = await tx.query(
    `SELECT ${PLAN_VERSION_COLUMNS}, p.name AS "planName" FROM "PlanVersion" pv ` +
      `JOIN "Plan" p ON p.id = pv."planId" WHERE pv.id = $1 LIMIT 1`,
    [planVersionId],
  );
  const planVersion =
    pvRows.length > 0
      ? { ...mapPlanVersion(pvRows[0]), plan: { name: pvRows[0].planName } }
      : null;
  const sub = await subscriptionByTenantId(tx, tenantId);
  let subscription: Record<string, unknown> | null = null;
  if (sub) {
    const curRows = await tx.query(
      `SELECT ${PLAN_VERSION_COLUMNS}, p.name AS "planName" FROM "PlanVersion" pv ` +
        `JOIN "Plan" p ON p.id = pv."planId" WHERE pv.id = $1 LIMIT 1`,
      [sub.planVersionId],
    );
    subscription = {
      ...sub,
      planVersion:
        curRows.length > 0
          ? {
              ...mapPlanVersion(curRows[0]),
              plan: { name: curRows[0].planName },
            }
          : null,
    };
  }
  return { tenant, planVersion, subscription };
}

/**
 * Full platform-side tenant export blob (Prisma include shape):
 * tenant row + domains, planVersion, subscription (+planVersion,
 * addOns), invoices (+lines/proofs/payments/creditNotes/
 * couponRedemptions), paymentProofs, payments, creditNotes,
 * couponRedemptions, usage, impersonations, provisioningJobs,
 * auditLogs. Raw rows (snake_case-free column names as stored).
 */
export async function tenantExportRows(
  tx: PlatformTx,
  tenantId: string,
): Promise<Record<string, unknown> | null> {
  const byTenant = async (table: string) =>
    tx.query(`SELECT * FROM "${table}" WHERE "tenantId" = $1`, [tenantId]);
  const tenantRows = await tx.query(
    `SELECT * FROM "Tenant" WHERE id = $1 LIMIT 1`,
    [tenantId],
  );
  if (tenantRows.length === 0) return null;
  const tenant = tenantRows[0] as Record<string, unknown>;
  const planVersionRows = tenant.planVersionId
    ? await tx.query(`SELECT * FROM "PlanVersion" WHERE id = $1 LIMIT 1`, [
        tenant.planVersionId,
      ])
    : [];
  const subscriptionRows = await byTenant('Subscription');
  const subscription = subscriptionRows[0] as
    | Record<string, unknown>
    | undefined;
  let subscriptionOut: Record<string, unknown> | null = null;
  if (subscription) {
    const subPv = subscription.planVersionId
      ? await tx.query(`SELECT * FROM "PlanVersion" WHERE id = $1 LIMIT 1`, [
          subscription.planVersionId,
        ])
      : [];
    const addOns = await tx.query(
      `SELECT * FROM "SubscriptionAddOn" WHERE "subscriptionId" = $1`,
      [subscription.id],
    );
    subscriptionOut = {
      ...subscription,
      planVersion: subPv[0] ?? null,
      addOns,
    };
  }
  const invoices = (await byTenant('Invoice')) as Array<
    Record<string, unknown>
  >;
  const invoiceIds = invoices.map((row) => row.id as string);
  const byInvoices = async (table: string) =>
    invoiceIds.length === 0
      ? []
      : tx.query(
          `SELECT * FROM "${table}" WHERE "invoiceId" IN (${placeholders(invoiceIds.length)})`,
          invoiceIds,
        );
  const [lines, proofs, invPayments, invCreditNotes, invRedemptions] = [
    await byInvoices('InvoiceLine'),
    await byInvoices('PaymentProof'),
    await byInvoices('Payment'),
    await byInvoices('CreditNote'),
    await byInvoices('CouponRedemption'),
  ];
  const group = (rows: unknown[]) => {
    const map = new Map<string, unknown[]>();
    for (const row of rows as Array<Record<string, unknown>>) {
      const key = row.invoiceId as string;
      map.set(key, [...(map.get(key) ?? []), row]);
    }
    return map;
  };
  const linesBy = group(lines);
  const proofsBy = group(proofs);
  const paymentsBy = group(invPayments);
  const creditNotesBy = group(invCreditNotes);
  const redemptionsBy = group(invRedemptions);
  return {
    ...tenant,
    domains: await byTenant('TenantDomain'),
    planVersion: planVersionRows[0] ?? null,
    subscription: subscriptionOut,
    invoices: invoices.map((invoice) => ({
      ...invoice,
      lines: linesBy.get(invoice.id as string) ?? [],
      proofs: proofsBy.get(invoice.id as string) ?? [],
      payments: paymentsBy.get(invoice.id as string) ?? [],
      creditNotes: creditNotesBy.get(invoice.id as string) ?? [],
      couponRedemptions: redemptionsBy.get(invoice.id as string) ?? [],
    })),
    paymentProofs: await byTenant('PaymentProof'),
    payments: await byTenant('Payment'),
    creditNotes: await byTenant('CreditNote'),
    couponRedemptions: await byTenant('CouponRedemption'),
    usage: await byTenant('UsageDaily'),
    impersonations: await byTenant('ImpersonationSession'),
    provisioningJobs: await byTenant('ProvisioningJob'),
    auditLogs: await byTenant('AuditLog'),
  };
}
