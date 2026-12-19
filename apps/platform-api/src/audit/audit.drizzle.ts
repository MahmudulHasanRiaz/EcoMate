import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for the audit query surface
 * (audit.reads closure, P3-A; follows the blog.reads / leads.reads
 * pattern). Pure functions on a PlatformTx the caller minted via
 * withPlatform — this file opens no pool, holds no flag logic, and
 * never falls back to Prisma on error (flag-off is the rollback;
 * AuditQueryService wires the dual-path selection). Parameterized
 * pure SQL only ($1 placeholders, Rust/SQLx-shareable); no raw-SQL
 * escape hatch, no bare pool.
 *
 * Scope: list + detail (audit.reads) + exportRows converted
 * P10-D under its own closure/purpose `audit.export`
 * (SUPERADMIN/BILLING, audited fail-closed read, design §4) —
 * see exportAuditRows at the bottom. Coordinator registration
 * pending; guarded fail-to-Prisma in AuditQueryService.
 *
 * Shape contract: exact Prisma shape of the reads replaced — all
 * AuditLog scalars (schema order) plus actor {id,email,name} /
 * tenant {id,slug,name} selects, null when the FK is null (LEFT
 * JOIN; actor/tenant rows are SetNull on delete, so a non-null FK
 * always resolves). before/after are Json: pg returns them parsed,
 * the mapper also accepts JSON text; DB NULL and JSON null both
 * surface as null, matching Prisma's read of a Json? field.
 * createdAt is timestamp(3) wall-time = UTC: `(col AT TIME ZONE
 * 'UTC')` reproduces that instant on any session TZ. from/to
 * cutoffs bind as ISO text with the Z stripped (wall-time to
 * wall-time, blog/leads convention); invalid dates are ignored,
 * exactly as AuditQueryService.buildWhere ignores them.
 *
 * Filter semantics replicate buildWhere exactly: actorId/tenantId/
 * entity/entityId equality, action case-insensitive contains,
 * createdAt gte/lte, search trimmed OR-contains on action/entity.
 * LIKE wildcards (% _ \) escaped with ESCAPE '\'.
 *
 * Deliberate divergence (ordering only where Prisma left it
 * unspecified): id tiebreaker appended (createdAt DESC, id DESC).
 * List data + count run on the SAME tx handle (one read-only
 * snapshot — mirrors the Prisma $transaction array form); the
 * caller owns tx minting/commit.
 */

export interface AuditLogRow {
  id: string;
  actorType: string;
  actorId: string | null;
  tenantId: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  // Present on detail/export rows; omitted from list rows.
  before?: unknown;
  after?: unknown;
  ip: string | null;
  userAgent: string | null;
  createdAt: Date;
  actor: { id: string; email: string; name: string } | null;
  tenant: { id: string; slug: string; name: string } | null;
}

export interface AuditListFilters {
  actorId?: string;
  tenantId?: string;
  action?: string;
  entity?: string;
  entityId?: string;
  from?: string;
  to?: string;
  search?: string;
}

const AUDIT_LIST_COLUMNS =
  'a.id, a."actorType"::text AS "actorType", a."actorId", a."tenantId", ' +
  'a.action, a.entity, a."entityId", a.ip, ' +
  'a."userAgent", (a."createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  'u.id AS "actor_id", u.email AS "actor_email", u.name AS "actor_name", ' +
  't.id AS "tenant_id", t.slug AS "tenant_slug", t.name AS "tenant_name"';

const AUDIT_COLUMNS =
  'a.id, a."actorType"::text AS "actorType", a."actorId", a."tenantId", ' +
  'a.action, a.entity, a."entityId", a.before, a.after, a.ip, ' +
  'a."userAgent", (a."createdAt" AT TIME ZONE \'UTC\') AS "createdAt", ' +
  'u.id AS "actor_id", u.email AS "actor_email", u.name AS "actor_name", ' +
  't.id AS "tenant_id", t.slug AS "tenant_slug", t.name AS "tenant_name"';

