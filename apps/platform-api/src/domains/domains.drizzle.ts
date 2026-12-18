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
 * Write-path guard reads converted P10-D (shared pre-read sweep
 * at the bottom: setMain/setRedirect/remove/recheck guards,
 * enrichOne main host, tenantForFeatureGate, requireTenant,
 * verify siblings, redirect count) under this same closure.
 * Platform P12-C: list/listAll token-bearing rows, verify's
 * guard read and addDomain's token-writing create convert
 * under the separate domains.secret closure (see
 * domains.secret.drizzle.ts) — this file still never selects
 * the token. The writes themselves are domains.writes at the
 * bottom (P4-D).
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

/**
 * Write path (domains.writes, P4-D). Same rules: parameterized pure
 * SQL on a PlatformTx, exact Prisma row shape MINUS the secret —
 * "verificationToken" is never selected, returned, or written here.
 * The service merges the token it already holds from the pinned
 * Prisma guard read into the returned shape, so the API shape is
 * byte-identical while the secret never crosses the SQL path.
 * addDomain stays Prisma-pinned (its create writes a fresh token).
 * Guard reads converted P10-D under domains.reads (sweep at the
 * bottom; token never selected, merged as null when both flags
 * are ON — see sweep header). DNS/probe externals stay outside
 * any tx.
 * `updatedAt` is bound explicitly (Prisma @updatedAt is client-side;
 * the column has no DB default/trigger to lean on). A single-row
 * update/delete matching 0 rows synthesises Prisma's P2025.
 */
export interface DomainWriteRow {
  id: string;
  tenantId: string;
  host: string;
  type: string;
  baseDomain: string | null;
  isPrimary: boolean;
  role: string;
  isApex: boolean;
  makePrimaryOnVerify: boolean;
  status: string;
  tlsStatus: string | null;
  verifiedAt: Date | null;
  lastCheckedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export const DOMAIN_RETURNING =
  'id, "tenantId", host, type, "baseDomain", "isPrimary", role, ' +
  '"isApex", "makePrimaryOnVerify", status, "tlsStatus", ' +
  '("verifiedAt" AT TIME ZONE \'UTC\') AS "verifiedAt", ' +
  '("lastCheckedAt" AT TIME ZONE \'UTC\') AS "lastCheckedAt", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function toDomainDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

export function mapDomainRow(row: Record<string, unknown>): DomainWriteRow {
  return {
    id: row.id as string,
    tenantId: row.tenantId as string,
    host: row.host as string,
    type: row.type as string,
    baseDomain: row.baseDomain as string | null,
    isPrimary: row.isPrimary as boolean,
    role: row.role as string,
    isApex: row.isApex as boolean,
    makePrimaryOnVerify: row.makePrimaryOnVerify as boolean,
    status: row.status as string,
    tlsStatus: row.tlsStatus as string | null,
    verifiedAt: toDomainDate(row.verifiedAt),
    lastCheckedAt: toDomainDate(row.lastCheckedAt),
    createdAt: toDomainDate(row.createdAt) as Date,
    updatedAt: toDomainDate(row.updatedAt) as Date,
  };
}

function domainNotFound(): Error & { code: string } {
  return Object.assign(
    new Error('An operation failed because it depends on one or more ' +
      'records that were required but not found.'),
    { code: 'P2025' },
  );
}

/** verify (not verified): stamp lastCheckedAt + isApex. */
export async function markDomainChecked(
  tx: PlatformTx,
  id: string,
  now: Date,
  isApex: boolean,
): Promise<DomainWriteRow> {
  const rows = await tx.query(
    'UPDATE "TenantDomain" SET "lastCheckedAt" = $2, "isApex" = $3, ' +
      `"updatedAt" = $2 WHERE id = $1 RETURNING ${DOMAIN_RETURNING}`,
    [id, wallTime(now), isApex],
  );
  if (rows.length === 0) throw domainNotFound();
  return mapDomainRow(rows[0]);
}

/**
 * verify (verified): optional demote-siblings + promote/verify the
 * domain, one tx (the Prisma $transaction pair). Demoted siblings
 * get the same updatedAt Prisma's updateMany would stamp.
 */
export async function verifyDomainRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    id: string;
    now: Date;
    isApex: boolean;
    promote: boolean;
  },
): Promise<DomainWriteRow> {
  if (input.promote) {
    await tx.query(
      'UPDATE "TenantDomain" SET "isPrimary" = false, "updatedAt" = $3 ' +
        'WHERE "tenantId" = $1 AND id <> $2',
      [input.tenantId, input.id, wallTime(input.now)],
    );
  }
  const rows = await tx.query(
    'UPDATE "TenantDomain" SET status = $2::"TenantDomainStatus", ' +
      '"verifiedAt" = $3, "lastCheckedAt" = $3, "tlsStatus" = $4, ' +
      '"isPrimary" = $5, "isApex" = $6, "makePrimaryOnVerify" = false, ' +
      `"updatedAt" = $3 WHERE id = $1 RETURNING ${DOMAIN_RETURNING}`,
    [
      input.id,
      'VERIFIED',
      wallTime(input.now),
      'PENDING',
      input.promote,
      input.isApex,
    ],
  );
  if (rows.length === 0) throw domainNotFound();
  return mapDomainRow(rows[0]);
}

