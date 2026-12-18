import { randomUUID } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle path for channel entities (packet12-B reads, packet18-D
 * writes 'channel-entities.writes', dual-path flag-off, pos
 * pattern). Reads — 24 Prisma sites:
 * listEntities (1); listShowrooms warehouse include + per-showroom
 * today aggregate (2); listWarehouses (1); staffCandidates (1);
 * showroomReport guard + totals/bySession/byDay-raw/refund/orders/
 * session-lookup (7); dayCloseReport guard + sessions/orders/
 * refund (4); overview stores/showrooms/messaging/phone/
 * ordersToday/terminals/openIssues/latestRuns (8).
 *
 * Writes (packet18-D): ensureDefaultPhoneEntity, entity
 * create/update/remove, showroom create(convert-or-create)/
 * update/remove, assignStaff upsert, removeStaff, terminal
 * create/update/remove/heartbeat — each ONE read-write withTenant
 * tx folding its guard reads in. Packet28
 * 'channel-entities.day-close' (flag OFF): dayClose whole
 * closure in ONE tx — showroom guard + open sessions FOR
 * UPDATE + per-session expectedBalance computed in exact
 * SQL numeric (openingBalance + SUM(PAID order totals),
 * Decimal(10,2) end-to-end, no float) + conditional
 * status='open' close. Prisma loop was non-atomic (partial
 * close on error) and float (Number(opening)+Number(sum));
 * atomicity + exactness are documented hardenings.
 * closingBalance DTO number enters via shortest decimal
 * string -> ::numeric (non-finite rejected). memberRoles
 * central-auth HTTP and profile-picture backfill stay in the
 * service outside any tx. The report guard below is a separate
 * read-only entry point. No secret/credential column is selected
 * or written (Store credentials/settings/capabilities excluded —
 * only the overview select shape). 23505 -> P2002, 23503 -> P2003
 * raw as Prisma surfaced them; missing/other-tenant update/delete
 * -> P2025; id app-generated; createdAt = updatedAt = now-UTC on
 * insert, updatedAt bumped on update incl. empty data.
 *
 * SQL-first: parameterized pure SQL on tx.query, tenant_id = $1
 * explicit on every query/join/EXISTS plus withTenant RLS GUC.
 * TIMESTAMP(3) via AT TIME ZONE 'UTC' (Prisma wall-time-as-UTC);
 * bound instants as ($n::timestamptz AT TIME ZONE 'UTC') so the
 * session TZ can never shift a range. Enums ::text. Decimal sums
 * pinned ::text -> Prisma.Decimal exact, never float (the service
 * Number()s them exactly as it Number()s Prisma Decimals today).
 * The byDay raw query gains the explicit tenant predicate the
 * Prisma $queryRaw lacked (RLS-only before). Deliberate
 * stabilisations: id tiebreakers inside previously unspecified
 * Prisma include/groupBy order. Failure contract: errors surface;
 * flag-off is the rollback.
 */

type Kind = 'date' | 'date?' | 'dec' | 'dec?';
type Col = [field: string, expr?: string, kind?: Kind];
type Row = Record<string, unknown>;

function cols(alias: string, spec: Col[], prefix = ''): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql =
        k === 'date' || k === 'date?'
          ? `(${base} AT TIME ZONE 'UTC')`
          : k === 'dec' || k === 'dec?'
            ? `${base}::text`
            : base;
      return `${sql} AS "${prefix}${f}"`;
    })
    .join(', ');
}

function mapRow(row: Row, spec: Col[], prefix = ''): any {
  const out: Row = {};
  for (const [f, , k] of spec) {
    const v = row[`${prefix}${f}`];
    out[f] =
      v === null || v === undefined
        ? null
        : k === 'date' || k === 'date?'
          ? v instanceof Date
            ? v
            : new Date(v as string)
          : k === 'dec' || k === 'dec?'
            ? new Prisma.Decimal(v as string)
            : v;
  }
  return out;
}

