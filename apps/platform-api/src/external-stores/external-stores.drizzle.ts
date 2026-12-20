import type { PlatformTx } from "../database";

/**
 * Drizzle/SQL-first READ path for external-store bindings
 * (external-stores.reads closure, platform P3-C; follows the
 * blog.reads pattern). Pure functions on a PlatformTx the caller
 * minted via withPlatform — no pool, no flag logic, never falls
 * back to Prisma on error (flag-off is the rollback; the service
 * wires dual-path selection). Parameterized pure SQL only
 * ($1 placeholders, Rust/SQLx-shareable); no raw-SQL escape hatch.
 *
 * Scope: SAFE READS ONLY — the two internal resolve lookups
 * (by storeId, by provider+domain). PINNED on Prisma: claim
 * (tenant probe, create, P2002 idempotent-retry read), release,
 * updateStatus + its re-read, syncReport + its re-read, the
 * PENDING expiry sweep, forceUnbind (binding read, tenant slug
 * read, delete) — every write and write-adjacent read.
 *
 * Secret discipline: the binding row carries no credential/token
 * columns (credentials live in the tenant DB Store row, never in
 * this registry), and these queries select ONLY the Prisma
 * select shape { tenantId, status } — identityFingerprint,
 * providerStoreId and domainNormalised are never selected on the
 * resolve path, so a resolve response can never leak another
 * tenant's store identity. Generic-404 semantics stay in the
 * service (null here = same NotFound as Prisma path).
 *
 * Provider is bound and cast to the StoreProvider enum; the
 * domain arrives already normalised by the service (trim +
 * lowercase), exactly as the Prisma path receives it.
 */

export interface ExternalStoreBindingResolveRow {
  tenantId: string;
  status: string;
}

function mapRow(row: Record<string, unknown>): ExternalStoreBindingResolveRow {
  return {
    tenantId: row.tenantId as string,
    status: row.status as string,
  };
}

/** Resolve by storeId (PK lookup), or null (caller generic-404s). */
export async function resolveBindingByStoreId(
  tx: PlatformTx,
  storeId: string,
): Promise<ExternalStoreBindingResolveRow | null> {
  const rows = await tx.query(
    'SELECT "tenantId", status FROM "TenantExternalStoreBinding" ' +
      'WHERE "storeId" = $1 LIMIT 1',
    [storeId],
  );
  return rows.length === 0 ? null : mapRow(rows[0]);
}

/**
 * Resolve by provider + normalised domain (unique pair), or null.
 * findFirst parity: the (provider, domainNormalised) unique makes
 * this at most one row for non-null domains.
 */
export async function resolveBindingByProviderDomain(
  tx: PlatformTx,
  provider: string,
  domainNormalised: string,
): Promise<ExternalStoreBindingResolveRow | null> {
  const rows = await tx.query(
    'SELECT "tenantId", status FROM "TenantExternalStoreBinding" ' +
      'WHERE provider = $1::"StoreProvider" AND "domainNormalised" = $2 ' +
      "LIMIT 1",
    [provider, domainNormalised],
  );
  return rows.length === 0 ? null : mapRow(rows[0]);
}

/**
 * external-stores.writes (P4-C): claim/release/updateStatus only.
 * P11-B CONVERTED: syncReport whole-op (SYSTEM; D1 audit per
 * report — audit-volume divergence stated for the flip call,
 * flag OFF until Boss accepts it) and the forceUnbind pre-read
 * leg (binding + tenant slug, operator read). PINNED:
 * forceUnbind delete+audit — the external tenant-backend fetch
 * + INTERNAL_SERVICE_SECRET run before it, and this purpose is
 * system-only (no operator roles), so a SQL delete would lose
 * the SUPERADMIN actor attribution Prisma's audit.record
 * carries; refused until a purpose/role decision. No external
 * call ever runs inside these transactions.
 */

export interface ExternalStoreBindingSqlRow {
  storeId: string;
  tenantId: string;
  provider: string;
  providerStoreId: string | null;
  domainNormalised: string | null;
  identityFingerprint: string;
  status: string;
  lastSyncAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const BINDING_COLUMNS =
  '"storeId", "tenantId", provider, "providerStoreId", ' +
  '"domainNormalised", "identityFingerprint", status, ' +
  '("lastSyncAt" AT TIME ZONE \'UTC\') AS "lastSyncAt", "lastError", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function toBindingDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function mapBinding(row: Record<string, unknown>): ExternalStoreBindingSqlRow {
  return {
    storeId: row.storeId as string,
    tenantId: row.tenantId as string,
    provider: row.provider as string,
    providerStoreId: row.providerStoreId as string | null,
    domainNormalised: row.domainNormalised as string | null,
    identityFingerprint: row.identityFingerprint as string,
    status: row.status as string,
    lastSyncAt:
      row.lastSyncAt === null || row.lastSyncAt === undefined
        ? null
        : toBindingDate(row.lastSyncAt),
    lastError: row.lastError as string | null,
    createdAt: toBindingDate(row.createdAt),
    updatedAt: toBindingDate(row.updatedAt),
  };
}