/** setMain: demote siblings + make this row the STANDARD main host. */
export async function setMainDomainRow(
  tx: PlatformTx,
  tenantId: string,
  id: string,
  now: Date,
): Promise<DomainWriteRow> {
  await tx.query(
    'UPDATE "TenantDomain" SET "isPrimary" = false, "updatedAt" = $3 ' +
      'WHERE "tenantId" = $1 AND id <> $2',
    [tenantId, id, wallTime(now)],
  );
  const rows = await tx.query(
    'UPDATE "TenantDomain" SET "isPrimary" = true, ' +
      'role = $2::"TenantDomainRole", "makePrimaryOnVerify" = false, ' +
      `"updatedAt" = $3 WHERE id = $1 RETURNING ${DOMAIN_RETURNING}`,
    [id, 'STANDARD', wallTime(now)],
  );
  if (rows.length === 0) throw domainNotFound();
  return mapDomainRow(rows[0]);
}

/** setRedirect: flip role REDIRECT/STANDARD. */
export async function setDomainRedirectRow(
  tx: PlatformTx,
  id: string,
  enabled: boolean,
  now: Date,
): Promise<DomainWriteRow> {
  const rows = await tx.query(
    'UPDATE "TenantDomain" SET role = $2::"TenantDomainRole", ' +
      `"updatedAt" = $3 WHERE id = $1 RETURNING ${DOMAIN_RETURNING}`,
    [id, enabled ? 'REDIRECT' : 'STANDARD', wallTime(now)],
  );
  if (rows.length === 0) throw domainNotFound();
  return mapDomainRow(rows[0]);
}

/**
 * remove: delete + (was primary) promote the platform subdomain, one
 * tx — the Prisma path ran these as separate calls; atomicity only
 * removes the no-primary window, shape/result unchanged. Subdomain
 * pick orders createdAt/id (Prisma findFirst left it unspecified;
 * at most one SUBDOMAIN row by invariant).
 */
export async function removeDomainRow(
  tx: PlatformTx,
  input: { tenantId: string; id: string; wasPrimary: boolean; now: Date },
): Promise<{ deleted: true; domainId: string }> {
  const rows = await tx.query(
    'DELETE FROM "TenantDomain" WHERE id = $1 RETURNING id',
    [input.id],
  );
  if (rows.length === 0) throw domainNotFound();
  if (input.wasPrimary) {
    const subs = await tx.query(
      'SELECT id FROM "TenantDomain" WHERE "tenantId" = $1 ' +
        'AND type = $2::"TenantDomainType" ' +
        'ORDER BY "createdAt" ASC, id ASC LIMIT 1',
      [input.tenantId, 'SUBDOMAIN'],
    );
    if (subs.length > 0) {
      await tx.query(
        'UPDATE "TenantDomain" SET "isPrimary" = true, ' +
          '"updatedAt" = $2 WHERE id = $1',
        [subs[0].id as string, wallTime(input.now)],
      );
    }
  }
  return { deleted: true, domainId: input.id };
}

