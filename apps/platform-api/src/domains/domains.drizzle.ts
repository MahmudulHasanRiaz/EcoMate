import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for platform domains (domains.reads,
 * P2-D; leads.reads pilot pattern). Pure functions on a PlatformTx
 * the caller minted via withPlatform — no pool, no flag logic, no
 * Prisma fallback on error (flag-off is the rollback).
 * Parameterized pure SQL only ($1 placeholders, Rust/SQLx-shareable).
 *
 * Sites (7): resolveRedirectTarget domain-by-host + main-host,
 * isTlsHostAllowed domain-by-host + tenant-by-slug, domain-probe
 * host check, internal-domains ownership check, domain-verification
 * poll batch. Exact Prisma select shapes of the reads replaced.
 *
 * SECRETS: TenantDomain."verificationToken" is NEVER selected here.
 * The token-bearing reads — DomainsService.list / listAll, whose rows
 * feed the console + tenant DNS-instruction builders — therefore stay
 * Prisma-pinned in this packet: converting them without the token
 * would silently empty the TXT instruction when the flag flips.
 * Coordinator/Boss call at flip time (serve DNS instructions from a
 * dedicated audited read, or keep those two reads pinned).
 * Write-path guard reads (verify/setMain/setRedirect/remove/recheck,
 * enrichOne, tenantForFeatureGate) also stay Prisma-pinned.
 *
 * Dates: timestamp(3) wall time = UTC (Prisma's reading);
 * `(col AT TIME ZONE 'UTC')` + mapper normalisation (leads
 * convention). The poll cutoff binds as ISO text with Z stripped so
 * the comparison is wall-time to wall-time on any session TZ.
 *
 * Divergences (ordering only where Prisma left it unspecified):
 * poll batch "lastCheckedAt" ASC, id ASC (Prisma: lastCheckedAt asc
 * alone); main-host findFirst orders isPrimary rows by createdAt
 * ASC, id ASC (Prisma: unspecified — at most one primary by
 * invariant, tiebreaker is belt-and-braces).
 */

export interface RedirectDomainRow {
  tenantId: string;
  type: string;
  role: string;
  status: string;
  isPrimary: boolean;
  tenant: { status: string };
}

export interface TlsDomainRow {
  type: string;
  status: string;
  tenant: { status: string };
}

function wallTime(value: Date): string {
  return value.toISOString().replace('Z', '');
}

/** resolveRedirectTarget: domain by host + tenant status. */
export async function redirectDomainByHost(
  tx: PlatformTx,
  host: string,
): Promise<RedirectDomainRow | null> {
  const rows = await tx.query(
    'SELECT d."tenantId", d.type, d.role, d.status, d."isPrimary", ' +
      't.status AS "tenant_status" ' +
      'FROM "TenantDomain" d JOIN "Tenant" t ON t.id = d."tenantId" ' +
      'WHERE d.host = $1 LIMIT 1',
    [host],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    tenantId: row.tenantId as string,
    type: row.type as string,
    role: row.role as string,
    status: row.status as string,
    isPrimary: row.isPrimary as boolean,
    tenant: { status: row.tenant_status as string },
  };
}

/** resolveRedirectTarget: the tenant's main (primary) host. */
export async function mainHostForTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ host: string } | null> {
  const rows = await tx.query(
    'SELECT host FROM "TenantDomain" ' +
      'WHERE "tenantId" = $1 AND "isPrimary" = true ' +
      'ORDER BY "createdAt" ASC, id ASC LIMIT 1',
    [tenantId],
  );
  return rows.length > 0 ? { host: rows[0].host as string } : null;
}

/** isTlsHostAllowed: domain by host + tenant status. */
export async function tlsDomainByHost(
  tx: PlatformTx,
  host: string,
): Promise<TlsDomainRow | null> {
  const rows = await tx.query(
    'SELECT d.type, d.status, t.status AS "tenant_status" ' +
      'FROM "TenantDomain" d JOIN "Tenant" t ON t.id = d."tenantId" ' +
      'WHERE d.host = $1 LIMIT 1',
    [host],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    type: row.type as string,
    status: row.status as string,
    tenant: { status: row.tenant_status as string },
  };
}

/** isTlsHostAllowed fallback: tenant status by slug. */
export async function tenantStatusBySlug(
  tx: PlatformTx,
  slug: string,
): Promise<{ status: string } | null> {
  const rows = await tx.query(
    'SELECT status FROM "Tenant" WHERE slug = $1 LIMIT 1',
    [slug],
  );
  return rows.length > 0 ? { status: rows[0].status as string } : null;
}

/** Domain-probe endpoint: type/status of an exact host. */
export async function probeDomainByHost(
  tx: PlatformTx,
  host: string,
): Promise<{ type: string; status: string } | null> {
  const rows = await tx.query(
    'SELECT type, status FROM "TenantDomain" WHERE host = $1 LIMIT 1',
    [host],
  );
  return rows.length > 0
    ? { type: rows[0].type as string, status: rows[0].status as string }
    : null;
}

/** Internal-domains recheck scoping: domain owned by this tenant? */
export async function ownedDomainId(
  tx: PlatformTx,
  domainId: string,
  tenantId: string,
): Promise<{ id: string } | null> {
  const rows = await tx.query(
    'SELECT id FROM "TenantDomain" WHERE id = $1 AND "tenantId" = $2 LIMIT 1',
    [domainId, tenantId],
  );
  return rows.length > 0 ? { id: rows[0].id as string } : null;
}

/** Domain-verification poll batch: due pending/failed custom domains. */
export async function pendingVerificationDomains(
  tx: PlatformTx,
  cutoff: Date,
  take = 25,
): Promise<Array<{ id: string; tenantId: string }>> {
  const rows = await tx.query(
    'SELECT id, "tenantId" FROM "TenantDomain" ' +
      "WHERE type = 'CUSTOM'::\"TenantDomainType\" " +
      'AND status IN ($1::"TenantDomainStatus", $2::"TenantDomainStatus") ' +
      'AND ("lastCheckedAt" IS NULL OR "lastCheckedAt" < $3) ' +
      'ORDER BY "lastCheckedAt" ASC, id ASC LIMIT $4',
    ['PENDING', 'FAILED', wallTime(cutoff), take],
  );
  return rows.map((row) => ({
    id: row.id as string,
    tenantId: row.tenantId as string,
  }));
}