/** Claim pre-read: tenant must exist (generic NotFound in service). */
export async function tenantExistsForBinding(
  tx: PlatformTx,
  tenantId: string,
): Promise<boolean> {
  const rows = await tx.query('SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1', [
    tenantId,
  ]);
  return rows.length > 0;
}

export interface InsertBindingSql {
  storeId: string;
  tenantId: string;
  provider: string;
  providerStoreId: string | null;
  domainNormalised: string | null;
  identityFingerprint: string;
}

/**
 * Claim insert. ON CONFLICT DO NOTHING (all uniques: storeId PK,
 * fingerprint, provider+domain) instead of catching 23505, which
 * would abort the tx and make the idempotent-retry read
 * impossible in the same transaction. Null = collision; the
 * service then reads the existing row in the same tx and applies
 * the exact Prisma-path idempotent/generic-409 logic.
 */
export async function insertBindingOnConflictDoNothing(
  tx: PlatformTx,
  data: InsertBindingSql,
): Promise<ExternalStoreBindingSqlRow | null> {
  const rows = await tx.query(
    'INSERT INTO "TenantExternalStoreBinding" ("storeId", "tenantId", ' +
      'provider, "providerStoreId", "domainNormalised", ' +
      '"identityFingerprint", status, "createdAt", "updatedAt") ' +
      "VALUES ($1, $2, $3::\"StoreProvider\", $4, $5, $6, 'PENDING', now(), now()) " +
      `ON CONFLICT DO NOTHING RETURNING ${BINDING_COLUMNS}`,
    [
      data.storeId,
      data.tenantId,
      data.provider,
      data.providerStoreId,
      data.domainNormalised,
      data.identityFingerprint,
    ],
  );
  return rows.length === 0 ? null : mapBinding(rows[0]);
}

/** Full binding row by storeId (idempotent-retry read), or null. */
export async function bindingByStoreId(
  tx: PlatformTx,
  storeId: string,
): Promise<ExternalStoreBindingSqlRow | null> {
  const rows = await tx.query(
    `SELECT ${BINDING_COLUMNS} FROM "TenantExternalStoreBinding" ` +
      'WHERE "storeId" = $1 LIMIT 1',
    [storeId],
  );
  return rows.length === 0 ? null : mapBinding(rows[0]);
}

/** Release a PENDING binding; null when absent/not PENDING. */
export async function deletePendingBinding(
  tx: PlatformTx,
  storeId: string,
): Promise<{ storeId: string; tenantId: string } | null> {
  const rows = await tx.query(
    'DELETE FROM "TenantExternalStoreBinding" ' +
      "WHERE \"storeId\" = $1 AND status = 'PENDING' " +
      'RETURNING "storeId", "tenantId"',
    [storeId],
  );
  if (rows.length === 0) return null;
  return {
    storeId: rows[0].storeId as string,
    tenantId: rows[0].tenantId as string,
  };
}

/** Status update + full row in one statement; null when absent. */
export async function updateBindingStatus(
  tx: PlatformTx,
  storeId: string,
  status: string,
): Promise<ExternalStoreBindingSqlRow | null> {
  const rows = await tx.query(
    'UPDATE "TenantExternalStoreBinding" ' +
      'SET status = $2::"BindingStatus", "updatedAt" = now() ' +
      `WHERE "storeId" = $1 RETURNING ${BINDING_COLUMNS}`,
    [storeId, status],
  );
  return rows.length === 0 ? null : mapBinding(rows[0]);
}

/**
 * external-stores.writes harder subset (P6-D): PENDING expiry sweep.
 * Was pinned in P4-C because D1 audit-per-tick would spam AuditLog
 * (normal case 0 expired). Resolved without a shared allowlist
 * change: the existence gate runs INSIDE the write tx; when nothing
 * is stale the closure throws ExpireGateEmpty, the tx rolls back
 * (nothing was written) and the facade never inserts the audit
 * descriptor — no audit row on the normal tick, exactly one SYSTEM
 * audit row (after={expired:count}) on a non-empty sweep. The
 * conditional DELETE is the truth; rows expiring after the gate
 * wait for the next tick, same race class as Prisma.
 */
export class ExpireGateEmpty extends Error {
  constructor() {
    super("no pending binding past TTL");
    this.name = "ExpireGateEmpty";
  }
}

