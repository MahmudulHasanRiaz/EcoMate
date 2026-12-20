import type { PlatformTx } from '../database';

/**
 * Drizzle/SQL-first read path for platform leads (leads.reads pilot,
 * PLATFORM-INFRA-DESIGN.md §9 step 2). Pure functions on a PlatformTx
 * the caller minted via withPlatform — this file opens no pool, holds
 * no flag logic, and never falls back to Prisma on error (flag-off is
 * the rollback; coordinator wires the dual-path selection in
 * LeadsService). Parameterized pure SQL only ($1 placeholders,
 * Rust/SQLx-shareable); no raw-SQL escape hatch, no bare pool.
 *
 * Shape contract: exact Prisma shape of the reads it replaces —
 * LeadsService.list (findMany + count, LEAD_DETAIL_INCLUDE),
 * detail (findUnique + LEAD_DETAIL_INCLUDE), assignees (select
 * id/name/email/role), exportRows (findMany, NO include, cap+1
 * truncated probe). All Lead scalar columns, camelCase quoted (the
 * platform schema has no @map/@@map, so table/column/enum names are
 * the Prisma names verbatim: "Lead", "PlatformUser", "Tenant",
 * "LeadStatus", "PlatformUserRole"). convertedTenant {id,name,slug}
 * and assignedTo {id,name,email} via LEFT JOIN + row mapping, null
 * when absent. Packet39-F: claim scalars (claimedById/claimedAt/
 * claimExpiresAt, D5) + claimedBy {id,name} ONLY (no email — the
 * LEAD_DETAIL_INCLUDE shape) via a second PlatformUser LEFT JOIN;
 * without them a leads.reads flip would silently drop the live
 * holder and break presentLead expired-claim masking. Export rows
 * carry the claim scalars too (Prisma exportRows has no include,
 * so scalars only, no claimedBy). PlatformUser secret columns
 * (password hash, MFA
 * secrets/recovery codes) are never selected.
 *
 * Dates: Lead DateTime columns are timestamp(3) without time zone,
 * wall time = UTC (Prisma's reading). `(col AT TIME ZONE 'UTC')`
 * reproduces that instant as timestamptz on any host/session TZ
 * (backend departments/checkout-leads convention); the mapper
 * normalises to Date objects even if a driver/fake returns UTC text.
 * The overdue cutoff is bound as ISO text with the Z stripped, so
 * `"followUpAt" < $n` compares wall-time to wall-time regardless of
 * session TimeZone (binding a Date would send timestamptz and let
 * the session TZ shift the comparison).
 *
 * Filter semantics replicate LeadsService.buildWhere exactly:
 * status outside the allowlist is IGNORED (not an error); search is
 * trimmed, empty = absent, case-insensitive contains over
 * name/contact/message with LIKE wildcards (% _ \) escaped and
 * ESCAPE '\' so a term can never widen the match; overdue means
 * followUpAt < now AND status NOT IN (WON, CLOSED, LOST), except an
 * explicit VALID status takes precedence over the terminal
 * exclusion (status=WON + overdue returns WON leads past follow-up).
 * The allowlists below duplicate the service constants deliberately:
 * importing leads.service.ts here would be circular once the service
 * imports this file. Keep them in sync (spec pins the values).
 *
 * Deliberate divergences from the Prisma path (ordering only where
 * Prisma left it unspecified): list/export order by
 * "createdAt" DESC, id DESC (Prisma: createdAt desc alone, tie order
 * unspecified — pagination/export need the unique tiebreaker);
 * assignees order by name ASC, id ASC (Prisma: name asc alone).
 *
 * listLeads runs data + count on the SAME tx handle (one read-only
 * tx, consistent snapshot — mirrors the Prisma $transaction array
 * form); the caller owns tx minting/commit. Export audit
 * (fail-closed, §4) is the caller's job, before streaming rows.
 */

const LEAD_STATUSES = [
  'NEW',
  'CONTACTED',
  'QUALIFIED',
  'DEMO_SCHEDULED',
  'WON',
  'LOST',
  'CLOSED',
] as const;

const LEAD_TERMINAL_STATUSES = ['WON', 'CLOSED', 'LOST'] as const;

const LEAD_ASSIGNABLE_ROLES = ['SUPERADMIN', 'BILLING', 'SUPPORT'] as const;

export type LeadStatus = (typeof LEAD_STATUSES)[number];

