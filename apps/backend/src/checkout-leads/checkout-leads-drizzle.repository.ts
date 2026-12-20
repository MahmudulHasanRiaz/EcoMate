import { randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { DatabaseService } from '../database/database.service';
import { LEAD_STATUS } from './checkout-lead.constants';

/**
 * Drizzle read path for checkout leads (packet8 batch D, dual-path
 * flag-off, hr-leave pattern). Covers ONLY the pure reads:
 * findAll (list + count + convertedOrder lookup), findOne (detail
 * + convertedOrder lookup; the service keeps the 404) and
 * getSummary (per-status counts).
 *
 * Suitability vs the combos fallback: CheckoutLead.status is plain
 * TEXT (no enum cast trap), there is no Decimal/money column, and
 * the only joins are three UserProfile name selects plus an Order
 * id/displayId lookup. Combos reads carry cursor pagination and
 * nested combo-item/product joins, so checkout-leads is the
 * lower-risk closure; combos stays for its own batch.
 *
 * Writes (packet18c, 'checkout-leads.writes'): fingerprint
 * dedup update, updateStatus, assign, bulkAssign, bulkStatus —
 * each one read-write withTenant tx folding its 404/guard legs.
 * Packet30-E ('checkout-leads.lead-create' PROPOSED, flag OFF):
 * lead create whole tx — advisory-locked fingerprint dedup
 * (select FOR UPDATE + update) OR displayId counter upsert +
 * insert, ONE tx (Prisma minted the counter in its own tx then
 * created; parallel same-fingerprint creates could duplicate).
 * fireLeadEvent cooldown + SKU reads join as one read tx;
 * tracking capture itself stays its own closure (async,
 * post-create, both paths). convertToOrder pre/post legs join
 * the existing 'checkout-leads.convert' closure (packet30-E,
 * convert repository).
 *
 * PII pinning: name/phone/email/address/items/payload are returned
 * byte-for-byte as the Prisma path returns them — no masking, no
 * widening, no extra column. Search terms (which are themselves
 * PII: name/phone/email fragments) travel only as bound
 * parameters, never interpolated into SQL text and never logged.
 * The tenant predicate + RLS bound every row; the role-gated
 * controller surface is unchanged.
 *
 * Why parameterized pure SQL on tx.query instead of the Drizzle
 * query builder: Boss's SQL-first principle (DECISIONS.md,
 * PLAN-v3 §1.5) — $1-placeholder SQL is the shared truth a future
 * Rust/SQLx service reuses verbatim, and it gives exact control
 * over the shape traps here: the tenant_id -> tenantId alias,
 * TIMESTAMP(3) without time zone (pg would otherwise parse in the
 * process time zone; `AT TIME ZONE 'UTC'` reproduces Prisma's
 * wall-time-as-UTC reading on any host TZ), JSONB passthrough
 * (pg parses to the same JS values Prisma returns; a SQL NULL and
 * a JSON 'null' both read back as JS null, as on the Prisma
 * path), and the prefixed UserProfile include joins. There is no
 * database/schema/checkout-leads*.ts yet, so the row types below
 * are declared here in Prisma model order; they must be checked
 * against that schema file when the integration packet adds it
 * (golden proof, DEC-22).
 *
 * Sort safety: the Prisma path passes query.sort straight into
 * orderBy, so any CheckoutLead scalar is sortable and anything
 * else is a Prisma validation error. SQL identifiers cannot be
 * bound, so sort resolves through the fixed SORT_COLUMNS
 * whitelist (every scalar, fixed identifier) and direction
 * through asc/desc only; an unknown sort/direction throws here
 * where Prisma throws its validation error — the error shape
 * differs on that invalid-input corner, pinned for the golden
 * corpus. NULL ordering is explicit and matches the Postgres
 * default Prisma inherits: ASC NULLS LAST, DESC NULLS FIRST.
 * One deliberate deviation: `id` tiebreaker (same direction)
 * inside previously-unspecified sort-tie order, keeping
 * pagination stable across pages.
 *
 * Search semantics mirror Prisma exactly: name/email
 * case-insensitive contains (ILIKE), phone plain contains
 * (LIKE) on the service-normalised number, OR-combined; LIKE
 * wildcards in the term are escaped (% _ \) with ESCAPE '\' so a
 * term can never widen the match. status equality is plain text
 * (no cast); assignedToId 'unassigned' is IS NULL (service
 * translates), any other value equality.
 *
 * Tenant isolation is defence-in-depth: withTenant sets the
 * tx-local app.tenant_id GUC (RLS FORCE + tenant_isolation policy
 * on "CheckoutLead", migration 0002) AND every query — main,
 * joins, count, summary, convertedOrder lookup — carries an
 * explicit tenant_id = $1 predicate, so a cross-tenant FK target
 * can never surface through an include. The tenantId argument
 * must come from requireTenantId() (validated request context),
 * never from request input. Note the Prisma path has no tenant
 * filter in the query itself — it relies on RLS alone; the
 * explicit predicate here only narrows to the same rows.
 *
 * Failure contract: errors surface to the caller. There is no
 * silent fallback to Prisma on a Drizzle error — flipping the
 * 'checkout-leads.reads' closure flag off is the rollback.
 * Selection lives in CheckoutLeadsService via ClosureFlagsService;
 * this repository is flag-agnostic.
 */

/** UserProfile select of the include joins, in select order. */
export interface LeadUserRow {
  id: string;
  firstName: string;
  lastName: string;
}

/** CheckoutLead scalars in Prisma model order. */
export interface CheckoutLeadRow {
  tenantId: string;
  id: string;
  displayId: string | null;
  phone: string | null;
  name: string | null;
  email: string | null;
  address: unknown;
  items: unknown;
  payload: unknown;
  paymentMethod: string | null;
  status: string;
  fingerprint: string | null;
  ctxId: string | null;
  occurrences: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  assignedToId: string | null;
  assignedById: string | null;
  assignedAt: Date | null;
  convertedAt: Date | null;
  convertedById: string | null;
  convertedOrderId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** findAll row: scalars, then includes in declaration order. */
export interface CheckoutLeadListRow extends CheckoutLeadRow {
  assignedTo: LeadUserRow | null;
  convertedBy: LeadUserRow | null;
  convertedOrder: { id: string; displayId: string } | null;
}

/** findOne row: scalars, then includes in declaration order. */
export interface CheckoutLeadDetailRow extends CheckoutLeadRow {
  assignedTo: LeadUserRow | null;
  assignedBy: LeadUserRow | null;
  convertedBy: LeadUserRow | null;
  convertedOrder: { id: string; displayId: string } | null;
}

export interface CheckoutLeadSummary {
  pending: number;
  converted: number;
  superseded: number;
  dismissed: number;
  notConverted: number;
  deleted: number;
  total: number;
}

/**
 * Sort whitelist: every CheckoutLead scalar -> fixed SQL
 * identifier for alias `l`. Anything outside this map throws
 * (Prisma validation-error corner, see header).
 */
const SORT_COLUMNS: Record<string, string> = {
  tenantId: 'l.tenant_id',
  id: 'l.id',
  displayId: 'l."displayId"',
  phone: 'l.phone',
  name: 'l.name',
  email: 'l.email',
  address: 'l.address',
  items: 'l.items',
  payload: 'l.payload',
  paymentMethod: 'l."paymentMethod"',
  status: 'l.status',
  fingerprint: 'l.fingerprint',
  ctxId: 'l."ctxId"',
  occurrences: 'l.occurrences',
  firstSeenAt: 'l."firstSeenAt"',
  lastSeenAt: 'l."lastSeenAt"',
  assignedToId: 'l."assignedToId"',
  assignedById: 'l."assignedById"',
  assignedAt: 'l."assignedAt"',
  convertedAt: 'l."convertedAt"',
  convertedById: 'l."convertedById"',
  convertedOrderId: 'l."convertedOrderId"',
  createdAt: 'l."createdAt"',
  updatedAt: 'l."updatedAt"',
};

const LEAD_COLUMNS = [
  'l.tenant_id AS "tenantId"',
  'l.id',
  'l."displayId"',
  'l.phone',
  'l.name',
  'l.email',
  'l.address',
  'l.items',
  'l.payload',
  'l."paymentMethod"',
  'l.status',
  'l.fingerprint',
  'l."ctxId"',
  'l.occurrences',
  `(l."firstSeenAt" AT TIME ZONE 'UTC') AS "firstSeenAt"`,
  `(l."lastSeenAt" AT TIME ZONE 'UTC') AS "lastSeenAt"`,
  'l."assignedToId"',
  'l."assignedById"',
  `(l."assignedAt" AT TIME ZONE 'UTC') AS "assignedAt"`,
  `(l."convertedAt" AT TIME ZONE 'UTC') AS "convertedAt"`,
  'l."convertedById"',
  'l."convertedOrderId"',
  `(l."createdAt" AT TIME ZONE 'UTC') AS "createdAt"`,
  `(l."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt"`,
].join(', ');

function userColumns(alias: string, prefix: string): string {
  return [
    `${alias}.id AS "${prefix}__id"`,
    `${alias}."firstName" AS "${prefix}__firstName"`,
    `${alias}."lastName" AS "${prefix}__lastName"`,
  ].join(', ');
}

function userJoin(alias: string, fk: string): string {
  return (
    `LEFT JOIN "User" ${alias} ` +
    `ON ${alias}.id = l."${fk}" AND ${alias}.tenant_id = $1`
  );
}

function toDate(value: unknown): Date {
  // pg returns a Date for timestamptz; a string can only arrive from a
  // fake or a future driver change — normalise so callers always get
  // the Date objects Prisma returns, never strings.
  return value instanceof Date ? value : new Date(value as string);
}

function toNullableDate(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function mapLead(row: Record<string, unknown>): CheckoutLeadRow {
  return {
    tenantId: row.tenantId as string,
    id: row.id as string,
    displayId: row.displayId as string | null,
    phone: row.phone as string | null,
    name: row.name as string | null,
    email: row.email as string | null,
    address: row.address ?? null,
    items: row.items ?? null,
    payload: row.payload ?? null,
    paymentMethod: row.paymentMethod as string | null,
    status: row.status as string,
    fingerprint: row.fingerprint as string | null,
    ctxId: row.ctxId as string | null,
    occurrences: row.occurrences as number,
    firstSeenAt: toDate(row.firstSeenAt),
    lastSeenAt: toDate(row.lastSeenAt),
    assignedToId: row.assignedToId as string | null,
    assignedById: row.assignedById as string | null,
    assignedAt: toNullableDate(row.assignedAt),
    convertedAt: toNullableDate(row.convertedAt),
    convertedById: row.convertedById as string | null,
    convertedOrderId: row.convertedOrderId as string | null,
    createdAt: toDate(row.createdAt),
    updatedAt: toDate(row.updatedAt),
  };
}

function mapUser(
  row: Record<string, unknown>,
  prefix: string,
): LeadUserRow | null {
  if (row[`${prefix}__id`] === null || row[`${prefix}__id`] === undefined) {
    return null;
  }
  return {
    id: row[`${prefix}__id`] as string,
    firstName: row[`${prefix}__firstName`] as string,
    lastName: row[`${prefix}__lastName`] as string,
  };
}

/** Map one raw findAll row to the exact Prisma + convertedOrder shape. */
export function mapCheckoutLeadListRow(
  row: Record<string, unknown>,
  convertedOrder: { id: string; displayId: string } | null,
): CheckoutLeadListRow {
  return {
    ...mapLead(row),
    assignedTo: mapUser(row, 'assignedTo'),
    convertedBy: mapUser(row, 'convertedBy'),
    convertedOrder,
  };
}

/** Map one raw findOne row to the exact Prisma + convertedOrder shape. */
export function mapCheckoutLeadDetailRow(
  row: Record<string, unknown>,
  convertedOrder: { id: string; displayId: string } | null,
): CheckoutLeadDetailRow {
  return {
    ...mapLead(row),
    assignedTo: mapUser(row, 'assignedTo'),
    assignedBy: mapUser(row, 'assignedBy'),
    convertedBy: mapUser(row, 'convertedBy'),
    convertedOrder,
  };
}

/** Escape LIKE/ILIKE wildcards so a search term matches literally. */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

export interface FindAllParams {
  page: number;
  perPage: number;
  /** Raw search term for name/email; undefined = no search. */
  search?: string;
  /** Service-normalised phone term (normalizePhone(search) || search). */
  phoneSearch?: string;
  status?: string;
  /** undefined = no filter, null = unassigned (IS NULL). */
  assignedToId?: string | null;
  sort: string;
  order: string;
}

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

function codedError(code: string, message: string, cause?: unknown): Error {
  const err = new Error(message) as Error & { code: string; cause?: unknown };
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

/** 23505 -> P2002, 23503 -> P2003 (Prisma shapes); else raw. */
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') {
    throw codedError('P2002', 'Unique constraint failed (CheckoutLead)', err);
  }
  if (code === '23503') {
    throw codedError(
      'P2003',
      'Foreign key constraint failed (CheckoutLead)',
      err,
    );
  }
  throw err;
}

export interface FingerprintUpdateInput {
  name?: string;
  email?: string;
  address?: unknown;
  items?: unknown;
  paymentMethod?: string;
  ctxId?: string;
  mergePayload: (existing: unknown) => unknown;
}

export class CheckoutLeadsDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  /**
   * Paginated leads in one read-only tenant transaction. Mirrors
   * the Prisma findAll exactly: same search/status/assignedTo
   * filters (already normalised by the service, identically on
   * both paths), same include (assignedTo/convertedBy name
   * selects), same convertedOrder attach (Order id/displayId by
   * convertedOrderId, null when absent/unmatched), same
   * { data, meta } shape. Data + count + order lookup run in one
   * transaction (Prisma runs them as separate pooled queries; one
   * snapshot can only be more consistent).
   */
  async findAll(
    tenantId: string,
    query: FindAllParams,
  ): Promise<{
    data: CheckoutLeadListRow[];
    meta: { total: number; page: number; perPage: number; totalPages: number };
  }> {
    const sortColumn = SORT_COLUMNS[query.sort];
    if (!sortColumn) {
      throw new Error(`Unknown checkout-lead sort field: ${query.sort}`);
    }
    if (query.order !== 'asc' && query.order !== 'desc') {
      throw new Error(`Unknown checkout-lead sort order: ${query.order}`);
    }
    const direction = query.order === 'asc' ? 'ASC' : 'DESC';
    const nulls = query.order === 'asc' ? 'NULLS LAST' : 'NULLS FIRST';

    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        const where = ['l.tenant_id = $1'];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        if (query.search) {
          const namePat = bind(likePattern(query.search));
          const phonePat = bind(likePattern(query.phoneSearch ?? query.search));
          const emailPat = bind(likePattern(query.search));
          where.push(
            `(l.name ILIKE ${namePat} ESCAPE '\\' OR ` +
              `l.phone LIKE ${phonePat} ESCAPE '\\' OR ` +
              `l.email ILIKE ${emailPat} ESCAPE '\\')`,
          );
        }
        if (query.status) where.push(`l.status = ${bind(query.status)}`);
        if (query.assignedToId === null) {
          where.push('l."assignedToId" IS NULL');
        } else if (query.assignedToId !== undefined) {
          where.push(`l."assignedToId" = ${bind(query.assignedToId)}`);
        }
        const whereSql = where.join(' AND ');

        const rows = await tx.query(
          `SELECT ${LEAD_COLUMNS}, ` +
            `${userColumns('at', 'assignedTo')}, ` +
            `${userColumns('cb', 'convertedBy')} ` +
            `FROM "CheckoutLead" l ` +
            `${userJoin('at', 'assignedToId')} ` +
            `${userJoin('cb', 'convertedById')} ` +
            `WHERE ${whereSql} ` +
            `ORDER BY ${sortColumn} ${direction} ${nulls}, l.id ${direction} ` +
            `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, query.perPage, (query.page - 1) * query.perPage],
        );

        // count(*) is bigint; ::text pins the wire type and Number()
        // restores the JS number Prisma's count returns (exact to
        // 2^53, far beyond any lead count). Count needs no join:
        // filters touch only CheckoutLead columns.
        const countRows = await tx.query(
          `SELECT count(*)::text AS total FROM "CheckoutLead" l ` +
            `WHERE ${whereSql}`,
          params,
        );
        const total = Number(countRows[0]?.total ?? 0);

        const orderIds = rows
          .map((r) => r.convertedOrderId as string | null)
          .filter(Boolean) as string[];
        const orderMap = new Map<string, { id: string; displayId: string }>();
        if (orderIds.length > 0) {
          const orders = await tx.query(
            `SELECT o.id, o."displayId" FROM "Order" o ` +
              `WHERE o.tenant_id = $1 AND o.id = ANY($2::text[])`,
            [tenantId, orderIds],
          );
          for (const o of orders) {
            orderMap.set(o.id as string, {
              id: o.id as string,
              displayId: o.displayId as string,
            });
          }
        }

        return {
          data: rows.map((r) =>
            mapCheckoutLeadListRow(
              r,
              r.convertedOrderId
                ? orderMap.get(r.convertedOrderId as string) || null
                : null,
            ),
          ),
          meta: {
            total,
            page: query.page,
            perPage: query.perPage,
            totalPages: Math.ceil(total / query.perPage),
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /**
   * One lead by id in one read-only tenant transaction, or null
   * when absent/cross-tenant (the service throws the exact 404,
   * identically on both paths). Mirrors the Prisma findOne
   * include (assignedTo/assignedBy/convertedBy name selects) and
   * convertedOrder attach.
   */
  async findOne(
    tenantId: string,
    id: string,
  ): Promise<CheckoutLeadDetailRow | null> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${LEAD_COLUMNS}, ` +
            `${userColumns('at', 'assignedTo')}, ` +
            `${userColumns('ab', 'assignedBy')}, ` +
            `${userColumns('cb', 'convertedBy')} ` +
            `FROM "CheckoutLead" l ` +
            `${userJoin('at', 'assignedToId')} ` +
            `${userJoin('ab', 'assignedById')} ` +
            `${userJoin('cb', 'convertedById')} ` +
            `WHERE l.tenant_id = $1 AND l.id = $2`,
          [tenantId, id],
        );
        if (rows.length === 0) return null;
        const row = rows[0];

        let convertedOrder: { id: string; displayId: string } | null = null;
        if (row.convertedOrderId) {
          const orders = await tx.query(
            `SELECT o.id, o."displayId" FROM "Order" o ` +
              `WHERE o.tenant_id = $1 AND o.id = $2`,
            [tenantId, row.convertedOrderId],
          );
          if (orders.length > 0) {
            convertedOrder = {
              id: orders[0].id as string,
              displayId: orders[0].displayId as string,
            };
          }
        }
        return mapCheckoutLeadDetailRow(row, convertedOrder);
      },
      READ_OPTIONS,
    );
  }

  /**
   * Per-status counts in one read-only tenant transaction.
   * Mirrors the Prisma getSummary exactly: the five LEAD_STATUS
   * buckets (unknown statuses excluded from every bucket and
   * from total), dismissed/notConverted alias pair, total = sum
   * of the five. One GROUP BY replaces Prisma's five counts.
   */
  async getSummary(tenantId: string): Promise<CheckoutLeadSummary> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const statuses = [
          LEAD_STATUS.PENDING,
          LEAD_STATUS.CONVERTED,
          LEAD_STATUS.SUPERSEDED,
          LEAD_STATUS.NOT_CONVERTED,
          LEAD_STATUS.DELETED,
        ];
        const rows = await tx.query(
          `SELECT l.status, count(*)::text AS total FROM "CheckoutLead" l ` +
            `WHERE l.tenant_id = $1 AND l.status = ANY($2::text[]) ` +
            `GROUP BY l.status`,
          [tenantId, statuses],
        );
        const byStatus = new Map<string, number>(
          rows.map((r) => [r.status as string, Number(r.total ?? 0)]),
        );
        const pending = byStatus.get(LEAD_STATUS.PENDING) ?? 0;
        const converted = byStatus.get(LEAD_STATUS.CONVERTED) ?? 0;
        const superseded = byStatus.get(LEAD_STATUS.SUPERSEDED) ?? 0;
        const dismissed = byStatus.get(LEAD_STATUS.NOT_CONVERTED) ?? 0;
        const deleted = byStatus.get(LEAD_STATUS.DELETED) ?? 0;
        return {
          pending,
          converted,
          superseded,
          dismissed,
          notConverted: dismissed,
          deleted,
          total: pending + converted + superseded + dismissed + deleted,
        };
      },
      READ_OPTIONS,
    );
  }

  // ── Writes (packet18c, 'checkout-leads.writes') ────────────────
  // PII (phone/email/address/items/payload) bound-params only,
  // never logged. The fingerprint-update leg below is sequential
  // check-then-update exactly as Prisma ran it; a miss returns
  // null and the service falls through to create (Prisma pinned
  // create, or packet30-E createLeadAtomic when its proposed
  // flag is on — that path never reaches this leg).

  /**
   * Fingerprint dedup update: PENDING lead with this fingerprint
   * -> merge payload (service callback, pure) + UPDATE with
   * occurrences increment, one tx. Undefined fields stripped
   * (Prisma semantics), explicit null binds NULL, Json bound as
   * ::jsonb. No match -> null.
   */
  async updateByFingerprint(
    tenantId: string,
    fingerprint: string,
    input: FingerprintUpdateInput,
  ): Promise<CheckoutLeadRow | null> {
    return this.database.withTenant(
      tenantId,
      (tx) => this.updateFingerprintInTx(tx, tenantId, fingerprint, input, false),
      WRITE_OPTIONS,
    );
  }

  private async updateFingerprintInTx(
    tx: { query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]> },
    tenantId: string,
    fingerprint: string,
    input: FingerprintUpdateInput,
    lock: boolean,
  ): Promise<CheckoutLeadRow | null> {
        const existing = await tx.query(
          `SELECT l.id, l.payload FROM "CheckoutLead" AS l ` +
            `WHERE l.tenant_id = $1 AND l.fingerprint = $2 ` +
            `AND l.status = $3 ORDER BY l.id ASC LIMIT 1` +
            (lock ? ` FOR UPDATE` : ``),
          [tenantId, fingerprint, 'PENDING'],
        );
        if (existing.length === 0) return null;
        const sets: string[] = [];
        const params: unknown[] = [tenantId, existing[0].id];
        const bind = (value: unknown) => {
          params.push(value);
          return `$${params.length}`;
        };
        if (input.name !== undefined) sets.push(`name = ${bind(input.name)}`);
        if (input.email !== undefined)
          sets.push(`email = ${bind(input.email)}`);
        if (input.address !== undefined) {
          sets.push(
            `address = ${bind(
              input.address === null
                ? null
                : JSON.stringify(input.address),
            )}::jsonb`,
          );
        }
        if (input.items !== undefined) {
          sets.push(
            `items = ${bind(
              input.items === null ? null : JSON.stringify(input.items),
            )}::jsonb`,
          );
        }
        const payload = input.mergePayload(existing[0].payload);
        if (payload !== undefined) {
          sets.push(
            `payload = ${bind(
              payload === null ? null : JSON.stringify(payload),
            )}::jsonb`,
          );
        }
        if (input.paymentMethod !== undefined) {
          sets.push(`"paymentMethod" = ${bind(input.paymentMethod)}`);
        }
        if (input.ctxId !== undefined)
          sets.push(`"ctxId" = ${bind(input.ctxId)}`);
        sets.push(`"lastSeenAt" = ${NOW_UTC}`);
        sets.push(`occurrences = occurrences + 1`);
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        const rows = await tx.query(
          `UPDATE "CheckoutLead" AS l SET ${sets.join(', ')} ` +
            `WHERE l.tenant_id = $1 AND l.id = $2 ` +
            `RETURNING ${LEAD_COLUMNS}`,
          params,
        );
        if (rows.length === 0) return null;
        return mapLead(rows[0]);
  }

  /** updateStatus: 404 -> CONVERTED guard -> UPDATE, one tx. */
  async updateStatus(
    tenantId: string,
    id: string,
    status: string,
    userId?: string,
  ): Promise<CheckoutLeadRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT l.status FROM "CheckoutLead" AS l ` +
            `WHERE l.tenant_id = $1 AND l.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw new NotFoundException('Checkout lead not found');
        }
        if (current[0].status === 'CONVERTED') {
          throw new BadRequestException(
            'Cannot change status of a converted lead',
          );
        }
        const sets = [`status = $3`];
        const params: unknown[] = [tenantId, id, status];
        if (status === 'CONVERTED' && userId) {
          params.push(userId);
          sets.push(`"convertedById" = $${params.length}`);
          sets.push(`"convertedAt" = ${NOW_UTC}`);
        }
        sets.push(`"updatedAt" = ${NOW_UTC}`);
        try {
          const rows = await tx.query(
            `UPDATE "CheckoutLead" AS l SET ${sets.join(', ')} ` +
              `WHERE l.tenant_id = $1 AND l.id = $2 ` +
              `RETURNING ${LEAD_COLUMNS}`,
            params,
          );
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to update not found (CheckoutLead)',
            );
          }
          return mapLead(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** assign: 404 leg + UPDATE, one tx; assignee FK -> P2003. */
  async assign(
    tenantId: string,
    id: string,
    assignedToId: string | null,
    userId: string,
  ): Promise<CheckoutLeadRow> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await tx.query(
          `SELECT l.id FROM "CheckoutLead" AS l ` +
            `WHERE l.tenant_id = $1 AND l.id = $2 LIMIT 1`,
          [tenantId, id],
        );
        if (current.length === 0) {
          throw new NotFoundException('Checkout lead not found');
        }
        try {
          const rows = await tx.query(
            `UPDATE "CheckoutLead" AS l SET "assignedToId" = $3, ` +
              `"assignedById" = $4, "assignedAt" = ${NOW_UTC}, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE l.tenant_id = $1 AND l.id = $2 ` +
              `RETURNING ${LEAD_COLUMNS}`,
            [tenantId, id, assignedToId, userId],
          );
          if (rows.length === 0) {
            throw codedError(
              'P2025',
              'Record to update not found (CheckoutLead)',
            );
          }
          return mapLead(rows[0]);
        } catch (err) {
          if ((err as { code?: string })?.code === 'P2025') throw err;
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** bulkAssign: updateMany count via RETURNING (empty ids = 0). */
  async bulkAssign(
    tenantId: string,
    ids: string[],
    assignedToId: string | null,
    userId: string,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        try {
          const rows = await tx.query(
            `UPDATE "CheckoutLead" AS l SET "assignedToId" = $3, ` +
              `"assignedById" = $4, "assignedAt" = ${NOW_UTC}, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE l.tenant_id = $1 AND l.id = ANY($2::text[]) ` +
              `RETURNING l.id`,
            [tenantId, ids, assignedToId, userId],
          );
          return rows.length;
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /** bulkStatus: CONVERTED leads excluded, as Prisma `not`. */
  async bulkStatus(
    tenantId: string,
    ids: string[],
    status: string,
  ): Promise<number> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `UPDATE "CheckoutLead" AS l SET status = $3, ` +
            `"updatedAt" = ${NOW_UTC} ` +
            `WHERE l.tenant_id = $1 AND l.id = ANY($2::text[]) ` +
            `AND l.status <> $4 RETURNING l.id`,
          [tenantId, ids, status, 'CONVERTED'],
        );
        return rows.length;
      },
      WRITE_OPTIONS,
    );
  }

  /* ── Packet30-E lead-create ('checkout-leads.lead-create' proposed) ── */

  /**
   * Whole upsert-create in ONE read-write tx: fingerprint
   * advisory lock (exactly-once dedup even when no row exists
   * yet to FOR UPDATE) -> dedup update, else OrderCounter
   * upsert (LEAD-YYMMDD/ORD) + lead insert with the minted
   * displayId. Counter + insert commit/roll back together —
   * no burned seq, no duplicate displayId. PII bound only.
   */
  async createLeadAtomic(
    tenantId: string,
    input: {
      phone?: string;
      name?: string;
      email?: string;
      address?: unknown;
      items?: unknown;
      paymentMethod?: string;
      fingerprint?: string;
      ctxId?: string;
      /** 'LEAD-YYMMDD' counter date key + 'LEAD-YYMMDD' prefix. */
      counterDateKey: string;
      mergePayload: (existing: unknown) => unknown;
    },
  ): Promise<{ lead: CheckoutLeadRow; created: boolean }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        if (input.fingerprint) {
          await tx.query(
            `SELECT pg_advisory_xact_lock(hashtext($1))`,
            [`checkout-lead:${tenantId}:${input.fingerprint}`],
          );
          const updated = await this.updateFingerprintInTx(
            tx,
            tenantId,
            input.fingerprint,
            input,
            true,
          );
          if (updated) return { lead: updated, created: false };
        }
        const counter = await tx.query(
          `INSERT INTO "OrderCounter" (tenant_id, date, family, seq) ` +
            `VALUES ($1, $2, 'ORD', 1) ` +
            `ON CONFLICT (tenant_id, date, family) ` +
            `DO UPDATE SET seq = "OrderCounter".seq + 1 RETURNING seq`,
          [tenantId, input.counterDateKey],
        );
        const seq = Number(counter[0].seq);
        const displayId =
          `${input.counterDateKey}-${String(seq).padStart(4, '0')}`;
        const payload = input.mergePayload(null);
        const json = (v: unknown) =>
          v === undefined || v === null ? null : JSON.stringify(v);
        try {
          const rows = await tx.query(
            `INSERT INTO "CheckoutLead" AS l ` +
              `(tenant_id, id, "displayId", phone, name, email, address, ` +
              `items, payload, "paymentMethod", status, fingerprint, ` +
              `"ctxId", occurrences, "firstSeenAt", "lastSeenAt", ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, ` +
              `$9::jsonb, $10, 'PENDING', $11, $12, 1, ${NOW_UTC}, ` +
              `${NOW_UTC}, ${NOW_UTC}, ${NOW_UTC}) ` +
              `RETURNING ${LEAD_COLUMNS}`,
            [
              tenantId,
              randomUUID(),
              displayId,
              input.phone ?? null,
              input.name ?? null,
              input.email ?? null,
              json(input.address),
              json(input.items),
              json(payload),
              input.paymentMethod ?? null,
              input.fingerprint ?? null,
              input.ctxId ?? null,
            ],
          );
          return { lead: mapLead(rows[0]), created: true };
        } catch (err) {
          rethrowMapped(err);
        }
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * fireLeadEvent reads in ONE read-only tx: 1h Lead cooldown
   * (TrackingSnapshot payload customer.phone, bound param) then,
   * only if not cooling down, product SKU lookup for content_ids.
   * Capture write stays TrackingCaptureService (own closure).
   */
  async leadEventReads(
    tenantId: string,
    phone: string,
    since: Date,
    itemIds: string[],
  ): Promise<{
    recent: boolean;
    products: { id: string; sku: string | null }[];
  }> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const recent = await tx.query(
          `SELECT id FROM "TrackingSnapshot" ` +
            `WHERE tenant_id = $1 AND "eventType" = 'Lead' ` +
            `AND payload #>> '{customer,phone}' = $2 ` +
            `AND "createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC') ` +
            `LIMIT 1`,
          [tenantId, phone, since.toISOString()],
        );
        if (recent.length > 0) return { recent: true, products: [] };
        const products =
          itemIds.length > 0
            ? await tx.query(
                `SELECT id, sku FROM "Product" ` +
                  `WHERE tenant_id = $1 AND id = ANY($2::text[])`,
                [tenantId, itemIds],
              )
            : [];
        return {
          recent: false,
          products: products.map((r) => ({
            id: r.id as string,
            sku: (r.sku as string | null) ?? null,
          })),
        };
      },
      READ_OPTIONS,
    );
  }
}
