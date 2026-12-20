import { randomUUID } from 'node:crypto';
import type { PlatformTx } from '../database';
import {
  DOMAIN_RETURNING,
  mainHostForTenant,
  mapDomainRow,
  primaryHostsForTenants,
  type DomainWriteRow,
} from './domains.drizzle';

/**
 * Drizzle/SQL-first domains SECRET legs (domains.secret closure,
 * platform P12-C; Boss-approved secret design, P10-C). Pure
 * functions on a PlatformTx minted via withPlatform — no pool,
 * no flag logic, no Prisma fallback. Parameterized pure SQL
 * only ($1 placeholders).
 *
 * Strict purposes (registered P12-D; closure unregistered —
 * flag fails to Prisma until the coordinator registers it):
 *  - 'domains.secret.read'  system-only read, jobs
 *    'internal-domains' / 'domain-verification' (console
 *    surfaces reach it only after the controller guard; read
 *    class carries no audit descriptor — operator attribution
 *    for token disclosure is a coordinator line, P12-C report).
 *  - 'domains.secret.write' operator SUPERADMIN/BILLING/SUPPORT
 *    or system 'internal-domains' (addDomain create, D1 audit
 *    in-tx; the fresh token is a write bind and RETURNING
 *    carries it because today's wire shape requires
 *    domain.verificationToken + the DNS TXT instruction).
 *
 * verificationToken leaves this file only inside the exact row
 * shapes the Prisma path already returned (list/listAll rows,
 * verify guard/checks/dns, addDomain domain+dns,
 * setMain/setRedirect rows). It is never logged and never in
 * an audit payload.
 */

export type DomainTokenRow = DomainWriteRow & {
  verificationToken: string | null;
};

const TOKEN_COLUMNS =
  'id, "tenantId", host, type, "baseDomain", "isPrimary", role, ' +
  '"isApex", "makePrimaryOnVerify", "verificationToken", status, ' +
  '"tlsStatus", ' +
  '("verifiedAt" AT TIME ZONE \'UTC\') AS "verifiedAt", ' +
  '("lastCheckedAt" AT TIME ZONE \'UTC\') AS "lastCheckedAt", ' +
  '("createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapTokenRow(row: Record<string, unknown>): DomainTokenRow {
  const base = mapDomainRow(row);
  // Schema key order (Prisma shape): verificationToken sits
  // between makePrimaryOnVerify and status.
  const {
    status,
    tlsStatus,
    verifiedAt,
    lastCheckedAt,
    createdAt,
    updatedAt,
    ...head
  } = base;
  return {
    ...head,
    verificationToken: (row.verificationToken as string | null) ?? null,
    status,
    tlsStatus,
    verifiedAt,
    lastCheckedAt,
    createdAt,
    updatedAt,
  };
}

function wallTime(value: Date): string {
  return value.toISOString().replace(/Z$/, '');
}

/** list(): tenant rows incl. token, Prisma order + id tiebreak. */
export async function domainTokenRowsForTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<DomainTokenRow[]> {
  const rows = await tx.query(
    `SELECT ${TOKEN_COLUMNS} FROM "TenantDomain" WHERE "tenantId" = $1 ` +
      'ORDER BY "isPrimary" DESC, "createdAt" ASC, id ASC',
    [tenantId],
  );
  return rows.map(mapTokenRow);
}