const AUDIT_FROM =
  'FROM "AuditLog" a ' +
  'LEFT JOIN "PlatformUser" u ON u.id = a."actorId" ' +
  'LEFT JOIN "Tenant" t ON t.id = a."tenantId"';

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function toJson(value: unknown): unknown {
  // pg returns Json parsed; a JSON string scalar arrives as a JS
  // string and must stay one ('123' must not become 123). Only
  // object/array text (fake-driver shape) is parsed.
  if (typeof value !== 'string') return value;
  const trimmed = value.trimStart();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

/** Wall-time bind for timestamp(3) comparisons (Z stripped). */
function wallTime(date: Date): string {
  return date.toISOString().replace(/Z$/, '');
}

function mapAuditRow(
  row: Record<string, unknown>,
  includePayload = true,
): AuditLogRow {
  return {
    id: row.id as string,
    actorType: row.actorType as string,
    actorId: row.actorId as string | null,
    tenantId: row.tenantId as string | null,
    action: row.action as string,
    entity: row.entity as string,
    entityId: row.entityId as string | null,
    ...(includePayload
      ? { before: toJson(row.before), after: toJson(row.after) }
      : {}),
    ip: row.ip as string | null,
    userAgent: row.userAgent as string | null,
    createdAt: toDate(row.createdAt),
    actor:
      row.actor_id === null || row.actor_id === undefined
        ? null
        : {
            id: row.actor_id as string,
            email: row.actor_email as string,
            name: row.actor_name as string,
          },
    tenant:
      row.tenant_id === null || row.tenant_id === undefined
        ? null
        : {
            id: row.tenant_id as string,
            slug: row.tenant_slug as string,
            name: row.tenant_name as string,
          },
  };
}

export async function listAuditLogs(
  tx: PlatformTx,
  filters: AuditListFilters,
  page: number,
  limit: number,
  // List payloads omit before/after; export opts back in.
  includePayload = false,
): Promise<{ data: AuditLogRow[]; total: number }> {
  const params: unknown[] = [];
  const conditions: string[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  if (filters.actorId) conditions.push(`a."actorId" = ${bind(filters.actorId)}`);
  if (filters.tenantId) {
    conditions.push(`a."tenantId" = ${bind(filters.tenantId)}`);
  }
  if (filters.entity) conditions.push(`a.entity = ${bind(filters.entity)}`);
  if (filters.entityId) {
    conditions.push(`a."entityId" = ${bind(filters.entityId)}`);
  }
  if (filters.action) {
    conditions.push(
      `a.action ILIKE ${bind(likePattern(filters.action))} ESCAPE '\\'`,
    );
  }
  if (filters.from) {
    const from = new Date(filters.from);
    if (!Number.isNaN(from.getTime())) {
      conditions.push(`a."createdAt" >= ${bind(wallTime(from))}`);
    }
  }
  if (filters.to) {
    const to = new Date(filters.to);
    if (!Number.isNaN(to.getTime())) {
      conditions.push(`a."createdAt" <= ${bind(wallTime(to))}`);
    }
  }
  const search = filters.search?.trim();
  if (search) {
    const pattern = bind(likePattern(search));
    conditions.push(
      `(a.action ILIKE ${pattern} ESCAPE '\\' OR a.entity ILIKE ${pattern} ESCAPE '\\')`,
    );
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = await tx.query(
    `SELECT ${includePayload ? AUDIT_COLUMNS : AUDIT_LIST_COLUMNS} ${AUDIT_FROM} ${where} ` +
      `ORDER BY a."createdAt" DESC, a.id DESC ` +
      `LIMIT ${bind(limit)} OFFSET ${bind((page - 1) * limit)}`,
    params,
  );
  const countParams = params.slice(0, params.length - 2);
  const countRows = await tx.query(
    `SELECT count(*)::text AS total FROM "AuditLog" a ${where}`,
    countParams,
  );
  return {
    data: rows.map((row) => mapAuditRow(row, includePayload)),
    total: Number(countRows[0]?.total ?? 0),
  };
}

export async function auditLogById(
  tx: PlatformTx,
  id: string,
): Promise<AuditLogRow | null> {
  const rows = await tx.query(
    `SELECT ${AUDIT_COLUMNS} ${AUDIT_FROM} WHERE a.id = $1`,
    [id],
  );
  return rows.length ? mapAuditRow(rows[0]) : null;
}

/**
 * Bulk export rows (platform P10-D, closure `audit.export`,
 * purpose `audit.export` — SUPERADMIN/BILLING, audited
 * fail-closed read in a write tx, design §4; leads.export
 * precedent). Same filters/order/shape as listAuditLogs,
 * capped at cap+1 so the caller can flag truncation exactly
 * as the Prisma path did. The D1 audit descriptor is the
 * caller's (AuditQueryService.exportRows); Prisma exported
 * unaudited, so the SQL path gains one audit.export row —
 * Boss call at flip.
 */
export async function exportAuditRows(
  tx: PlatformTx,
  filters: AuditListFilters,
  cap: number,
): Promise<{ rows: AuditLogRow[]; truncated: boolean }> {
  const { data } = await listAuditLogs(tx, filters, 1, cap + 1, true);
  const truncated = data.length > cap;
  return { rows: truncated ? data.slice(0, cap) : data, truncated };
}