/** Exact Prisma Lead scalar shape, keys in Prisma model order. */
export interface LeadRow {
  id: string;
  name: string;
  contact: string;
  contactType: string;
  message: string | null;
  monthlyOrders: string | null;
  source: string;
  status: LeadStatus;
  consentGiven: boolean;
  consentText: string | null;
  utmSource: string | null;
  utmCampaign: string | null;
  assignedToId: string | null;
  claimedById: string | null;
  claimedAt: Date | null;
  claimExpiresAt: Date | null;
  followUpAt: Date | null;
  internalNotes: string | null;
  convertedTenantId: string | null;
  ip: string | null;
  userAgent: string | null;
  fbp: string | null;
  fbc: string | null;
  eventId: string | null;
  ttclid: string | null;
  tiktokEventId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** LeadRow + LEAD_DETAIL_INCLUDE relations (list/detail shape). */
export interface LeadDetailRow extends LeadRow {
  convertedTenant: { id: string; name: string; slug: string } | null;
  assignedTo: { id: string; name: string; email: string } | null;
  claimedBy: { id: string; name: string } | null;
}

export interface LeadAssigneeRow {
  id: string;
  name: string;
  email: string;
  role: string;
}

export interface LeadReadFilters {
  status?: string;
  search?: string;
  /** buildWhere parity: only `true` / `'true'` enables the filter. */
  overdue?: boolean | string;
  /** Overdue cutoff; defaults to the call time (buildWhere's new Date()). */
  now?: Date;
}

/**
 * Lead scalar columns in Prisma model order, aliased to Prisma field
 * names. `prefix` is the table alias ('l.' when joined, '' for the
 * join-free export query).
 */
function leadColumns(prefix: string): string {
  const c = (name: string) => `${prefix}"${name}"`;
  const d = (name: string) =>
    `(${prefix}"${name}" AT TIME ZONE 'UTC') AS "${name}"`;
  return [
    c('id'),
    c('name'),
    c('contact'),
    c('contactType'),
    c('message'),
    c('monthlyOrders'),
    c('source'),
    c('status'),
    c('consentGiven'),
    c('consentText'),
    c('utmSource'),
    c('utmCampaign'),
    c('assignedToId'),
    c('claimedById'),
    d('claimedAt'),
    d('claimExpiresAt'),
    d('followUpAt'),
    c('internalNotes'),
    c('convertedTenantId'),
    c('ip'),
    c('userAgent'),
    c('fbp'),
    c('fbc'),
    c('eventId'),
    c('ttclid'),
    c('tiktokEventId'),
    d('createdAt'),
    d('updatedAt'),
  ].join(', ');
}

const LEAD_DETAIL_COLUMNS =
  `${leadColumns('l.')}, ` +
  't.id AS "convertedTenant_id", t.name AS "convertedTenant_name", ' +
  't.slug AS "convertedTenant_slug", ' +
  'u.id AS "assignedTo_id", u.name AS "assignedTo_name", ' +
  'u.email AS "assignedTo_email", ' +
  'cb.id AS "claimedBy_id", cb.name AS "claimedBy_name"';

const LEAD_DETAIL_JOINS =
  'LEFT JOIN "Tenant" t ON t.id = l."convertedTenantId" ' +
  'LEFT JOIN "PlatformUser" u ON u.id = l."assignedToId" ' +
  'LEFT JOIN "PlatformUser" cb ON cb.id = l."claimedById"';

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  // Naive UTC text (no offset) must be read as UTC, not host-local;
  // offset-bearing timestamptz text parses correctly as-is.
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function mapLeadRow(row: Record<string, unknown>): LeadRow {
  return {
    id: row.id as string,
    name: row.name as string,
    contact: row.contact as string,
    contactType: row.contactType as string,
    message: row.message as string | null,
    monthlyOrders: row.monthlyOrders as string | null,
    source: row.source as string,
    status: row.status as LeadStatus,
    consentGiven: row.consentGiven as boolean,
    consentText: row.consentText as string | null,
    utmSource: row.utmSource as string | null,
    utmCampaign: row.utmCampaign as string | null,
    assignedToId: row.assignedToId as string | null,
    claimedById: row.claimedById as string | null,
    claimedAt: toDateOrNull(row.claimedAt),
    claimExpiresAt: toDateOrNull(row.claimExpiresAt),
    followUpAt: toDateOrNull(row.followUpAt),
    internalNotes: row.internalNotes as string | null,
    convertedTenantId: row.convertedTenantId as string | null,
    ip: row.ip as string | null,
    userAgent: row.userAgent as string | null,
    fbp: row.fbp as string | null,
    fbc: row.fbc as string | null,
    eventId: row.eventId as string | null,
    ttclid: row.ttclid as string | null,
    tiktokEventId: row.tiktokEventId as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

function mapLeadDetailRow(row: Record<string, unknown>): LeadDetailRow {
  return {
    ...mapLeadRow(row),
    convertedTenant:
      row.convertedTenant_id === null || row.convertedTenant_id === undefined
        ? null
        : {
            id: row.convertedTenant_id as string,
            name: row.convertedTenant_name as string,
            slug: row.convertedTenant_slug as string,
          },
    assignedTo:
      row.assignedTo_id === null || row.assignedTo_id === undefined
        ? null
        : {
            id: row.assignedTo_id as string,
            name: row.assignedTo_name as string,
            email: row.assignedTo_email as string,
          },
    claimedBy:
      row.claimedBy_id === null || row.claimedBy_id === undefined
        ? null
        : {
            id: row.claimedBy_id as string,
            name: row.claimedBy_name as string,
          },
  };
}

/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

/**
 * buildWhere parity (see header). Returns '' or 'WHERE ...' plus the
 * bound params; predicates reference alias `l`, so the same fragment
 * serves the joined list query, the join-free count, and (with the
 * alias present) export.
 */
function buildLeadWhere(filters: LeadReadFilters): {
  sql: string;
  params: unknown[];
} {
  const params: unknown[] = [];
  const where: string[] = [];
  const bind = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  const validStatus =
    filters.status &&
    (LEAD_STATUSES as readonly string[]).includes(filters.status)
      ? filters.status
      : undefined;
  if (validStatus) {
    where.push(`l.status = ${bind(validStatus)}::"LeadStatus"`);
  }

  const search = filters.search?.trim();
  if (search) {
    const pattern = bind(likePattern(search));
    where.push(
      `(l.name ILIKE ${pattern} ESCAPE '\\' OR ` +
        `l.contact ILIKE ${pattern} ESCAPE '\\' OR ` +
        `l.message ILIKE ${pattern} ESCAPE '\\')`,
    );
  }

  if (filters.overdue === true || filters.overdue === 'true') {
    const now = filters.now ?? new Date();
    // Wall-time text (Z stripped) vs timestamp(3) column — see header.
    where.push(`l."followUpAt" < ${bind(now.toISOString().replace('Z', ''))}`);
    if (!validStatus) {
      const terminal = LEAD_TERMINAL_STATUSES.map(
        (status) => `${bind(status)}::"LeadStatus"`,
      ).join(', ');
      where.push(`l.status NOT IN (${terminal})`);
    }
  }

  return {
    sql: where.length > 0 ? `WHERE ${where.join(' AND ')} ` : '',
    params,
  };
}

/**
 * List page + total, both queries on the caller's one tx (consistent
 * snapshot). page/limit are clamped exactly as LeadsService.list
 * clamps them (page >= 1, limit 1..100, defaults 1/20), so the
 * coordinator may pass either raw or pre-clamped values.
 */
export async function listLeads(
  tx: PlatformTx,
  query: LeadReadFilters & { page?: number; limit?: number },
): Promise<{ data: LeadDetailRow[]; total: number }> {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const { sql: whereSql, params } = buildLeadWhere(query);

  const rows = await tx.query(
    `SELECT ${LEAD_DETAIL_COLUMNS} FROM "Lead" l ${LEAD_DETAIL_JOINS} ` +
      `${whereSql}ORDER BY l."createdAt" DESC, l.id DESC ` +
      `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, (page - 1) * limit],
  );
  // count(*) is bigint; ::text pins the wire type, Number() restores
  // the JS number Prisma's count returns.
  const countRows = await tx.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM "Lead" l ${whereSql}`.trimEnd(),
    params,
  );

  return {
    data: rows.map(mapLeadDetailRow),
    total: Number(countRows[0]?.total ?? 0),
  };
}

/** Single lead with detail relations, or null (caller throws 404). */
export async function detailLead(
  tx: PlatformTx,
  id: string,
): Promise<LeadDetailRow | null> {
  const rows = await tx.query(
    `SELECT ${LEAD_DETAIL_COLUMNS} FROM "Lead" l ${LEAD_DETAIL_JOINS} ` +
      `WHERE l.id = $1 LIMIT 1`,
    [id],
  );
  return rows.length > 0 ? mapLeadDetailRow(rows[0]) : null;
}

/**
 * Assignee roster: ACTIVE operators in a triage role, id/name/email/
 * role only — never secret columns or any other column.
 */
export async function listAssignees(
  tx: PlatformTx,
): Promise<LeadAssigneeRow[]> {
  const params: unknown[] = [];
  const roles = LEAD_ASSIGNABLE_ROLES.map((role) => {
    params.push(role);
    return `$${params.length}::"PlatformUserRole"`;
  }).join(', ');
  const rows = await tx.query(
    `SELECT id, name, email, role FROM "PlatformUser" ` +
      `WHERE status = 'ACTIVE' AND role IN (${roles}) ` +
      `ORDER BY name ASC, id ASC`,
    params,
  );
  return rows.map((row) => ({
    id: row.id as string,
    name: row.name as string,
    email: row.email as string,
    role: row.role as string,
  }));
}

/**
 * CSV export rows: same filters/order as list, NO joins (Prisma
 * exportRows has no include), cap+1 probe so `truncated` tells the
 * caller the cap bit. Caller owns the fail-closed export audit.
 */
export async function exportLeadRows(
  tx: PlatformTx,
  query: LeadReadFilters & { cap: number },
): Promise<{ rows: LeadRow[]; truncated: boolean }> {
  const cap = Math.max(0, Math.floor(Number(query.cap) || 0));
  const { sql: whereSql, params } = buildLeadWhere(query);
  const rows = await tx.query(
    `SELECT ${leadColumns('l.')} FROM "Lead" l ` +
      `${whereSql}ORDER BY l."createdAt" DESC, l.id DESC ` +
      `LIMIT $${params.length + 1}`,
    [...params, cap + 1],
  );
  const truncated = rows.length > cap;
  return { rows: rows.slice(0, cap).map(mapLeadRow), truncated };
}

/**
 * Packet40-E: claimStatus read leg (leads.reads) — the one claim
 * surface read not covered by list/detail. liveClaim + holder-only
 * pending Notify requests, exact LeadsService.claimStatus shape;
 * null = lead missing (caller 404s). Holder name only, no email.
 */
export interface LeadClaimStatusRow {
  claimedById: string | null;
  holderName: string | null;
  claimedAt: Date | null;
  claimExpiresAt: Date | null;
  isHolder: boolean;
  pendingRequests: Array<{
    id: string;
    requestedById: string;
    requestedByName: string;
    createdAt: Date;
  }>;
}

export async function claimStatusLead(
  tx: PlatformTx,
  id: string,
  actorId?: string,
): Promise<LeadClaimStatusRow | null> {
  const rows = await tx.query(
    `SELECT l."claimedById", (l."claimedAt" AT TIME ZONE 'UTC') AS "claimedAt", ` +
      `(l."claimExpiresAt" AT TIME ZONE 'UTC') AS "claimExpiresAt", ` +
      `cb.name AS "holderName" FROM "Lead" l ` +
      `LEFT JOIN "PlatformUser" cb ON cb.id = l."claimedById" ` +
      `WHERE l.id = $1 LIMIT 1`,
    [id],
  );
  if (rows.length === 0) return null;
  const row = rows[0] as Record<string, unknown>;
  const claimedById = row.claimedById as string | null;
  const claimExpiresAt = toDateOrNull(row.claimExpiresAt);
  const active =
    !!claimedById &&
    !!claimExpiresAt &&
    claimExpiresAt.getTime() > Date.now();
  const claim = active
    ? {
        claimedById,
        holderName: (row.holderName as string | null) ?? null,
        claimedAt: toDateOrNull(row.claimedAt),
        claimExpiresAt,
      }
    : null;
  const isHolder = !!claim && !!actorId && claim.claimedById === actorId;
  let pendingRequests: LeadClaimStatusRow['pendingRequests'] = [];
  if (isHolder && actorId) {
    const reqs = await tx.query(
      `SELECT r.id, r."requestedById", u.name AS "requestedByName", ` +
        `(r."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
        `FROM "LeadClaimRequest" r ` +
        `LEFT JOIN "PlatformUser" u ON u.id = r."requestedById" ` +
        `WHERE r."leadId" = $1 AND r."holderId" = $2 ` +
        `AND r."acknowledgedAt" IS NULL ` +
        `ORDER BY r."createdAt" ASC, r.id ASC`,
      [id, actorId],
    );
    pendingRequests = reqs.map((r) => {
      const req = r as Record<string, unknown>;
      return {
        id: req.id as string,
        requestedById: req.requestedById as string,
        requestedByName:
          (req.requestedByName as string | null) ?? 'Another operator',
        createdAt: toDate(req.createdAt),
      };
    });
  }
  return {
    claimedById: claim?.claimedById ?? null,
    holderName: claim?.holderName ?? null,
    claimedAt: claim?.claimedAt ?? null,
    claimExpiresAt: claim?.claimExpiresAt ?? null,
    isHolder,
    pendingRequests,
  };
}