export async function expirePendingBindings(
  tx: PlatformTx,
  cutoff: Date,
): Promise<{ expired: number }> {
  const gate = await tx.query(
    'SELECT 1 AS one FROM "TenantExternalStoreBinding" ' +
      "WHERE status = 'PENDING' AND \"createdAt\" < $1 LIMIT 1",
    [cutoff.toISOString().replace(/Z$/, "")],
  );
  if (gate.length === 0) throw new ExpireGateEmpty();
  const rows = await tx.query(
    'DELETE FROM "TenantExternalStoreBinding" ' +
      "WHERE status = 'PENDING' AND \"createdAt\" < $1 RETURNING \"storeId\"",
    [cutoff.toISOString().replace(/Z$/, "")],
  );
  return { expired: rows.length };
}

/**
 * Sync-health report whole-op: conditional update + response
 * shape in one statement; null when absent (caller generic-404s,
 * exact Prisma updateMany-count semantics). lastError omitted =
 * untouched, explicit null = cleared (Prisma spread parity).
 */
export async function syncReportBindingRow(
  tx: PlatformTx,
  storeId: string,
  lastSyncAt: Date,
  lastError: string | null | undefined,
): Promise<{
  storeId: string;
  tenantId: string;
  lastSyncAt: Date | null;
  lastError: string | null;
} | null> {
  const rows = await tx.query(
    'UPDATE "TenantExternalStoreBinding" SET ' +
      '"lastSyncAt" = $2::timestamp, ' +
      '"lastError" = CASE WHEN $4 THEN $3 ELSE "lastError" END, ' +
      '"updatedAt" = now() WHERE "storeId" = $1 ' +
      'RETURNING "storeId", "tenantId", ' +
      '("lastSyncAt" AT TIME ZONE \'UTC\') AS "lastSyncAt", "lastError"',
    [
      storeId,
      lastSyncAt.toISOString().replace(/Z$/, ""),
      lastError ?? null,
      lastError !== undefined,
    ],
  );
  if (rows.length === 0) return null;
  return {
    storeId: rows[0].storeId as string,
    tenantId: rows[0].tenantId as string,
    lastSyncAt:
      rows[0].lastSyncAt === null || rows[0].lastSyncAt === undefined
        ? null
        : toBindingDate(rows[0].lastSyncAt),
    lastError: rows[0].lastError as string | null,
  };
}

export interface ForceUnbindPreRead {
  binding: {
    tenantId: string;
    provider: string;
    domainNormalised: string | null;
    status: string;
  } | null;
  tenantSlug: string | null;
}

/**
 * forceUnbind pre-read leg: binding guard fields + tenant slug
 * in one read tx (only consumed columns; identityFingerprint is
 * never selected). The external release + delete stay pinned.
 */
export async function forceUnbindPreReadRow(
  tx: PlatformTx,
  tenantId: string,
  storeId: string,
): Promise<ForceUnbindPreRead> {
  const bindings = await tx.query(
    'SELECT "tenantId", provider, "domainNormalised", status ' +
      'FROM "TenantExternalStoreBinding" WHERE "storeId" = $1 LIMIT 1',
    [storeId],
  );
  const tenants = await tx.query(
    'SELECT slug FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  return {
    binding:
      bindings.length === 0
        ? null
        : {
            tenantId: bindings[0].tenantId as string,
            provider: bindings[0].provider as string,
            domainNormalised: bindings[0].domainNormalised as
              | string
              | null,
            status: bindings[0].status as string,
          },
    tenantSlug:
      tenants.length === 0 ? null : (tenants[0].slug as string),
  };
}

/**
 * Packet27-B forceUnbind delete leg: conditional DELETE scoped to
 * the pre-read tenant (defence in depth — a binding re-claimed by
 * another tenant between release and delete is never deleted).
 * Returns the deleted guard fields for the D1 audit before-shape;
 * identityFingerprint is never selected. Null = already gone /
 * tenant mismatch (caller synthesises the Prisma-era outcome).
 */
export async function deleteBindingRow(
  tx: PlatformTx,
  tenantId: string,
  storeId: string,
): Promise<{
  provider: string;
  domainNormalised: string | null;
  status: string;
} | null> {
  const rows = await tx.query(
    'DELETE FROM "TenantExternalStoreBinding" ' +
      'WHERE "storeId" = $1 AND "tenantId" = $2 ' +
      'RETURNING provider, "domainNormalised", status',
    [storeId, tenantId],
  );
  if (rows.length === 0) return null;
  return {
    provider: rows[0].provider as string,
    domainNormalised: rows[0].domainNormalised as string | null,
    status: rows[0].status as string,
  };
}