/**
 * Shared guard pre-reads (platform P10-D sweep, domains.reads).
 * These were the Prisma-pinned pre-reads shared by the Prisma
 * fallback and the domains.writes SQL path. Converted under the
 * EXISTING domains.reads closure/purpose: operator identity on
 * console surfaces, SYSTEM identity on internal/job surfaces,
 * legacy bare-string actor stays Prisma (no role to mint).
 * verificationToken is NEVER selected: the guard row carries it
 * as null to hold the Prisma key shape. Divergence at flip
 * (Boss call, tenants list/detail precedent): when reads+writes
 * are both ON, setMain/setRedirect responses carry
 * verificationToken: null instead of the stored token (the
 * console's DNS instructions come from list, which stays
 * Prisma-pinned token-bearing, as does verify's guard read —
 * TXT comparison needs the token value itself).
 */
export type DomainGuardRow = DomainWriteRow & {
  verificationToken: null;
};

/** setMain/setRedirect/remove guard: full row minus the secret. */
export async function domainGuardRow(
  tx: PlatformTx,
  tenantId: string,
  domainId: string,
): Promise<DomainGuardRow | null> {
  const rows = await tx.query(
    `SELECT ${DOMAIN_RETURNING} FROM "TenantDomain" ` +
      'WHERE id = $1 AND "tenantId" = $2 LIMIT 1',
    [domainId, tenantId],
  );
  if (rows.length === 0) return null;
  return { ...mapDomainRow(rows[0]), verificationToken: null };
}

/** recheck guard select {id, tenantId} exactly. */
export async function domainGuardById(
  tx: PlatformTx,
  domainId: string,
): Promise<{ id: string; tenantId: string } | null> {
  const rows = await tx.query(
    'SELECT id, "tenantId" FROM "TenantDomain" WHERE id = $1 LIMIT 1',
    [domainId],
  );
  if (rows.length === 0) return null;
  return {
    id: rows[0].id as string,
    tenantId: rows[0].tenantId as string,
  };
}

/** verify promotion census: sibling select shape exactly. */
export async function domainSiblings(
  tx: PlatformTx,
  tenantId: string,
): Promise<
  Array<{
    id: string;
    type: string;
    status: string;
    isPrimary: boolean;
    role: string;
  }>
> {
  const rows = await tx.query(
    'SELECT id, type, status, "isPrimary", role FROM "TenantDomain" ' +
      'WHERE "tenantId" = $1 ORDER BY "createdAt" ASC, id ASC',
    [tenantId],
  );
  return rows.map((row) => ({
    id: row.id as string,
    type: row.type as string,
    status: row.status as string,
    isPrimary: row.isPrimary as boolean,
    role: row.role as string,
  }));
}

/** remove guard: REDIRECT aliases pointing at this main host. */
export async function redirectDomainCount(
  tx: PlatformTx,
  tenantId: string,
  excludeDomainId: string,
): Promise<number> {
  const rows = await tx.query(
    'SELECT count(*)::int AS count FROM "TenantDomain" ' +
      'WHERE "tenantId" = $1 AND role = $2::"TenantDomainRole" ' +
      'AND id <> $3',
    [tenantId, 'REDIRECT', excludeDomainId],
  );
  return rows[0].count as number;
}