const ENTITY: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['channel'],
  ['platform'],
  ['name'],
  ['username'],
  ['link'],
  ['phone'],
  ['address'],
  ['note'],
  ['logoUrl'],
  ['icon'],
  ['isActive'],
  ['sortOrder'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const WAREHOUSE: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['name'],
  ['slug'],
  ['type', '@.type::text'],
  ['address'],
  ['city'],
  ['country'],
  ['phone'],
  ['email'],
  ['logoUrl'],
  ['hours'],
  ['isActive'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const STAFF: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['showroomId'],
  ['userId'],
  ['roles'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const USER_SELECT: Col[] = [
  ['id'],
  ['firstName'],
  ['lastName'],
  ['email'],
  ['betterAuthUserId'],
];

const TERMINAL: Col[] = [
  ['tenantId', '@.tenant_id'],
  ['id'],
  ['showroomId'],
  ['name'],
  ['device'],
  ['printer'],
  ['cashDrawer'],
  ['barcodeScanner'],
  ['cardMachine'],
  ['offlineSelling'],
  ['shift'],
  ['isActive'],
  ['lastSeenAt', undefined, 'date?'],
  ['offlineQueueCount'],
  ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

// Coordinator registers 'channel-entities.reads' in the shared
// registry/env (packet12 integration); the cast keeps this worker
// slice compiling until then. Unknown keys fail-to-Prisma in
// production and throw in dev/test, so registration must land in
// the same packet before merge.
const CLOSURE_KEY = 'channel-entities.reads' as ClosureKey;

export function selectChannelEntitiesReads(
  flags: ClosureFlagsService | undefined,
  repository: ChannelEntitiesDrizzleRepository | undefined,
): { repository: ChannelEntitiesDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled(CLOSURE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "channel-entities.reads" is enabled but DatabaseService ' +
        'is not wired into ChannelEntitiesModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;

// Coordinator registers 'channel-entities.writes' + env companions
// in the packet18 integration packet (not touched here; cast goes
// away then) — until registered, production warns + fails to
// Prisma and dev/test throw on the unknown key.
const WRITES_CLOSURE_KEY = 'channel-entities.writes' as ClosureKey;

export function selectChannelEntitiesWrites(
  flags: ClosureFlagsService | undefined,
  repository: ChannelEntitiesDrizzleRepository | undefined,
): { repository: ChannelEntitiesDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!flags.isClosureEnabled(WRITES_CLOSURE_KEY, tenantId)) return null;
  if (!repository) {
    throw new Error(
      'Closure "channel-entities.writes" is enabled but DatabaseService ' +
        'is not wired into ChannelEntitiesModule; refusing to silently ' +
        'fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}

type Tx = {
  query: (
    text: string,
    params?: unknown[],
  ) => Promise<Record<string, unknown>[]>;
};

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
    throw codedError(
      'P2002',
      'Unique constraint failed (channel-entities)',
      err,
    );
  }
  if (code === '23503') {
    throw codedError(
      'P2003',
      'Foreign key constraint failed (channel-entities)',
      err,
    );
  }
  throw err;
}

/** Bind expression for one field (enum cast for Warehouse.type). */
function bindExpr(field: string, placeholder: string): string {
  return field === 'type' ? `${placeholder}::"WarehouseType"` : placeholder;
}

/**
 * INSERT one row from a whitelisted spec: tenant_id = $1, app-
 * generated id, createdAt = updatedAt = now-UTC, every other spec
 * field bound from `data` (callers supply defaults; a missing key
 * binds NULL, explicit null binds NULL — Prisma create parity for
 * the cleaned DTO shapes the service passes).
 */
async function insertRow(
  tx: Tx,
  table: string,
  alias: string,
  spec: Col[],
  tenantId: string,
  data: Row,
) {
  const fields = spec
    .map(([f]) => f)
    .filter((f) => !['tenantId', 'id', 'createdAt', 'updatedAt'].includes(f));
  const params: unknown[] = [tenantId, randomUUID()];
  const values = fields.map((f) => {
    params.push(data[f] ?? null);
    return bindExpr(f, `$${params.length}`);
  });
  try {
    const rows = await tx.query(
      `INSERT INTO "${table}" AS ${alias} ` +
        `(tenant_id, id, ${fields.map((f) => `"${f}"`).join(', ')}, ` +
        `"createdAt", "updatedAt") ` +
        `VALUES ($1, $2, ${values.join(', ')}, ${NOW_UTC}, ${NOW_UTC}) ` +
        `RETURNING ${cols(alias, spec)}`,
      params,
    );
    return mapRow(rows[0], spec);
  } catch (err) {
    rethrowMapped(err);
  }
}

/**
 * UPDATE whitelisted present fields (undefined stripped, explicit
 * null binds NULL) + updatedAt bump incl. empty data (Prisma
 * @updatedAt parity). Missing/other-tenant row -> coded P2025.
 */
async function updateRow(
  tx: Tx,
  table: string,
  alias: string,
  spec: Col[],
  tenantId: string,
  id: string,
  data: Row,
) {
  const allowed = new Set(
    spec
      .map(([f]) => f)
      .filter((f) => !['tenantId', 'id', 'createdAt', 'updatedAt'].includes(f)),
  );
  const params: unknown[] = [tenantId, id];
  const sets: string[] = [];
  for (const [field, value] of Object.entries(data)) {
    if (!allowed.has(field) || value === undefined) continue;
    params.push(value);
    sets.push(`"${field}" = ${bindExpr(field, `$${params.length}`)}`);
  }
  sets.push(`"updatedAt" = ${NOW_UTC}`);
  try {
    const rows = await tx.query(
      `UPDATE "${table}" AS ${alias} SET ${sets.join(', ')} ` +
        `WHERE ${alias}.tenant_id = $1 AND ${alias}.id = $2 ` +
        `RETURNING ${cols(alias, spec)}`,
      params,
    );
    if (rows.length === 0) {
      throw codedError('P2025', `Record to update not found (${table})`);
    }
    return mapRow(rows[0], spec);
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2025') throw err;
    rethrowMapped(err);
  }
}

async function deleteRow(
  tx: Tx,
  table: string,
  alias: string,
  tenantId: string,
  id: string,
): Promise<void> {
  try {
    const rows = await tx.query(
      `DELETE FROM "${table}" AS ${alias} ` +
        `WHERE ${alias}.tenant_id = $1 AND ${alias}.id = $2 ` +
        `RETURNING ${alias}.id`,
      [tenantId, id],
    );
    if (rows.length === 0) {
      throw codedError('P2025', `Record to delete not found (${table})`);
    }
  } catch (err) {
    if ((err as { code?: string })?.code === 'P2025') throw err;
    rethrowMapped(err);
  }
}

async function mustEntityTx(tx: Tx, tenantId: string, id: string) {
  const rows = await tx.query(
    `SELECT ${cols('e', ENTITY)} FROM "SalesChannelEntity" e ` +
      `WHERE e.tenant_id = $1 AND e.id = $2 LIMIT 1`,
    [tenantId, id],
  );
  if (rows.length === 0) {
    throw new NotFoundException('Channel entity not found');
  }
  return mapRow(rows[0], ENTITY);
}

async function mustShowroomTx(tx: Tx, tenantId: string, id: string) {
  const rows = await tx.query(
    `SELECT ${cols('w', WAREHOUSE)} FROM "Warehouse" w ` +
      `WHERE w.tenant_id = $1 AND w.id = $2 ` +
      `AND w.type::text = 'showroom' LIMIT 1`,
    [tenantId, id],
  );
  if (rows.length === 0) throw new NotFoundException('Showroom not found');
  return mapRow(rows[0], WAREHOUSE);
}

async function mustTerminalTx(
  tx: Tx,
  tenantId: string,
  showroomId: string,
  id: string,
) {
  const rows = await tx.query(
    `SELECT ${cols('t', TERMINAL)} FROM "PosTerminal" t ` +
      `WHERE t.tenant_id = $1 AND t.id = $2 AND t."showroomId" = $3 ` +
      `LIMIT 1`,
    [tenantId, id, showroomId],
  );
  if (rows.length === 0) throw new NotFoundException('Terminal not found');
  return mapRow(rows[0], TERMINAL);
}

export class ChannelEntitiesDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  async listEntities(tenantId: string, channel?: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId];
        let where = 'e.tenant_id = $1';
        if (channel) {
          params.push(channel);
          where += ` AND e.channel = $${params.length}`;
        }
        const rows = await tx.query(
          `SELECT ${cols('e', ENTITY)} FROM "SalesChannelEntity" e ` +
            `WHERE ${where} ORDER BY e."sortOrder" ASC, ` +
            `e."createdAt" ASC, e.id ASC`,
          params,
        );
        return rows.map((r) => mapRow(r, ENTITY));
      },
      READ_OPTIONS,
    );
  }

  /** listShowrooms include tree + today aggregate, one snapshot. */
  async listShowrooms(tenantId: string, start: Date) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const warehouses = await tx.query(
          `SELECT ${cols('w', WAREHOUSE)} FROM "Warehouse" w ` +
            `WHERE w.tenant_id = $1 AND w.type::text = 'showroom' ` +
            `ORDER BY w."createdAt" ASC, w.id ASC`,
          [tenantId],
        );
        const ids = warehouses.map((r) => r.id as string);
        if (ids.length === 0) return [];
        const staff = await tx.query(
          `SELECT ${cols('s', STAFF)}, ${cols('u', USER_SELECT, 'u__')} ` +
            `FROM "PosShowroomStaff" s LEFT JOIN "User" u ` +
            `ON u.id = s."userId" AND u.tenant_id = $1 ` +
            `WHERE s.tenant_id = $1 AND s."showroomId" = ANY($2) ` +
            `ORDER BY s."createdAt" ASC, s.id ASC`,
          [tenantId, ids],
        );
        const terminals = await tx.query(
          `SELECT ${cols('t', TERMINAL)} FROM "PosTerminal" t ` +
            `WHERE t.tenant_id = $1 AND t."showroomId" = ANY($2) ` +
            `ORDER BY t."createdAt" ASC, t.id ASC`,
          [tenantId, ids],
        );
        const sessions = await tx.query(
          `SELECT s.id, s."showroomId", s."cashierId", ` +
            `(s."openedAt" AT TIME ZONE 'UTC') AS "openedAt", ` +
            `s."terminalId" FROM "PosSession" s ` +
            `WHERE s.tenant_id = $1 AND s."showroomId" = ANY($2) ` +
            `AND s.status::text = 'open' ` +
            `ORDER BY s."openedAt" ASC, s.id ASC`,
          [tenantId, ids],
        );
        const agg = await tx.query(
          `SELECT o."showroomId" AS "showroomId", ` +
            `COUNT(*)::int AS "_count", SUM(o.total)::text AS "_sumTotal" ` +
            `FROM "Order" o WHERE o.tenant_id = $1 ` +
            `AND o."showroomId" = ANY($2) ` +
            `AND o."createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC') ` +
            `GROUP BY o."showroomId"`,
          [tenantId, ids, start.toISOString()],
        );
        const aggBy = new Map(agg.map((r) => [r.showroomId as string, r]));
        return warehouses.map((w) => {
          const a = aggBy.get(w.id as string);
          return {
            ...mapRow(w, WAREHOUSE),
            posStaff: staff
              .filter((s) => s.showroomId === w.id)
              .map((s) => ({
                ...mapRow(s, STAFF),
                user: s['u__id'] == null ? null : mapRow(s, USER_SELECT, 'u__'),
              })),
            posTerminals: terminals
              .filter((t) => t.showroomId === w.id)
              .map((t) => mapRow(t, TERMINAL)),
            posSessions: sessions
              .filter((s) => s.showroomId === w.id)
              .map((s) => ({
                id: s.id as string,
                cashierId: s.cashierId as string,
                openedAt:
                  s.openedAt instanceof Date
                    ? s.openedAt
                    : new Date(s.openedAt as string),
                terminalId: (s.terminalId as string | null) ?? null,
              })),
            ordersToday: (a?._count as number) ?? 0,
            salesToday: Number((a?._sumTotal as string | null) ?? 0),
          };
        });
      },
      READ_OPTIONS,
    );
  }

  async listWarehouses(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT w.id, w.name, w.type::text AS type, w.city ` +
            `FROM "Warehouse" w WHERE w.tenant_id = $1 ` +
            `AND w."isActive" = true ORDER BY w.name ASC, w.id ASC`,
          [tenantId],
        );
        return rows.map((r) => ({
          id: r.id as string,
          name: r.name as string,
          type: r.type as string,
          city: (r.city as string | null) ?? null,
        }));
      },
      READ_OPTIONS,
    );
  }

  async staffCandidates(tenantId: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('u', USER_SELECT)} FROM "User" u ` +
            `WHERE u.tenant_id = $1 AND u.status::text = 'active' ` +
            `ORDER BY u."firstName" ASC, u.id ASC`,
          [tenantId],
        );
        return rows.map((r) => mapRow(r, USER_SELECT));
      },
      READ_OPTIONS,
    );
  }

  /** Read-only report guard (write paths keep Prisma mustShowroom). */
  async showroomGuard(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.query(
          `SELECT ${cols('w', WAREHOUSE)} FROM "Warehouse" w ` +
            `WHERE w.tenant_id = $1 AND w.id = $2 ` +
            `AND w.type::text = 'showroom' LIMIT 1`,
          [tenantId, id],
        );
        return rows[0] ? mapRow(rows[0], WAREHOUSE) : null;
      },
      READ_OPTIONS,
    );
  }

  async showroomReportData(
    tenantId: string,
    showroomId: string,
    opts: {
      from?: string;
      to?: string;
      staffId?: string;
      payment?: string;
    },
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const params: unknown[] = [tenantId, showroomId];
        const bind = (v: unknown) => {
          params.push(v);
          return `$${params.length}`;
        };
        let where = 'o.tenant_id = $1 AND o."showroomId" = $2';
        if (opts.from)
          where += ` AND o."createdAt" >= (${bind(new Date(opts.from).toISOString())}::timestamptz AT TIME ZONE 'UTC')`;
        if (opts.to)
          where += ` AND o."createdAt" <= (${bind(new Date(opts.to).toISOString())}::timestamptz AT TIME ZONE 'UTC')`;
        if (opts.staffId)
          where +=
            ` AND EXISTS (SELECT 1 FROM "PosSession" ps ` +
            `WHERE ps.tenant_id = $1 AND ps.id = o."posSessionId" ` +
            `AND ps."cashierId" = ${bind(opts.staffId)})`;
        if (opts.payment)
          where +=
            ` AND EXISTS (SELECT 1 FROM "Payment" p ` +
            `WHERE p.tenant_id = $1 AND p."orderId" = o.id ` +
            `AND p."gatewayCode" = ${bind(opts.payment)} ` +
            `AND p.status::text = 'PAID')`;

        const totalsRows = await tx.query(
          `SELECT COUNT(*)::int AS "_count", ` +
            `SUM(o.total)::text AS "_sumTotal" FROM "Order" o ` +
            `WHERE ${where}`,
          params,
        );
        const bySessionRows = await tx.query(
          `SELECT o."posSessionId" AS "posSessionId", ` +
            `COUNT(*)::int AS "_count", SUM(o.total)::text AS "_sumTotal" ` +
            `FROM "Order" o WHERE ${where} GROUP BY o."posSessionId" ` +
            `ORDER BY o."posSessionId" ASC NULLS LAST`,
          params,
        );
        // Dhaka business-day buckets, same expression as the Prisma
        // raw query, plus the explicit tenant predicate it lacked.
        const byDayRows = await tx.query(
          `SELECT ((o."createdAt" AT TIME ZONE 'UTC') ` +
            `AT TIME ZONE 'Asia/Dhaka')::date::text AS date, ` +
            `COUNT(*)::text AS orders, SUM(o.total)::text AS sales ` +
            `FROM "Order" o WHERE ${where} ` +
            `GROUP BY ((o."createdAt" AT TIME ZONE 'UTC') ` +
            `AT TIME ZONE 'Asia/Dhaka')::date ORDER BY date ASC`,
          params,
        );
        const refundParams: unknown[] = [tenantId, showroomId];
        const rBind = (v: unknown) => {
          refundParams.push(v);
          return `$${refundParams.length}`;
        };
        let refundWhere =
          `r.tenant_id = $1 AND r.status = 'completed' ` +
          `AND o."showroomId" = $2`;
        if (opts.staffId)
          refundWhere +=
            ` AND EXISTS (SELECT 1 FROM "PosSession" ps ` +
            `WHERE ps.tenant_id = $1 AND ps.id = o."posSessionId" ` +
            `AND ps."cashierId" = ${rBind(opts.staffId)})`;
        if (opts.from)
          refundWhere += ` AND r."createdAt" >= (${rBind(new Date(opts.from).toISOString())}::timestamptz AT TIME ZONE 'UTC')`;
        if (opts.to)
          refundWhere += ` AND r."createdAt" <= (${rBind(new Date(opts.to).toISOString())}::timestamptz AT TIME ZONE 'UTC')`;
        const refundRows = await tx.query(
          `SELECT COUNT(*)::int AS "_count", ` +
            `SUM(r.amount)::text AS "_sumAmount" FROM "Refund" r ` +
            `JOIN "Order" o ON o.id = r."orderId" AND o.tenant_id = $1 ` +
            `WHERE ${refundWhere}`,
          refundParams,
        );
        const orderRows = await tx.query(
          `SELECT o.id, o."displayId", o.total::text AS total, ` +
            `(o."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
            `o."posSessionId" AS "posSessionId", ` +
            `ps."cashierId" AS "cashierId" FROM "Order" o ` +
            `LEFT JOIN "PosSession" ps ON ps.id = o."posSessionId" ` +
            `AND ps.tenant_id = $1 WHERE ${where} ` +
            `ORDER BY o."createdAt" DESC, o.id DESC LIMIT 500`,
          params,
        );
        const orderIds = orderRows.map((r) => r.id as string);
        const paymentRows = orderIds.length
          ? await tx.query(
              `SELECT p."orderId" AS "orderId", p."gatewayCode" AS ` +
                `"gatewayCode", p.amount::text AS amount ` +
                `FROM "Payment" p WHERE p.tenant_id = $1 ` +
                `AND p."orderId" = ANY($2) AND p.status::text = 'PAID' ` +
                `ORDER BY p."createdAt" ASC, p.id ASC`,
              [tenantId, orderIds],
            )
          : [];
        const sessionIds = bySessionRows
          .map((r) => r.posSessionId as string | null)
          .filter(Boolean) as string[];
        const sessionRows = sessionIds.length
          ? await tx.query(
              `SELECT s.id, s."cashierId" AS "cashierId" ` +
                `FROM "PosSession" s WHERE s.tenant_id = $1 ` +
                `AND s.id = ANY($2)`,
              [tenantId, sessionIds],
            )
          : [];
        const dec = (v: unknown) =>
          v === null || v === undefined
            ? null
            : new Prisma.Decimal(v as string);
        return {
          totals: {
            _count: totalsRows[0]._count as number,
            _sum: { total: dec(totalsRows[0]._sumTotal) },
          },
          bySession: bySessionRows.map((r) => ({
            posSessionId: (r.posSessionId as string | null) ?? null,
            _count: r._count as number,
            _sum: { total: dec(r._sumTotal) },
          })),
          byDayRows: byDayRows.map((r) => ({
            date: r.date as string,
            orders: r.orders as string,
            sales: (r.sales as string | null) ?? null,
          })),
          refundAgg: {
            _count: refundRows[0]._count as number,
            _sum: { amount: dec(refundRows[0]._sumAmount) },
          },
          orders: orderRows.map((r) => ({
            id: r.id as string,
            displayId: r.displayId as string,
            total: new Prisma.Decimal(r.total as string),
            createdAt:
              r.createdAt instanceof Date
                ? r.createdAt
                : new Date(r.createdAt as string),
            posSession:
              r.posSessionId == null
                ? null
                : { cashierId: (r.cashierId as string | null) ?? null },
            payments: paymentRows
              .filter((p) => p.orderId === r.id)
              .map((p) => ({
                gatewayCode: p.gatewayCode as string,
                amount: new Prisma.Decimal(p.amount as string),
              })),
          })),
          sessions: sessionRows.map((r) => ({
            id: r.id as string,
            cashierId: r.cashierId as string,
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  async dayCloseData(
    tenantId: string,
    showroomId: string,
    day: Date,
    next: Date,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const range = [
          tenantId,
          showroomId,
          day.toISOString(),
          next.toISOString(),
        ];
        const sessionRows = await tx.query(
          `SELECT s.id, s."cashierId" AS "cashierId", ` +
            `s."terminalId" AS "terminalId", s.status::text AS status, ` +
            `s."openingBalance"::text AS "openingBalance", ` +
            `s."closingBalance"::text AS "closingBalance", ` +
            `s."expectedBalance"::text AS "expectedBalance", ` +
            `(s."openedAt" AT TIME ZONE 'UTC') AS "openedAt", ` +
            `(s."closedAt" AT TIME ZONE 'UTC') AS "closedAt" ` +
            `FROM "PosSession" s WHERE s.tenant_id = $1 ` +
            `AND s."showroomId" = $2 ` +
            `AND s."openedAt" >= ($3::timestamptz AT TIME ZONE 'UTC') ` +
            `AND s."openedAt" < ($4::timestamptz AT TIME ZONE 'UTC') ` +
            `ORDER BY s."openedAt" ASC, s.id ASC`,
          range,
        );
        const orderRows = await tx.query(
          `SELECT o.id, o.total::text AS total FROM "Order" o ` +
            `WHERE o.tenant_id = $1 AND o."showroomId" = $2 ` +
            `AND o."createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC') ` +
            `AND o."createdAt" < ($4::timestamptz AT TIME ZONE 'UTC') ` +
            `ORDER BY o."createdAt" ASC, o.id ASC`,
          range,
        );
        const orderIds = orderRows.map((r) => r.id as string);
        const paymentRows = orderIds.length
          ? await tx.query(
              `SELECT p."orderId" AS "orderId", p."gatewayCode" AS ` +
                `"gatewayCode", p.amount::text AS amount ` +
                `FROM "Payment" p WHERE p.tenant_id = $1 ` +
                `AND p."orderId" = ANY($2) AND p.status::text = 'PAID' ` +
                `ORDER BY p."createdAt" ASC, p.id ASC`,
              [tenantId, orderIds],
            )
          : [];
        const refundRows = await tx.query(
          `SELECT COUNT(*)::int AS "_count", ` +
            `SUM(r.amount)::text AS "_sumAmount" FROM "Refund" r ` +
            `JOIN "Order" o ON o.id = r."orderId" AND o.tenant_id = $1 ` +
            `WHERE r.tenant_id = $1 AND r.status = 'completed' ` +
            `AND o."showroomId" = $2 ` +
            `AND r."createdAt" >= ($3::timestamptz AT TIME ZONE 'UTC') ` +
            `AND r."createdAt" < ($4::timestamptz AT TIME ZONE 'UTC')`,
          range,
        );
        const dec = (v: unknown) =>
          v === null || v === undefined
            ? null
            : new Prisma.Decimal(v as string);
        const date = (v: unknown) =>
          v === null || v === undefined
            ? null
            : v instanceof Date
              ? v
              : new Date(v as string);
        return {
          sessions: sessionRows.map((r) => ({
            id: r.id as string,
            cashierId: r.cashierId as string,
            terminalId: (r.terminalId as string | null) ?? null,
            status: r.status as string,
            openingBalance: new Prisma.Decimal(r.openingBalance as string),
            closingBalance: dec(r.closingBalance),
            expectedBalance: dec(r.expectedBalance),
            openedAt: date(r.openedAt) as Date,
            closedAt: date(r.closedAt),
          })),
          orders: orderRows.map((r) => ({
            total: new Prisma.Decimal(r.total as string),
            payments: paymentRows
              .filter((p) => p.orderId === r.id)
              .map((p) => ({
                gatewayCode: p.gatewayCode as string,
                amount: new Prisma.Decimal(p.amount as string),
              })),
          })),
          refundAgg: {
            _count: refundRows[0]._count as number,
            _sum: { amount: dec(refundRows[0]._sumAmount) },
          },
        };
      },
      READ_OPTIONS,
    );
  }

  /** overview() read cluster, one snapshot (ensureDefault stays Prisma). */
  async overviewData(tenantId: string, start: Date) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const storeRows = await tx.query(
          `SELECT s.id, s.kind::text AS kind, s.name, ` +
            `s.status::text AS status, s."healthState"::text AS ` +
            `"healthState", s."autoSyncEnabled" AS "autoSyncEnabled", ` +
            `s."lastError" AS "lastError", ` +
            `(s."lastSyncAt" AT TIME ZONE 'UTC') AS "lastSyncAt", ` +
            `(s."createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
            `FROM "Store" s WHERE s.tenant_id = $1 ` +
            `ORDER BY s."createdAt" ASC, s.id ASC`,
          [tenantId],
        );
        const showroomRows = await tx.query(
          `SELECT w.id, w.hours, w."isActive" AS "isActive" ` +
            `FROM "Warehouse" w WHERE w.tenant_id = $1 ` +
            `AND w.type::text = 'showroom' ORDER BY w.id ASC`,
          [tenantId],
        );
        const entityRows = await tx.query(
          `SELECT e.channel, e."isActive" AS "isActive" ` +
            `FROM "SalesChannelEntity" e WHERE e.tenant_id = $1 ` +
            `AND e.channel IN ('MESSAGING', 'PHONE_CALL')`,
          [tenantId],
        );
        const ordersTodayRows = await tx.query(
          `SELECT o.channel::text AS channel, COUNT(*)::int AS "_count", ` +
            `SUM(o.total)::text AS "_sumTotal" FROM "Order" o ` +
            `WHERE o.tenant_id = $1 ` +
            `AND o."createdAt" >= ($2::timestamptz AT TIME ZONE 'UTC') ` +
            `GROUP BY o.channel ORDER BY o.channel ASC NULLS LAST`,
          [tenantId, start.toISOString()],
        );
        const terminalRows = await tx.query(
          `SELECT t.id, t.name, t."showroomId" AS "showroomId", ` +
            `(t."lastSeenAt" AT TIME ZONE 'UTC') AS "lastSeenAt", ` +
            `t."offlineQueueCount" AS "offlineQueueCount", ` +
            `w.name AS "showroomName" FROM "PosTerminal" t ` +
            `JOIN "Warehouse" w ON w.id = t."showroomId" ` +
            `AND w.tenant_id = $1 WHERE t.tenant_id = $1 ` +
            `AND t."isActive" = true ORDER BY t."createdAt" ASC, t.id ASC`,
          [tenantId],
        );
        const issueRows = await tx.query(
          `SELECT i."storeId" AS "storeId", i.code, i.message, ` +
            `i."productId" AS "productId", i.field, ` +
            `i.status::text AS status FROM "StoreSyncIssue" i ` +
            `WHERE i.tenant_id = $1 AND i.status::text = 'OPEN' ` +
            `ORDER BY i."lastSeenAt" DESC, i.id DESC`,
          [tenantId],
        );
        const storeIds = storeRows.map((r) => r.id as string);
        const runRows = storeIds.length
          ? await tx.query(
              `SELECT r."storeId" AS "storeId", ` +
                `(r."startedAt" AT TIME ZONE 'UTC') AS "startedAt", ` +
                `(r."finishedAt" AT TIME ZONE 'UTC') AS "finishedAt" ` +
                `FROM "SyncRun" r WHERE r.tenant_id = $1 ` +
                `AND r."storeId" = ANY($2) ` +
                `ORDER BY r."startedAt" DESC, r.id DESC LIMIT $3`,
              [tenantId, storeIds, storeIds.length * 14],
            )
          : [];
        const date = (v: unknown) =>
          v === null || v === undefined
            ? null
            : v instanceof Date
              ? v
              : new Date(v as string);
        return {
          stores: storeRows.map((r) => ({
            id: r.id as string,
            kind: r.kind as string,
            name: r.name as string,
            status: r.status as string,
            healthState: r.healthState as string,
            autoSyncEnabled: r.autoSyncEnabled as boolean,
            lastError: (r.lastError as string | null) ?? null,
            lastSyncAt: date(r.lastSyncAt),
            createdAt: date(r.createdAt) as Date,
          })),
          showroomRows: showroomRows.map((r) => ({
            id: r.id as string,
            hours: (r.hours as string | null) ?? null,
            isActive: r.isActive as boolean,
          })),
          messagingRows: entityRows
            .filter((r) => r.channel === 'MESSAGING')
            .map((r) => ({ isActive: r.isActive as boolean })),
          phoneRows: entityRows
            .filter((r) => r.channel === 'PHONE_CALL')
            .map((r) => ({ isActive: r.isActive as boolean })),
          ordersToday: ordersTodayRows.map((r) => ({
            channel: (r.channel as string | null) ?? null,
            _count: r._count as number,
            _sum: {
              total:
                r._sumTotal == null
                  ? null
                  : new Prisma.Decimal(r._sumTotal as string),
            },
          })),
          terminals: terminalRows.map((r) => ({
            id: r.id as string,
            name: r.name as string,
            showroomId: r.showroomId as string,
            lastSeenAt: date(r.lastSeenAt),
            offlineQueueCount: r.offlineQueueCount as number,
            showroom: { name: r.showroomName as string },
          })),
          openIssues: issueRows.map((r) => ({
            storeId: r.storeId as string,
            code: r.code as string,
            message: r.message as string,
            productId: (r.productId as string | null) ?? null,
            field: (r.field as string | null) ?? null,
            status: r.status as string,
          })),
          latestRuns: runRows.map((r) => ({
            storeId: r.storeId as string,
            startedAt: date(r.startedAt) as Date,
            finishedAt: date(r.finishedAt),
          })),
        };
      },
      READ_OPTIONS,
    );
  }

  // ── Writes (packet18-D, 'channel-entities.writes', flag-off) ──
  // Each method is ONE read-write withTenant tx folding the Prisma
  // path's guard reads into the same transaction as the write.
  // dayClose stays Prisma-pinned (expectedBalance money arithmetic
  // over order totals + closingBalance); memberRoles (central-auth
  // HTTP) and profile-picture backfill stay in the service, outside
  // any tx. No secret/token column is selected or written.

  /**
   * dayClose leg (packet28): close every still-open session
   * opened in [day, next); returns closed count. The Z report
   * re-read stays in the service (existing reads closure).
   */
  async dayClose(
    tenantId: string,
    showroomId: string,
    day: Date,
    next: Date,
    dto: { closingBalance?: number; notes?: string },
  ): Promise<number> {
    if (
      dto.closingBalance !== undefined &&
      !Number.isFinite(dto.closingBalance)
    ) {
      throw new BadRequestException('closingBalance must be a finite number');
    }
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const guard = await tx.query(
          `SELECT id FROM "Warehouse" WHERE tenant_id = $1 AND id = $2 ` +
            `AND type::text = 'showroom' LIMIT 1`,
          [tenantId, showroomId],
        );
        if (!guard[0]) throw new NotFoundException('Showroom not found');
        const sessions = await tx.query(
          `SELECT id FROM "PosSession" WHERE tenant_id = $1 ` +
            `AND "showroomId" = $2 AND status::text = 'open' ` +
            `AND "openedAt" >= ($3::timestamptz AT TIME ZONE 'UTC') ` +
            `AND "openedAt" < ($4::timestamptz AT TIME ZONE 'UTC') ` +
            `ORDER BY id ASC FOR UPDATE`,
          [tenantId, showroomId, day.toISOString(), next.toISOString()],
        );
        const nowIso = new Date().toISOString();
        let closed = 0;
        for (const session of sessions) {
          const params: unknown[] = [tenantId, session.id, nowIso];
          let extra = '';
          if (dto.closingBalance !== undefined) {
            params.push(String(dto.closingBalance));
            extra += `, "closingBalance" = $${params.length}::numeric`;
          }
          if (dto.notes) {
            params.push(dto.notes);
            extra += `, notes = $${params.length}`;
          }
          const rows = await tx.query(
            `UPDATE "PosSession" SET status = 'closed', ` +
              `"closedAt" = ($3::timestamptz AT TIME ZONE 'UTC'), ` +
              `"expectedBalance" = "openingBalance" + COALESCE((` +
              `SELECT SUM(o.total) FROM "Order" o ` +
              `WHERE o.tenant_id = $1 AND o."posSessionId" = $2 ` +
              `AND o."paymentStatus"::text = 'PAID'), 0), ` +
              `"updatedAt" = ($3::timestamptz AT TIME ZONE 'UTC')${extra} ` +
              `WHERE tenant_id = $1 AND id = $2 AND status::text = 'open' ` +
              `RETURNING id`,
            params,
          );
          closed += rows.length;
        }
        return closed;
      },
      WRITE_OPTIONS,
    );
  }

  /** Fail-soft default Phone Call entity (service catches). */
  async ensureDefaultPhoneEntity(tenantId: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const existing = await tx.query(
          `SELECT e.id FROM "SalesChannelEntity" e ` +
            `WHERE e.tenant_id = $1 AND e.channel = $2 LIMIT 1`,
          [tenantId, 'PHONE_CALL'],
        );
        if (existing.length > 0) return;
        const setting = await tx.query(
          `SELECT s.value FROM "SystemSetting" s ` +
            `WHERE s.tenant_id = $1 AND s.key = $2 LIMIT 1`,
          [tenantId, 'store_phone'],
        );
        const phone =
          typeof setting[0]?.value === 'string'
            ? (setting[0].value as string).trim()
            : '';
        if (!phone) return;
        await insertRow(tx, 'SalesChannelEntity', 'e', ENTITY, tenantId, {
          channel: 'PHONE_CALL',
          platform: null,
          name: 'Phone Call',
          username: null,
          link: null,
          phone,
          address: null,
          note: null,
          logoUrl: null,
          icon: null,
          isActive: true,
          sortOrder: 0,
        });
      },
      WRITE_OPTIONS,
    );
  }

  async createEntity(tenantId: string, data: Row) {
    return this.database.withTenant(
      tenantId,
      async (tx) =>
        insertRow(tx, 'SalesChannelEntity', 'e', ENTITY, tenantId, {
          platform: null,
          username: null,
          link: null,
          phone: null,
          address: null,
          note: null,
          logoUrl: null,
          icon: null,
          isActive: true,
          sortOrder: 0,
          ...data,
        }),
      WRITE_OPTIONS,
    );
  }

  /**
   * Guard + merged-validation callback (pure, service-owned rules)
   * + UPDATE, one tx. Callback receives the current row and
   * returns the cleaned data to write.
   */
  async updateEntity(
    tenantId: string,
    id: string,
    buildData: (current: Row) => Row,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const current = await mustEntityTx(tx, tenantId, id);
        return updateRow(
          tx,
          'SalesChannelEntity',
          'e',
          ENTITY,
          tenantId,
          id,
          buildData(current),
        );
      },
      WRITE_OPTIONS,
    );
  }

  async removeEntity(tenantId: string, id: string): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await mustEntityTx(tx, tenantId, id);
        await deleteRow(tx, 'SalesChannelEntity', 'e', tenantId, id);
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Convert an existing warehouse OR create with the Prisma slug
   * loop (base, base-2, base-3, …) folded into the tx. Slug race
   * surfaces as coded P2002, raw as Prisma did.
   */
  async createShowroom(
    tenantId: string,
    data: Row,
    warehouseId: string | undefined,
    baseSlug: string,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        if (warehouseId) {
          const wh = await tx.query(
            `SELECT w.id FROM "Warehouse" w ` +
              `WHERE w.tenant_id = $1 AND w.id = $2 LIMIT 1`,
            [tenantId, warehouseId],
          );
          if (wh.length === 0) {
            throw new NotFoundException('Warehouse not found');
          }
          return updateRow(
            tx,
            'Warehouse',
            'w',
            WAREHOUSE,
            tenantId,
            warehouseId,
            {
              ...data,
              type: 'showroom',
              isActive: true,
            },
          );
        }
        let slug = baseSlug;
        let n = 2;
        for (;;) {
          const clash = await tx.query(
            `SELECT w.id FROM "Warehouse" w ` +
              `WHERE w.tenant_id = $1 AND w.slug = $2 LIMIT 1`,
            [tenantId, slug],
          );
          if (clash.length === 0) break;
          slug = `${baseSlug}-${n++}`;
        }
        return insertRow(tx, 'Warehouse', 'w', WAREHOUSE, tenantId, {
          address: null,
          city: null,
          country: 'Bangladesh',
          phone: null,
          email: null,
          logoUrl: null,
          hours: null,
          isActive: true,
          ...data,
          slug,
          type: 'showroom',
        });
      },
      WRITE_OPTIONS,
    );
  }

  async updateShowroom(tenantId: string, id: string, data: Row) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await mustShowroomTx(tx, tenantId, id);
        return updateRow(tx, 'Warehouse', 'w', WAREHOUSE, tenantId, id, data);
      },
      WRITE_OPTIONS,
    );
  }

  /** Guard + staff/terminal/open-session counts + close, one tx. */
  async removeShowroom(tenantId: string, id: string) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const w = await mustShowroomTx(tx, tenantId, id);
        const counts = await tx.query(
          `SELECT ` +
            `(SELECT COUNT(*)::int FROM "PosShowroomStaff" s ` +
            `WHERE s.tenant_id = $1 AND s."showroomId" = $2) AS staff, ` +
            `(SELECT COUNT(*)::int FROM "PosTerminal" t ` +
            `WHERE t.tenant_id = $1 AND t."showroomId" = $2) AS terminals, ` +
            `(SELECT COUNT(*)::int FROM "PosSession" p ` +
            `WHERE p.tenant_id = $1 AND p."showroomId" = $2 ` +
            `AND p.status::text = 'open') AS sessions`,
          [tenantId, id],
        );
        const { staff, terminals, sessions } = counts[0] as {
          staff: number;
          terminals: number;
          sessions: number;
        };
        if (sessions > 0) {
          throw new BadRequestException(
            'Close open POS sessions before deleting this showroom',
          );
        }
        if (staff || terminals) {
          await updateRow(tx, 'Warehouse', 'w', WAREHOUSE, tenantId, id, {
            isActive: false,
          });
          return { message: 'Showroom closed', closed: true, name: w.name };
        }
        await updateRow(tx, 'Warehouse', 'w', WAREHOUSE, tenantId, id, {
          type: 'storage',
          isActive: false,
        });
        return { message: 'Showroom deleted', closed: false, name: w.name };
      },
      WRITE_OPTIONS,
    );
  }

  /**
   * Guard showroom + user, then upsert on the (showroomId, userId)
   * unique. memberRoles enrichment stays in the service.
   */
  async assignStaff(
    tenantId: string,
    showroomId: string,
    userId: string,
    roles: string[],
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await mustShowroomTx(tx, tenantId, showroomId);
        const users = await tx.query(
          `SELECT ${cols('u', USER_SELECT)} FROM "User" u ` +
            `WHERE u.tenant_id = $1 AND u.id = $2 LIMIT 1`,
          [tenantId, userId],
        );
        if (users.length === 0) {
          throw new NotFoundException('User not found');
        }
        let rows: Row[];
        try {
          rows = await tx.query(
            `INSERT INTO "PosShowroomStaff" AS s ` +
              `(tenant_id, id, "showroomId", "userId", roles, ` +
              `"createdAt", "updatedAt") ` +
              `VALUES ($1, $2, $3, $4, $5::text[], ${NOW_UTC}, ${NOW_UTC}) ` +
              `ON CONFLICT ("showroomId", "userId") DO UPDATE ` +
              `SET roles = EXCLUDED.roles, "updatedAt" = ${NOW_UTC} ` +
              `RETURNING ${cols('s', STAFF)}`,
            [tenantId, randomUUID(), showroomId, userId, roles],
          );
        } catch (err) {
          rethrowMapped(err);
        }
        return {
          ...mapRow(rows![0], STAFF),
          user: mapRow(users[0], USER_SELECT),
        };
      },
      WRITE_OPTIONS,
    );
  }

  async removeStaff(
    tenantId: string,
    showroomId: string,
    userId: string,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await mustShowroomTx(tx, tenantId, showroomId);
        await tx.query(
          `DELETE FROM "PosShowroomStaff" AS s ` +
            `WHERE s.tenant_id = $1 AND s."showroomId" = $2 ` +
            `AND s."userId" = $3 RETURNING s.id`,
          [tenantId, showroomId, userId],
        );
      },
      WRITE_OPTIONS,
    );
  }

  async createTerminal(tenantId: string, showroomId: string, data: Row) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await mustShowroomTx(tx, tenantId, showroomId);
        return insertRow(tx, 'PosTerminal', 't', TERMINAL, tenantId, {
          device: null,
          printer: null,
          cashDrawer: null,
          barcodeScanner: null,
          cardMachine: null,
          offlineSelling: true,
          shift: null,
          isActive: true,
          lastSeenAt: null,
          offlineQueueCount: 0,
          ...data,
          showroomId,
        });
      },
      WRITE_OPTIONS,
    );
  }

  async updateTerminal(
    tenantId: string,
    showroomId: string,
    id: string,
    data: Row,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await mustTerminalTx(tx, tenantId, showroomId, id);
        return updateRow(tx, 'PosTerminal', 't', TERMINAL, tenantId, id, data);
      },
      WRITE_OPTIONS,
    );
  }

  async removeTerminal(
    tenantId: string,
    showroomId: string,
    id: string,
  ): Promise<void> {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        await mustTerminalTx(tx, tenantId, showroomId, id);
        await deleteRow(tx, 'PosTerminal', 't', tenantId, id);
      },
      WRITE_OPTIONS,
    );
  }

  /** Heartbeat: lastSeenAt = now, queue count pass-through. */
  async terminalHeartbeat(
    tenantId: string,
    showroomId: string,
    id: string,
    offlineQueueCount: number | undefined,
  ) {
    return this.database.withTenant(
      tenantId,
      async (tx) => {
        const t = await mustTerminalTx(tx, tenantId, showroomId, id);
        const rows = await tx.query(
          `UPDATE "PosTerminal" AS t SET "lastSeenAt" = ${NOW_UTC}, ` +
            `"offlineQueueCount" = $3, "updatedAt" = ${NOW_UTC} ` +
            `WHERE t.tenant_id = $1 AND t.id = $2 ` +
            `RETURNING ${cols('t', TERMINAL)}`,
          [tenantId, id, offlineQueueCount ?? (t.offlineQueueCount as number)],
        );
        if (rows.length === 0) {
          throw codedError('P2025', 'Record to update not found (PosTerminal)');
        }
        return mapRow(rows[0], TERMINAL);
      },
      WRITE_OPTIONS,
    );
  }
}

/** Packet28 selection: 'channel-entities.day-close' (flag OFF). */
export function selectChannelEntitiesDayClose(
  flags: ClosureFlagsService | undefined,
  repository: ChannelEntitiesDrizzleRepository | undefined,
): { repository: ChannelEntitiesDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (
    !flags.isClosureEnabled(
      'channel-entities.day-close' as ClosureKey,
      tenantId,
    )
  )
    return null;
  if (!repository) {
    throw new Error(
      'Closure "channel-entities.day-close" is enabled but ' +
        'DatabaseService is not wired into ChannelEntitiesModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return { repository, tenantId: requireTenantId() };
}
