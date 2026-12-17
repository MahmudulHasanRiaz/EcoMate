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