/** requireTenant select {id} exactly. */
export async function tenantExistsRow(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ id: string } | null> {
  const rows = await tx.query(
    'SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  return rows.length > 0 ? { id: rows[0].id as string } : null;
}

export interface TenantFeatureGateRow {
  id: string;
  slug: string;
  planVersion: { features: string[] } | null;
  subscription: {
    planVersion: { features: string[] } | null;
    addOns: Array<{
      addOn: { slug: string; features: unknown } | null;
    }>;
  } | null;
  purchases: Array<{ type: string; effect: unknown }>;
}

function toJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * tenantForFeatureGate exact select shape: plan features +
 * subscription plan features + ACTIVE add-ons (startedAt <= now
 * and not ended — activeAddOnWhere verbatim) + APPLIED
 * FEATURE_UNLOCK purchases. No secret columns.
 */
export async function tenantFeatureGateRow(
  tx: PlatformTx,
  tenantId: string,
  now: Date,
): Promise<TenantFeatureGateRow | null> {
  const rows = await tx.query(
    'SELECT t.id, t.slug, pv.features AS "pv_features", ' +
      's.id AS "sub_id", spv.features AS "spv_features" ' +
      'FROM "Tenant" t ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = t."planVersionId" ' +
      'LEFT JOIN "Subscription" s ON s."tenantId" = t.id ' +
      'LEFT JOIN "PlanVersion" spv ON spv.id = s."planVersionId" ' +
      'WHERE t.id = $1 LIMIT 1',
    [tenantId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  const nowWall = wallTime(now);
  const addOnRows =
    row.sub_id === null || row.sub_id === undefined
      ? []
      : await tx.query(
          'SELECT a.slug AS slug, a.features AS features ' +
            'FROM "SubscriptionAddOn" sa ' +
            'JOIN "AddOn" a ON a.id = sa."addOnId" ' +
            'WHERE sa."subscriptionId" = $1 ' +
            'AND sa."startedAt" <= $2::timestamp ' +
            'AND (sa."endedAt" IS NULL OR sa."endedAt" > $2::timestamp) ' +
            'ORDER BY sa."startedAt" ASC, sa.id ASC',
          [row.sub_id as string, nowWall],
        );
  const purchaseRows = await tx.query(
    'SELECT type, effect FROM "TenantPurchase" ' +
      'WHERE "tenantId" = $1 AND status = $2::"PurchaseStatus" ' +
      'AND type = $3::"PurchaseType" ' +
      'ORDER BY "createdAt" ASC, id ASC',
    [tenantId, 'APPLIED', 'FEATURE_UNLOCK'],
  );
  return {
    id: row.id as string,
    slug: row.slug as string,
    planVersion:
      row.pv_features === null || row.pv_features === undefined
        ? null
        : { features: row.pv_features as string[] },
    subscription:
      row.sub_id === null || row.sub_id === undefined
        ? null
        : {
            planVersion:
              row.spv_features === null || row.spv_features === undefined
                ? null
                : { features: row.spv_features as string[] },
            addOns: addOnRows.map((addOn) => ({
              addOn: {
                slug: addOn.slug as string,
                features: toJsonValue(addOn.features),
              },
            })),
          },
    purchases: purchaseRows.map((purchase) => ({
      type: purchase.type as string,
      effect: toJsonValue(purchase.effect),
    })),
  };
}

/**
 * listAll redirect-target census (platform P11-C, domains.reads):
 * primary host per tenant for the page's tenant ids — the exact
 * Prisma select {tenantId, host} where isPrimary. This sub-read
 * is non-secret and converts even though the token-bearing page
 * rows above it stay Prisma-pinned (secret-token leg, not
 * converted); the two reads were never one tx on the Prisma
 * path either (page tx, then primaries), so no atomicity splits.
 * Ordering pinned tenantId/host (Prisma unspecified; at most one
 * primary per tenant by invariant, map fold is order-insensitive
 * unless that invariant is already broken).
 */
export async function primaryHostsForTenants(
  tx: PlatformTx,
  tenantIds: string[],
): Promise<Array<{ tenantId: string; host: string }>> {
  if (tenantIds.length === 0) return [];
  const rows = await tx.query(
    'SELECT "tenantId", host FROM "TenantDomain" ' +
      'WHERE "tenantId" = ANY($1::text[]) AND "isPrimary" = true ' +
      'ORDER BY "tenantId" ASC, host ASC',
    [tenantIds],
  );
  return rows.map((row) => ({
    tenantId: row.tenantId as string,
    host: row.host as string,
  }));
}