export interface DomainTokenPageRow extends DomainTokenRow {
  tenant: { id: string; name: string; slug: string };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * listAll(): page rows incl. token + tenant summary + total +
 * primaries census, one tx (Prisma: page+count $transaction,
 * then a separate primaries read — one snapshot is a gain).
 * Search mirrors Prisma contains/insensitive on host/tenant
 * name/tenant slug (ILIKE with escaped wildcards).
 */
export async function domainTokenPage(
  tx: PlatformTx,
  input: {
    status?: string;
    search?: string;
    skip: number;
    take: number;
  },
): Promise<{
  data: DomainTokenPageRow[];
  total: number;
  primaries: Array<{ tenantId: string; host: string }>;
}> {
  const params: unknown[] = [];
  const clauses: string[] = [];
  if (input.status) {
    params.push(input.status);
    clauses.push(`d.status = $${params.length}::"TenantDomainStatus"`);
  }
  if (input.search) {
    params.push(`%${escapeLike(input.search)}%`);
    const p = `$${params.length}`;
    clauses.push(
      `(d.host ILIKE ${p} ESCAPE '\\' OR t.name ILIKE ${p} ESCAPE '\\' ` +
        `OR t.slug ILIKE ${p} ESCAPE '\\')`,
    );
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')} ` : '';
  const totalRows = await tx.query(
    'SELECT count(*)::int AS count FROM "TenantDomain" d ' +
      `JOIN "Tenant" t ON t.id = d."tenantId" ${where}`,
    params,
  );
  const pageParams = [...params, input.take, input.skip];
  const rows = await tx.query(
    'SELECT d.id, d."tenantId", d.host, d.type, d."baseDomain", ' +
      'd."isPrimary", d.role, d."isApex", d."makePrimaryOnVerify", ' +
      'd."verificationToken", d.status, d."tlsStatus", ' +
      '(d."verifiedAt" AT TIME ZONE \'UTC\') AS "verifiedAt", ' +
      '(d."lastCheckedAt" AT TIME ZONE \'UTC\') AS "lastCheckedAt", ' +
      '(d."createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
      '(d."updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt", ' +
      't.id AS "tenant_id", t.name AS "tenant_name", t.slug AS "tenant_slug" ' +
      'FROM "TenantDomain" d JOIN "Tenant" t ON t.id = d."tenantId" ' +
      `${where}ORDER BY d.status ASC, d."createdAt" DESC, d.id DESC ` +
      `LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
    pageParams,
  );
  const data = rows.map((row) => ({
    ...mapTokenRow(row),
    tenant: {
      id: String(row.tenant_id),
      name: String(row.tenant_name),
      slug: String(row.tenant_slug),
    },
  }));
  const tenantIds = Array.from(new Set(data.map((row) => row.tenantId)));
  const primaries = await primaryHostsForTenants(tx, tenantIds);
  return { data, total: Number(totalRows[0]?.count ?? 0), primaries };
}

/** verify / setMain / setRedirect guard row incl. token. */
export async function domainTokenGuardRow(
  tx: PlatformTx,
  tenantId: string,
  domainId: string,
): Promise<DomainTokenRow | null> {
  const rows = await tx.query(
    `SELECT ${TOKEN_COLUMNS} FROM "TenantDomain" ` +
      'WHERE id = $1 AND "tenantId" = $2 LIMIT 1',
    [domainId, tenantId],
  );
  return rows.length ? mapTokenRow(rows[0]) : null;
}

/**
 * addDomain create: fresh token write bind, RETURNING incl.
 * token (wire-shape parity), redirect main-host resolved in
 * the same tx (Prisma enrichOne ran after). 23505 -> P2002
 * shape (service maps to the same 409).
 */
export async function insertDomainRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    host: string;
    type: string;
    verificationToken: string | null;
    role: string;
    isApex: boolean;
    makePrimaryOnVerify: boolean;
    now: Date;
  },
): Promise<DomainTokenRow & { redirectToHost: string | null }> {
  let rows: Array<Record<string, unknown>>;
  try {
    rows = await tx.query(
      'INSERT INTO "TenantDomain" (id, "tenantId", host, type, ' +
        '"baseDomain", "isPrimary", role, "isApex", "makePrimaryOnVerify", ' +
        '"verificationToken", status, "tlsStatus", "verifiedAt", ' +
        '"lastCheckedAt", "createdAt", "updatedAt") VALUES ' +
        '($1,$2,$3,$4::"TenantDomainType",NULL,false,$5::"TenantDomainRole",' +
        '$6,$7,$8,\'PENDING\'::"TenantDomainStatus",NULL,NULL,NULL,$9,$9) ' +
        `RETURNING ${TOKEN_COLUMNS}`,
      [
        randomUUID(),
        input.tenantId,
        input.host,
        input.type,
        input.role,
        input.isApex,
        input.makePrimaryOnVerify,
        input.verificationToken,
        wallTime(input.now),
      ],
    );
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    const causeCode = (err as { cause?: { code?: unknown } })?.cause?.code;
    if (code === '23505' || causeCode === '23505') {
      throw Object.assign(
        new Error('Unique constraint failed on the fields: (`host`)'),
        { code: 'P2002' },
      );
    }
    throw err;
  }
  const domain = mapTokenRow(rows[0]);
  const main =
    domain.role === 'REDIRECT'
      ? await mainHostForTenant(tx, input.tenantId)
      : null;
  return { ...domain, redirectToHost: main?.host ?? null };
}

// Re-exported for callers that need the non-secret column list
// beside the token shape (keeps one column census).
export { DOMAIN_RETURNING };
