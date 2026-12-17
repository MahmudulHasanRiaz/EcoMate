import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';

/**
 * Drizzle read path for channel entities (packet12-B, dual-path
 * flag-off, pos pattern). READ-ONLY cluster ONLY — 24 Prisma sites:
 * listEntities (1); listShowrooms warehouse include + per-showroom
 * today aggregate (2); listWarehouses (1); staffCandidates (1);
 * showroomReport guard + totals/bySession/byDay-raw/refund/orders/
 * session-lookup (7); dayCloseReport guard + sessions/orders/
 * refund (4); overview stores/showrooms/messaging/phone/
 * ordersToday/terminals/openIssues/latestRuns (8).
 *
 * EXCLUSIONS — stay on Prisma: every write and every read inside a
 * write closure (ensureDefaultPhoneEntity incl. its store_phone
 * SystemSetting read, mustEntity/mustShowroom on create/update/
 * remove/assign/terminal/dayClose paths, createShowroom slug +
 * warehouse guard reads, assignStaff user guard, removeShowroom
 * counts, terminal guards, dayClose per-session aggregate). The
 * report guard below is a separate read-only entry point so write
 * closures never split across pools. No secret/credential column
 * is selected (Store credentials/settings/capabilities excluded —
 * only the overview select shape).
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
}
