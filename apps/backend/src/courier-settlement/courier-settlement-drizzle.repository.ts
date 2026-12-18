import { randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService, ClosureKey } from '../database/flags';
import { getTenantContext, requireTenantId } from '../tenancy/tenant-context';
import { FINALIZED_INVOICE_STATES } from './cost-projection';
import {
  accountFilter,
  DRAFT_INVOICE_STATES,
  type BalanceQuery,
  type InvoiceListQuery,
} from './overview-query';

/**
 * Drizzle read path for courier-settlement (packet15-F, dual-path
 * flag-off). READ-ONLY cluster ONLY — pure read closures:
 * activity.list (1), adjustments.list (1), column-mapping.list
 * (1), exceptions.list/openForInvoice (2), snapshot
 * getHistorical/getEffective (1 + invoice/aggregate 5),
 * reconciliation.listFinanceRules (1 + versions child),
 * overview listInvoices (2), getOverview (groupBy/aggregate 8),
 * getBalances (1 nested). ~24 Prisma sites.
 *
 * EXCLUSIONS — stay on Prisma pinned (documented, not converted):
 * every settlement write/money posting: import analyze/commit/
 * ingest + preview/match indexes + alias activeFor (feeds the
 * import write closure), finalize/discard/repair, accounting
 * postFinalization/postCorrection/markFailure, adjustments
 * create/reverse + afterCascade (incl. shared
 * aggregateInvoiceTotals, replicated here for getEffective
 * only), exceptions materialize/acknowledge/refreshInvoiceState,
 * reconciliation manualMatch/rematch/revalidate/approveFinanceRule,
 * cost-projection project/writeBack (order shippingCost write),
 * settings reads (ensureAccount write path + accounting gate),
 * expected-cod resolver (feeds import/finalize). Standalone
 * stock reconciliation/ (finder/apply/fix-all/q8-settle) also
 * excluded: its reads are stock-write decision evidence, several
 * take a tx client inside the apply transaction — converting
 * would split that closure across pools.
 *
 * SQL-first parameterized pure SQL on tx.query, withTenant RLS +
 * explicit tenant_id = $1 on every table/join/subquery. Decimal
 * ::text -> Prisma.Decimal exact (service Number()s them exactly
 * as on the Prisma path); TIMESTAMP(3) AT TIME ZONE 'UTC';
 * enums ::text; date-range params bound as UTC wall-time
 * ::timestamp. Full-row selects mirror Prisma's scalar shape
 * incl. tenantId; nested includes are parent-first bounded
 * child queries or LEFT JOINs with tenant predicates (a
 * cross-tenant parent/child is invisible under RLS on both
 * paths). Id tiebreakers only inside Prisma-unspecified order.
 * Errors surface; flag-off is the rollback. Selection lives in
 * each service via courierSettlementDrizzleRead() below.
 *
 * Packet24-D import commit lives in courier-settlement-
 * import-drizzle.repository.ts ('courier-settlement.
 * import-commit', flag OFF); analyze/preview stay pinned.
 * Packet19-D adds 'courier-settlement.writes' (flag OFF, proposed
 * closure — coordinator registers + env): safe non-money writes
 * only, see the writes section in the class. Packet23-C money
 * closures live in courier-settlement-money-drizzle.repository.ts
 * ('courier-settlement.adjustments' / '.finalize' /
 * '.accounting-posting', flag OFF); import + source-class
 * adjustment create stay pinned above.
 */

type Kind = 'date' | 'dec';
type Col = [field: string, expr?: string, kind?: Kind];
type Row = Record<string, unknown>;
type Tx = { query: (sql: string, params?: unknown[]) => Promise<Row[]> };

function cols(alias: string, spec: Col[], prefix = ''): string {
  return spec
    .map(([f, e, k]) => {
      const base = e ? e.replaceAll('@', alias) : `${alias}."${f}"`;
      const sql =
        k === 'date'
          ? `(${base} AT TIME ZONE 'UTC')`
          : k === 'dec'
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
        : k === 'date'
          ? v instanceof Date
            ? v
            : new Date(v as string)
          : k === 'dec'
            ? new Prisma.Decimal(v as string)
            : v;
  }
  return out;
}

const ACTIVITY: Col[] = [
  ['tenantId', '@.tenant_id'], ['id'], ['invoiceId'],
  ['action', '@.action::text'], ['actor'],
  ['timestamp', undefined, 'date'], ['detail'], ['dedupeKey'],
];
const ADJUSTMENT: Col[] = [
  ['tenantId', '@.tenant_id'], ['id'], ['invoiceId'], ['rowId'],
  ['orderId'], ['adjustmentClass'], ['field'], ['originalValue'],
  ['adjustedValue'], ['difference', undefined, 'dec'], ['reason'],
  ['counterpart'], ['userId'], ['journalEntryId'],
  ['createdAt', undefined, 'date'], ['reversalOfId'], ['reversedById'],
];
const ALIAS: Col[] = [
  ['tenantId', '@.tenant_id'], ['id'], ['courier'], ['sourceHeader'],
  ['normalizedHeader'], ['field'], ['confidence', undefined, 'dec'],
  ['origin', '@.origin::text'], ['ambiguityCount'], ['active'],
  ['createdBy'], ['lastUsedAt', undefined, 'date'],
  ['createdAt', undefined, 'date'], ['updatedAt', undefined, 'date'],
];
const ACCOUNT: Col[] = [
  ['tenantId', '@.tenant_id'], ['id'], ['code'], ['name'],
  ['type', '@.type::text'], ['parentId'], ['description'],
  ['isActive'], ['isGroup'], ['isSystem'], ['createdBy'],
  ['updatedBy'], ['createdAt', undefined, 'date'],
  ['updatedAt', undefined, 'date'],
];
const EXCEPTION_FULL: Col[] = [
  ['tenantId', '@.tenant_id'], ['id'], ['invoiceId'], ['rowId'],
  ['orderId'], ['dispatchId'], ['ruleId'], ['severity'], ['status'],
  ['blocked'], ['message'], ['context'],
  ['resolvedAt', undefined, 'date'], ['resolvedBy'],
  ['createdAt', undefined, 'date'], ['updatedAt', undefined, 'date'],
];
const SNAPSHOT: Col[] = [
  ['tenantId', '@.tenant_id'], ['id'], ['invoiceId'], ['version'],
  ['takenAt', undefined, 'date'], ['takenById'], ['journalEntryId'],
  ['reason'], ['totals'], ['rows'],
];
const FINANCE_RULE: Col[] = [
  ['tenantId', '@.tenant_id'], ['id'], ['courier'], ['format'],
  ['netRule'], ['chargeComponents'],
  ['residualThreshold', undefined, 'dec'],
  ['tolerance', undefined, 'dec'], ['identifierOrder'],
  ['isPrecedence'], ['version'], ['note'], ['approved'],
  ['approvedById'], ['approvedAt', undefined, 'date'],
  ['createdAt', undefined, 'date'], ['updatedAt', undefined, 'date'],
];

const READ_OPTIONS = {
  accessMode: 'read-only',
  operationClass: 'read',
} as const;

const WRITE_OPTIONS = {
  accessMode: 'read-write',
  operationClass: 'write',
} as const;

const NOW_UTC = `(now() AT TIME ZONE 'UTC')`;
const wall = (d: Date) => d.toISOString().replace('Z', '');
function codedError(code: string, message: string): Error {
  const e = new Error(message) as Error & { code: string };
  e.code = code;
  return e;
}
function rethrowMapped(err: unknown): never {
  const code = (err as { code?: string })?.code;
  if (code === '23505') throw codedError('P2002', 'Unique constraint failed (CourierSettlement)');
  if (code === '23503') throw codedError('P2003', 'Foreign key constraint failed (CourierSettlement)');
  throw err;
}
/** RETURNING column list qualified by table name (AS-alias shape). */
function ret(table: string, spec: Col[]): string {
  return cols(`"${table}"`, spec);
}
const SETTLEMENT_ROW: Col[] = [
  ['tenantId', '@.tenant_id'], ['id'], ['invoiceId'], ['rowNumber'],
  ['rowClass', '@."rowClass"::text'], ['rowKind', '@."rowKind"::text'],
  ['consignmentId'], ['orderId'], ['dispatchId'], ['credentialSetId'],
  ['identifier'],
  ['declaredCollected', undefined, 'dec'],
  ['declaredCharges', undefined, 'dec'],
  ['declaredNet', undefined, 'dec'],
  ['declaredResidual', undefined, 'dec'],
  ['effectiveCollected', undefined, 'dec'],
  ['effectiveCharges', undefined, 'dec'],
  ['effectiveNet', undefined, 'dec'],
  ['effectiveResidual', undefined, 'dec'],
  ['matchMethod'], ['matchedAt', undefined, 'date'], ['matchContext'],
  ['rawJson'], ['normalized'], ['hasAdjustment'], ['reviewState'],
  ['supersededByRowId'], ['supersededByInvoiceId'],
  ['supersededAt', undefined, 'date'],
  ['createdAt', undefined, 'date'], ['updatedAt', undefined, 'date'],
];
const decOrNull = (v: unknown) =>
  v === null || v === undefined ? null : new Prisma.Decimal(v as string);

export class CourierSettlementDrizzleRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenant'>) {}

  private read<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn as never, READ_OPTIONS);
  }

  async listActivity(tenantId: string, invoiceId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${cols('a', ACTIVITY)} FROM "CourierSettlementActivity" a ` +
          `WHERE a.tenant_id = $1 AND a."invoiceId" = $2 ` +
          `ORDER BY a."timestamp" ASC, a.id ASC`,
        [tenantId, invoiceId],
      );
      return rows.map((r) => mapRow(r, ACTIVITY));
    });
  }

  async listAdjustments(tenantId: string, invoiceId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${cols('a', ADJUSTMENT)} FROM "CourierSettlementAdjustment" a ` +
          `WHERE a.tenant_id = $1 AND a."invoiceId" = $2 ` +
          `ORDER BY a."createdAt" ASC, a.id ASC`,
        [tenantId, invoiceId],
      );
      return rows.map((r) => mapRow(r, ADJUSTMENT));
    });
  }

  async listAliases(tenantId: string, courier?: string) {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      let where = '';
      if (courier) {
        params.push(courier);
        where = ` AND a.courier = $2`;
      }
      const rows = await tx.query(
        `SELECT ${cols('a', ALIAS)} FROM "CourierSettlementColumnAlias" a ` +
          `WHERE a.tenant_id = $1${where} ` +
          `ORDER BY a.courier ASC, a."sourceHeader" ASC, a.id ASC`,
        params,
      );
      return rows.map((r) => mapRow(r, ALIAS));
    });
  }

  async listExceptions(
    tenantId: string,
    invoiceId?: string,
    status?: string,
    take = 500,
    severity?: string,
  ) {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const conds: string[] = [];
      const add = (sql: string, v: unknown) => {
        params.push(v);
        conds.push(sql.replace('?', `$${params.length}`));
      };
      if (invoiceId) add('e."invoiceId" = ?', invoiceId);
      if (status) add('e.status = ?', status);
      if (severity) add('e.severity = ?', severity);
      params.push(Math.min(Math.max(take, 1), 2000));
      const rows = await tx.query(
        `SELECT e.id, e."invoiceId", e."rowId", e."orderId", e."ruleId", ` +
          `e.severity, e.blocked, e.status, e.message, e.context, ` +
          `(e."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `(e."resolvedAt" AT TIME ZONE 'UTC') AS "resolvedAt", e."resolvedBy", ` +
          `i."displayId" AS "invoice__displayId", i.courier AS "invoice__courier", ` +
          `i.state::text AS "invoice__state", i.provider AS "invoice__provider", ` +
          `r."rowNumber" AS "row__rowNumber", r.identifier AS "row__identifier", ` +
          `r."matchMethod" AS "row__matchMethod" ` +
          `FROM "CourierSettlementException" e ` +
          `LEFT JOIN "CourierSettlementInvoice" i ON i.id = e."invoiceId" AND i.tenant_id = $1 ` +
          `LEFT JOIN "CourierSettlementRow" r ON r.id = e."rowId" AND r.tenant_id = $1 ` +
          `WHERE e.tenant_id = $1${conds.length ? ` AND ${conds.join(' AND ')}` : ''} ` +
          `ORDER BY e.severity ASC, e."createdAt" ASC, e.id ASC ` +
          `LIMIT $${params.length}`,
        params,
      );
      const date = (v: unknown) =>
        v == null ? null : v instanceof Date ? v : new Date(v as string);
      return rows.map((r) => ({
        id: r.id, invoiceId: r.invoiceId, rowId: r.rowId,
        orderId: r.orderId, ruleId: r.ruleId, severity: r.severity,
        blocked: r.blocked, status: r.status, message: r.message,
        context: r.context, createdAt: date(r.createdAt),
        resolvedAt: date(r.resolvedAt), resolvedBy: r.resolvedBy,
        invoice:
          r.invoice__displayId == null && r.invoice__courier == null
            ? null
            : {
                displayId: r.invoice__displayId,
                courier: r.invoice__courier,
                state: r.invoice__state,
                provider: r.invoice__provider,
              },
        row:
          r.row__rowNumber == null
            ? null
            : {
                rowNumber: r.row__rowNumber,
                identifier: r.row__identifier,
                matchMethod: r.row__matchMethod,
              },
      }));
    });
  }

  async openExceptionsForInvoice(tenantId: string, invoiceId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${cols('e', EXCEPTION_FULL)} FROM "CourierSettlementException" e ` +
          `WHERE e.tenant_id = $1 AND e."invoiceId" = $2 AND e.status = 'open' ` +
          `ORDER BY e.id ASC`,
        [tenantId, invoiceId],
      );
      return rows.map((r) => mapRow(r, EXCEPTION_FULL));
    });
  }

  async listSnapshots(tenantId: string, invoiceId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${cols('s', SNAPSHOT)} ` +
          `FROM "CourierSettlementFinalizationSnapshot" s ` +
          `WHERE s.tenant_id = $1 AND s."invoiceId" = $2 ` +
          `ORDER BY s.version DESC, s.id ASC`,
        [tenantId, invoiceId],
      );
      return rows.map((r) => mapRow(r, SNAPSHOT));
    });
  }

  /** getEffective raw: invoice state + aggregateInvoiceTotals twin
   * (the shared Prisma helper stays pinned for adjustments). */
  async effectiveRaw(tenantId: string, invoiceId: string) {
    return this.read(tenantId, async (tx) => {
      const inv = await tx.query(
        `SELECT state::text AS state, "accountingStatus"::text AS "accountingStatus" ` +
          `FROM "CourierSettlementInvoice" WHERE tenant_id = $1 AND id = $2 LIMIT 1`,
        [tenantId, invoiceId],
      );
      if (inv.length === 0) return null;
      const agg = await tx.query(
        `SELECT ` +
          `sum("effectiveCollected") FILTER (WHERE "rowClass" = 'DATA' AND "supersededByRowId" IS NULL)::text AS collected, ` +
          `sum("effectiveCharges") FILTER (WHERE "rowClass" = 'DATA' AND "supersededByRowId" IS NULL)::text AS charges, ` +
          `sum("effectiveNet") FILTER (WHERE "rowClass" = 'DATA' AND "supersededByRowId" IS NULL)::text AS net, ` +
          `sum("effectiveNet") FILTER (WHERE "rowClass" = 'DATA' AND "supersededByRowId" IS NULL AND "effectiveNet" > 0)::text AS positive, ` +
          `sum("effectiveNet") FILTER (WHERE "rowClass" = 'DATA' AND "supersededByRowId" IS NULL AND "effectiveNet" < 0)::text AS negative, ` +
          `count(*) FILTER (WHERE "supersededByRowId" IS NULL)::int AS "currentRows", ` +
          `count(*) FILTER (WHERE "supersededByRowId" IS NOT NULL)::int AS "supersededRows" ` +
          `FROM "CourierSettlementRow" WHERE tenant_id = $1 AND "invoiceId" = $2`,
        [tenantId, invoiceId],
      );
      const a = agg[0] ?? {};
      return {
        invoice: inv[0],
        sums: {
          effectiveCollected: decOrNull(a.collected),
          effectiveCharges: decOrNull(a.charges),
          effectiveNet: decOrNull(a.net),
        },
        positiveNet: decOrNull(a.positive),
        negativeNet: decOrNull(a.negative),
        currentRows: Number(a.currentRows ?? 0),
        supersededRows: Number(a.supersededRows ?? 0),
      };
    });
  }

  async listFinanceRules(tenantId: string) {
    return this.read(tenantId, async (tx) => {
      const rules = await tx.query(
        `SELECT ${cols('f', FINANCE_RULE)} FROM "CourierSettlementFinanceRule" f ` +
          `WHERE f.tenant_id = $1 ` +
          `ORDER BY f.courier ASC, f.format ASC, f.id ASC`,
        [tenantId],
      );
      const mapped = rules.map((r) => mapRow(r, FINANCE_RULE));
      if (mapped.length === 0) return mapped.map((m) => ({ ...m, versions: [] }));
      const versions = await tx.query(
        `SELECT "ruleId", version, snapshot, "approvedById", ` +
          `("approvedAt" AT TIME ZONE 'UTC') AS "approvedAt", ` +
          `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
          `FROM "CourierSettlementFinanceRuleVersion" ` +
          `WHERE tenant_id = $1 AND "ruleId" = ANY($2::text[]) ` +
          `ORDER BY version ASC, id ASC`,
        [tenantId, mapped.map((m) => m.id)],
      );
      const byRule = new Map<string, Row[]>();
      for (const v of versions) {
        const { ruleId, ...rest } = v;
        const list = byRule.get(ruleId as string) ?? [];
        list.push({
          ...rest,
          approvedAt:
            rest.approvedAt == null
              ? null
              : rest.approvedAt instanceof Date
                ? rest.approvedAt
                : new Date(rest.approvedAt as string),
          createdAt:
            rest.createdAt instanceof Date
              ? rest.createdAt
              : new Date(rest.createdAt as string),
        });
        byRule.set(ruleId as string, list);
      }
      return mapped.map((m) => ({ ...m, versions: byRule.get(m.id) ?? [] }));
    });
  }

  async listInvoicesRaw(
    tenantId: string,
    query: InvoiceListQuery,
    page: number,
    limit: number,
  ) {
    return this.read(tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const conds: string[] = ['i.tenant_id = $1'];
      const add = (sql: string, v: unknown) => {
        params.push(v);
        conds.push(sql.replaceAll('?', `$${params.length}`));
      };
      if (query.draft === true) {
        add('i.state::text = ANY(?::text[])', [...DRAFT_INVOICE_STATES]);
      } else if (query.state) {
        add('i.state::text = ?', query.state);
      }
      if (query.courier) add('i.courier = ?', query.courier);
      const account = accountFilter(query.credentialSetId);
      if (account === null) conds.push('i."credentialSetId" IS NULL');
      else if (account !== undefined) add('i."credentialSetId" = ?', account);
      if (query.search) {
        const esc = query.search.replace(/[\\%_]/g, (c) => `\\${c}`);
        add(
          `(i."displayId" ILIKE ? ESCAPE '\\' OR i."invoiceNo" ILIKE ? ESCAPE '\\')`,
          `%${esc}%`,
        );
      }
      if (query.from) add('i."invoiceDate" >= ?::timestamp', wall(new Date(query.from)));
      if (query.to) add('i."invoiceDate" <= ?::timestamp', wall(new Date(query.to)));
      const where = conds.join(' AND ');
      const countRows = await tx.query(
        `SELECT count(*)::text AS total FROM "CourierSettlementInvoice" i WHERE ${where}`,
        params,
      );
      const pageParams = [...params, limit, (page - 1) * limit];
      const rows = await tx.query(
        `SELECT i.id, i."displayId", i.courier, i.provider, i."credentialSetId", ` +
          `i."invoiceNo", (i."invoiceDate" AT TIME ZONE 'UTC') AS "invoiceDate", ` +
          `i."rowCount", i.state::text AS state, ` +
          `i."accountingStatus"::text AS "accountingStatus", i."effectiveTotals", ` +
          `i."isRevision", (i."finalizedAt" AT TIME ZONE 'UTC') AS "finalizedAt", ` +
          `(i."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
          `(SELECT count(*)::int FROM "CourierSettlementException" e ` +
          `WHERE e.tenant_id = $1 AND e."invoiceId" = i.id) AS "exceptionCount" ` +
          `FROM "CourierSettlementInvoice" i WHERE ${where} ` +
          `ORDER BY i."createdAt" DESC, i.id ASC ` +
          `LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
        pageParams,
      );
      const date = (v: unknown) =>
        v == null ? null : v instanceof Date ? v : new Date(v as string);
      return {
        total: Number(countRows[0]?.total ?? 0),
        items: rows.map((r) => ({
          id: r.id, displayId: r.displayId, courier: r.courier,
          provider: r.provider, credentialSetId: r.credentialSetId,
          invoiceNo: r.invoiceNo, invoiceDate: date(r.invoiceDate),
          rowCount: r.rowCount, state: r.state,
          accountingStatus: r.accountingStatus,
          effectiveTotals: r.effectiveTotals, isRevision: r.isRevision,
          finalizedAt: date(r.finalizedAt), createdAt: date(r.createdAt),
          _count: { exceptions: Number(r.exceptionCount ?? 0) },
        })),
      };
    });
  }

  /** getOverview aggregates (balances fetched separately). */
  async overviewRaw(
    tenantId: string,
    from: Date,
    to: Date,
    account: string | null | undefined,
  ) {
    return this.read(tenantId, async (tx) => {
      const acct = (alias: string, params: unknown[]) => {
        if (account === undefined) return '';
        if (account === null) return ` AND ${alias}."credentialSetId" IS NULL`;
        params.push(account);
        return ` AND ${alias}."credentialSetId" = $${params.length}`;
      };
      const p1: unknown[] = [tenantId];
      const byState = await tx.query(
        `SELECT state::text AS state, count(*)::int AS n ` +
          `FROM "CourierSettlementInvoice" i WHERE i.tenant_id = $1${acct('i', p1)} ` +
          `GROUP BY state`,
        p1,
      );
      const p2: unknown[] = [tenantId];
      const excAcct =
        account === undefined
          ? ''
          : account === null
            ? ' AND i."credentialSetId" IS NULL'
            : (() => { p2.push(account); return ` AND i."credentialSetId" = $${p2.length}`; })();
      const exceptionCounts = await tx.query(
        `SELECT e.severity, e.status, count(*)::int AS n ` +
          `FROM "CourierSettlementException" e ` +
          (account === undefined
            ? ''
            : `JOIN "CourierSettlementInvoice" i ON i.id = e."invoiceId" AND i.tenant_id = $1 `) +
          `WHERE e.tenant_id = $1${excAcct} GROUP BY e.severity, e.status`,
        p2,
      );
      const flowParams: unknown[] = [tenantId, [...FINALIZED_INVOICE_STATES], wall(from), wall(to)];
      const flowAcct = acct('r', flowParams);
      const flow = await tx.query(
        `SELECT sum(r."effectiveCollected")::text AS collected, ` +
          `sum(r."effectiveCharges")::text AS charges, ` +
          `sum(r."effectiveNet")::text AS net, ` +
          `sum(r."effectiveNet") FILTER (WHERE r."effectiveNet" > 0)::text AS positive, ` +
          `sum(r."effectiveNet") FILTER (WHERE r."effectiveNet" < 0)::text AS negative ` +
          `FROM "CourierSettlementRow" r ` +
          `JOIN "CourierSettlementInvoice" i ON i.id = r."invoiceId" AND i.tenant_id = $1 ` +
          `WHERE r.tenant_id = $1 AND r."supersededByRowId" IS NULL ` +
          `AND r."rowClass" = 'DATA'${flowAcct} ` +
          `AND i.state::text = ANY($2::text[]) ` +
          `AND i."finalizedAt" >= $3::timestamp AND i."finalizedAt" <= $4::timestamp`,
        flowParams,
      );
      const shipParams: unknown[] = [tenantId, [...FINALIZED_INVOICE_STATES]];
      const shipAcct = acct('r', shipParams);
      const shipping = await tx.query(
        `SELECT sum(o."shippingCharge")::text AS total FROM "Order" o ` +
          `WHERE o.tenant_id = $1 AND EXISTS (` +
          `SELECT 1 FROM "CourierSettlementRow" r ` +
          `JOIN "CourierSettlementInvoice" i ON i.id = r."invoiceId" AND i.tenant_id = $1 ` +
          `WHERE r.tenant_id = $1 AND r."orderId" = o.id ` +
          `AND r."supersededByRowId" IS NULL${shipAcct} ` +
          `AND i.state::text = ANY($2::text[]))`,
        shipParams,
      );
      const accountGroups = await tx.query(
        `SELECT r."credentialSetId", count(*)::int AS n, ` +
          `sum(r."effectiveCollected")::text AS collected, ` +
          `sum(r."effectiveCharges")::text AS charges, ` +
          `sum(r."effectiveNet")::text AS net ` +
          `FROM "CourierSettlementRow" r ` +
          `JOIN "CourierSettlementInvoice" i ON i.id = r."invoiceId" AND i.tenant_id = $1 ` +
          `WHERE r.tenant_id = $1 AND r."supersededByRowId" IS NULL ` +
          `AND r."rowClass" = 'DATA' AND i.state::text = ANY($2::text[]) ` +
          `AND i."finalizedAt" >= $3::timestamp AND i."finalizedAt" <= $4::timestamp ` +
          `GROUP BY r."credentialSetId"`,
        [tenantId, [...FINALIZED_INVOICE_STATES], wall(from), wall(to)],
      );
      const invParams: unknown[] = [tenantId, [...FINALIZED_INVOICE_STATES]];
      const invAcct = acct('r', invParams);
      const invariant = await tx.query(
        `SELECT sum(r."effectiveCharges")::text AS charges ` +
          `FROM "CourierSettlementRow" r ` +
          `JOIN "CourierSettlementInvoice" i ON i.id = r."invoiceId" AND i.tenant_id = $1 ` +
          `WHERE r.tenant_id = $1 AND r."supersededByRowId" IS NULL ` +
          `AND r."rowClass" = 'DATA'${invAcct} AND i.state::text = ANY($2::text[])`,
        invParams,
      );
      const f = flow[0] ?? {};
      return {
        byState: byState.map((r) => ({ state: r.state, _count: { _all: Number(r.n) } })),
        exceptionCounts: exceptionCounts.map((r) => ({
          severity: r.severity, status: r.status, _count: { _all: Number(r.n) },
        })),
        flowSums: {
          effectiveCollected: decOrNull(f.collected),
          effectiveCharges: decOrNull(f.charges),
          effectiveNet: decOrNull(f.net),
        },
        flowPositiveNet: decOrNull(f.positive),
        flowNegativeNet: decOrNull(f.negative),
        shippingCharge: decOrNull(shipping[0]?.total),
        accountGroups: accountGroups.map((r) => ({
          credentialSetId: r.credentialSetId ?? null,
          _count: { _all: Number(r.n) },
          _sum: {
            effectiveCollected: decOrNull(r.collected),
            effectiveCharges: decOrNull(r.charges),
            effectiveNet: decOrNull(r.net),
          },
        })),
        invariantCharges: decOrNull(invariant[0]?.charges),
      };
    });
  }

  /** getBalances orders + payments/settlementRows children. */
  async balancesOrders(tenantId: string, query: BalanceQuery) {
    return this.read(tenantId, async (tx) => {
      const account = accountFilter(query.credentialSetId);
      const params: unknown[] = [tenantId];
      let dispatch = '';
      if (query.courier || account !== undefined) {
        const conds: string[] = [];
        if (query.courier) {
          params.push(query.courier);
          conds.push(`d.courier::text = $${params.length}`);
        }
        if (account === null) conds.push('d."credentialSetId" IS NULL');
        else if (account !== undefined) {
          params.push(account);
          conds.push(`d."credentialSetId" = $${params.length}`);
        }
        dispatch =
          ` AND EXISTS (SELECT 1 FROM "Dispatch" d WHERE d.tenant_id = $1 ` +
          `AND d."orderId" = o.id AND ${conds.join(' AND ')})`;
      }
      const orders = await tx.query(
        `SELECT o.id, o."displayId", o.total::text AS total, o."courierStatus", ` +
          `s.name AS "status__name" FROM "Order" o ` +
          `LEFT JOIN "OrderStatus" s ON s.id = o."statusId" AND s.tenant_id = $1 ` +
          `WHERE o.tenant_id = $1 AND o."paymentOptionType"::text = 'CASH_ON_DELIVERY' ` +
          `AND o."trashedAt" IS NULL ` +
          `AND NOT EXISTS (SELECT 1 FROM "OrderStatus" cs WHERE cs.tenant_id = $1 ` +
          `AND cs.id = o."statusId" AND cs.name = 'Cancelled')${dispatch} ` +
          `ORDER BY o.id ASC LIMIT 5000`,
        params,
      );
      if (orders.length === 0) return [];
      const ids = orders.map((o) => o.id as string);
      const payments = await tx.query(
        `SELECT "orderId", amount::text AS amount, status::text AS status, ` +
          `"appliedCreditAmount"::text AS "appliedCreditAmount", "gatewayCode" ` +
          `FROM "Payment" WHERE tenant_id = $1 AND "orderId" = ANY($2::text[]) ` +
          `ORDER BY id ASC`,
        [tenantId, ids],
      );
      const rowParams: unknown[] = [tenantId, ids, [...FINALIZED_INVOICE_STATES]];
      let rowAcct = '';
      if (account === null) rowAcct = ' AND r."credentialSetId" IS NULL';
      else if (account !== undefined) {
        rowParams.push(account);
        rowAcct = ` AND r."credentialSetId" = $${rowParams.length}`;
      }
      const settleRows = await tx.query(
        `SELECT r."orderId", r."effectiveCollected"::text AS "effectiveCollected", ` +
          `r."effectiveCharges"::text AS "effectiveCharges", ` +
          `r."effectiveNet"::text AS "effectiveNet", r."invoiceId", r."credentialSetId" ` +
          `FROM "CourierSettlementRow" r ` +
          `JOIN "CourierSettlementInvoice" i ON i.id = r."invoiceId" AND i.tenant_id = $1 ` +
          `WHERE r.tenant_id = $1 AND r."orderId" = ANY($2::text[]) ` +
          `AND r."supersededByRowId" IS NULL AND r."rowClass" = 'DATA'${rowAcct} ` +
          `AND i.state::text = ANY($3::text[]) ORDER BY r.id ASC`,
        rowParams,
      );
      const group = (rows: Row[], map: (r: Row) => Row) => {
        const m = new Map<string, Row[]>();
        for (const r of rows) {
          const list = m.get(r.orderId as string) ?? [];
          list.push(map(r));
          m.set(r.orderId as string, list);
        }
        return m;
      };
      const payBy = group(payments, (r) => ({
        amount: decOrNull(r.amount), status: r.status,
        appliedCreditAmount: decOrNull(r.appliedCreditAmount),
        gatewayCode: r.gatewayCode,
      }));
      const rowBy = group(settleRows, (r) => ({
        effectiveCollected: decOrNull(r.effectiveCollected),
        effectiveCharges: decOrNull(r.effectiveCharges),
        effectiveNet: decOrNull(r.effectiveNet),
        invoiceId: r.invoiceId, credentialSetId: r.credentialSetId,
      }));
      return orders.map((o) => ({
        id: o.id, displayId: o.displayId, total: decOrNull(o.total),
        courierStatus: o.courierStatus,
        payments: payBy.get(o.id as string) ?? [],
        status: o.status__name == null ? null : { name: o.status__name },
        courierSettlementRows: rowBy.get(o.id as string) ?? [],
      }));
    });
  }
  // ── Packet19-D writes ('courier-settlement.writes', flag OFF,
  // coordinator registers + env). Safe non-money cluster ONLY:
  // column-mapping propose/activate/deactivate/activeFor,
  // exceptions materialize/acknowledge/refreshInvoiceState
  // (pre-finalize states only), activity record, reconciliation
  // manualMatch/rematch/revalidate reads+row-match writes,
  // finance-rule approval archive+bump/create. PINNED Prisma:
  // import analyze/commit/ingest (rows/payment/orderCounter),
  // finalize/discard/repair + claim tokens, accounting posting,
  // adjustments + totals cascade, cost-projection writeBack,
  // settings ensureAccount (accounting accounts), expected-cod,
  // approveFinanceRule courier-enabled credentials probe (id-only
  // but credential table — excluded by task). No journal/payment/
  // totals column is ever written here; row writes touch match
  // fields only. Each closure is ONE write tx (Prisma runs several
  // untransacted / materialize in its own $transaction — this only
  // tightens atomicity). 23505->P2002, 23503->P2003, missing-row
  // update -> P2025 / exact Nest messages. ─────────────────────

  private write<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.withTenant(tenantId, fn as never, WRITE_OPTIONS);
  }

  /** propose(): existing + rivals + update/create, one tx. */
  async proposeAlias(
    tenantId: string,
    p: {
      courier: string; sourceHeader: string; normalizedHeader: string;
      field: string; fieldLabel: string; alwaysUse?: boolean;
      actor?: string | null;
    },
  ) {
    return this.write(tenantId, async (tx) => {
      const existingRows = await tx.query(
        `SELECT ${cols('a', ALIAS)} FROM "CourierSettlementColumnAlias" a ` +
          `WHERE a.tenant_id = $1 AND a.courier = $2 AND a."sourceHeader" = $3 ` +
          `ORDER BY a.id ASC LIMIT 1`,
        [tenantId, p.courier, p.sourceHeader],
      );
      const existing = existingRows[0] ? mapRow(existingRows[0], ALIAS) : null;
      const rivalRows = await tx.query(
        `SELECT ${cols('a', ALIAS)} FROM "CourierSettlementColumnAlias" a ` +
          `WHERE a.tenant_id = $1 AND a.courier = $2 AND a.field = $3 ` +
          `AND a.active = true ORDER BY a.id ASC`,
        [tenantId, p.courier, p.field],
      );
      const rivals = rivalRows.map((r) => mapRow(r, ALIAS));
      const rival = rivals.find((r) => r.sourceHeader !== p.sourceHeader);
      if (rival && p.alwaysUse) {
        throw new ConflictException(
          `"${rival.sourceHeader}" is already mapped to ${p.fieldLabel} for this courier. ` +
            'Disable it first, then confirm this mapping — two columns can never claim the same field.',
        );
      }
      try {
        if (existing) {
          const rows = await tx.query(
            `UPDATE "CourierSettlementColumnAlias" SET field = $3, ` +
              `"normalizedHeader" = $4, active = $5, confidence = $6, ` +
              `origin = 'MANUAL'::"CourierSettlementAliasOrigin", ` +
              `"createdBy" = $7, "ambiguityCount" = $8, ` +
              `"updatedAt" = ${NOW_UTC} ` +
              `WHERE tenant_id = $1 AND id = $2 ` +
              `RETURNING ${ret('CourierSettlementColumnAlias', ALIAS)}`,
            [
              tenantId, existing.id, p.field, p.normalizedHeader,
              rival ? false : p.alwaysUse === true,
              rival ? '0.4' : p.alwaysUse ? '1.0' : '0.6',
              p.actor ?? existing.createdBy,
              rival ? existing.ambiguityCount + 1 : existing.ambiguityCount,
            ],
          );
          if (rows.length === 0) throw codedError('P2025', 'Record to update not found (CourierSettlementColumnAlias)');
          return { row: mapRow(rows[0], ALIAS), created: false };
        }
        const rows = await tx.query(
          `INSERT INTO "CourierSettlementColumnAlias" (tenant_id, id, courier, ` +
            `"sourceHeader", "normalizedHeader", field, confidence, origin, ` +
            `active, "ambiguityCount", "createdBy", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6, $7, ` +
            `'MANUAL'::"CourierSettlementAliasOrigin", $8, $9, $10, ` +
            `${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${ret('CourierSettlementColumnAlias', ALIAS)}`,
          [
            tenantId, randomUUID(), p.courier, p.sourceHeader,
            p.normalizedHeader, p.field,
            rival ? '0.4' : p.alwaysUse ? '1.0' : '0.6',
            !rival && p.alwaysUse === true, rival ? 1 : 0, p.actor ?? null,
          ],
        );
        return { row: mapRow(rows[0], ALIAS), created: true };
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** activate(): alias + rival probe + update, one tx. */
  async activateAlias(tenantId: string, id: string) {
    return this.write(tenantId, async (tx) => {
      const found = await tx.query(
        `SELECT ${cols('a', ALIAS)} FROM "CourierSettlementColumnAlias" a ` +
          `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (found.length === 0) throw new NotFoundException('Mapping not found');
      const alias = mapRow(found[0], ALIAS);
      const rivals = await tx.query(
        `SELECT a."sourceHeader" AS "sourceHeader" ` +
          `FROM "CourierSettlementColumnAlias" a WHERE a.tenant_id = $1 ` +
          `AND a.courier = $2 AND a.field = $3 AND a.active = true ` +
          `AND a."sourceHeader" <> $4 ORDER BY a.id ASC LIMIT 1`,
        [tenantId, alias.courier, alias.field, alias.sourceHeader],
      );
      if (rivals.length > 0) {
        throw new ConflictException(
          `"${rivals[0].sourceHeader}" already claims this field for ${alias.courier}. Deactivate it first.`,
        );
      }
      const rows = await tx.query(
        `UPDATE "CourierSettlementColumnAlias" SET active = true, ` +
          `confidence = '1.0', "lastUsedAt" = ${NOW_UTC}, ` +
          `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2 ` +
          `RETURNING ${ret('CourierSettlementColumnAlias', ALIAS)}`,
        [tenantId, id],
      );
      if (rows.length === 0) throw new NotFoundException('Mapping not found');
      return { alias, updated: mapRow(rows[0], ALIAS) };
    });
  }

  /** deactivate(): alias + update, one tx. */
  async deactivateAlias(tenantId: string, id: string) {
    return this.write(tenantId, async (tx) => {
      const found = await tx.query(
        `SELECT ${cols('a', ALIAS)} FROM "CourierSettlementColumnAlias" a ` +
          `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      if (found.length === 0) throw new NotFoundException('Mapping not found');
      const alias = mapRow(found[0], ALIAS);
      const rows = await tx.query(
        `UPDATE "CourierSettlementColumnAlias" SET active = false, ` +
          `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2 ` +
          `RETURNING ${ret('CourierSettlementColumnAlias', ALIAS)}`,
        [tenantId, id],
      );
      if (rows.length === 0) throw new NotFoundException('Mapping not found');
      return { alias, updated: mapRow(rows[0], ALIAS) };
    });
  }

  /** activeFor(): exact Prisma select, take 100. */
  async activeAliases(tenantId: string, courier: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT a.courier AS courier, a."sourceHeader" AS "sourceHeader", ` +
          `a.field AS field, a.active AS active ` +
          `FROM "CourierSettlementColumnAlias" a WHERE a.tenant_id = $1 ` +
          `AND a.courier = $2 AND a.active = true ORDER BY a.id ASC LIMIT 100`,
        [tenantId, courier],
      );
      return rows.map((r) => ({
        courier: r.courier as string,
        sourceHeader: r.sourceHeader as string,
        field: r.field as string,
        active: r.active as boolean,
      }));
    });
  }

  /** materialize(): existing + delete/update/create, one tx. */
  async materializeExceptions(
    tenantId: string,
    input: {
      invoiceId: string; rowId?: string | null; orderId?: string | null;
      dispatchId?: string | null;
      findings: { id: string; severity: string; blocking: boolean; message: string }[];
      context?: Record<string, unknown>;
    },
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      const params: unknown[] = [tenantId, input.invoiceId];
      let where: string;
      if (input.rowId) {
        params.push(input.rowId);
        where = `e."rowId" = $3`;
      } else {
        params.push(input.orderId ?? null);
        where = `e."rowId" IS NULL AND e."orderId" IS NOT DISTINCT FROM $3`;
      }
      const existingRows = await tx.query(
        `SELECT ${cols('e', EXCEPTION_FULL)} FROM "CourierSettlementException" e ` +
          `WHERE e.tenant_id = $1 AND e."invoiceId" = $2 AND ${where} ` +
          `ORDER BY e.id ASC`,
        params,
      );
      const existing = existingRows.map((r) => mapRow(r, EXCEPTION_FULL));
      try {
        for (const ex of existing) {
          if (!input.findings.some((f) => f.id === ex.ruleId)) {
            await tx.query(
              `DELETE FROM "CourierSettlementException" ` +
                `WHERE tenant_id = $1 AND id = $2`,
              [tenantId, ex.id],
            );
          }
        }
        for (const finding of input.findings) {
          const prior = existing.find((e) => e.ruleId === finding.id);
          const blocked = finding.blocking || finding.severity === 'red';
          if (prior) {
            const rows = await tx.query(
              `UPDATE "CourierSettlementException" SET severity = $3, ` +
                `blocked = $4, message = $5, context = $6::jsonb, ` +
                `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2 ` +
                `RETURNING id`,
              [
                tenantId, prior.id, finding.severity, blocked,
                finding.message, JSON.stringify(input.context ?? {}),
              ],
            );
            if (rows.length === 0) throw codedError('P2025', 'Record to update not found (CourierSettlementException)');
            continue;
          }
          await tx.query(
            `INSERT INTO "CourierSettlementException" (tenant_id, id, ` +
              `"invoiceId", "rowId", "orderId", "dispatchId", "ruleId", ` +
              `severity, blocked, status, message, context, ` +
              `"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, ` +
              `$7, $8, $9, 'open', $10, $11::jsonb, ${NOW_UTC}, ${NOW_UTC})`,
            [
              tenantId, randomUUID(), input.invoiceId, input.rowId ?? null,
              input.orderId ?? null, input.dispatchId ?? null, finding.id,
              finding.severity, blocked, finding.message,
              JSON.stringify(input.context ?? {}),
            ],
          );
        }
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** acknowledge(): find + update, one tx (refresh stays separate). */
  async acknowledgeException(
    tenantId: string, invoiceId: string, exceptionId: string,
    actor?: string | null,
  ) {
    return this.write(tenantId, async (tx) => {
      const found = await tx.query(
        `SELECT ${cols('e', EXCEPTION_FULL)} FROM "CourierSettlementException" e ` +
          `WHERE e.tenant_id = $1 AND e.id = $2 AND e."invoiceId" = $3 ` +
          `ORDER BY e.id ASC LIMIT 1`,
        [tenantId, exceptionId, invoiceId],
      );
      if (found.length === 0) throw new NotFoundException('Exception not found');
      const ex = mapRow(found[0], EXCEPTION_FULL);
      if (ex.severity === 'red') {
        throw new NotFoundException(
          'Red exceptions cannot be acknowledged; resolve the underlying issue',
        );
      }
      const rows = await tx.query(
        `UPDATE "CourierSettlementException" SET status = 'acknowledged', ` +
          `"resolvedAt" = ${NOW_UTC}, "resolvedBy" = $3, ` +
          `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2 ` +
          `RETURNING ${ret('CourierSettlementException', EXCEPTION_FULL)}`,
        [tenantId, ex.id, actor ?? null],
      );
      if (rows.length === 0) throw codedError('P2025', 'Record to update not found (CourierSettlementException)');
      return mapRow(rows[0], EXCEPTION_FULL);
    });
  }

  /**
   * refreshInvoiceState(): invoice state + open counts + pre-finalize
   * state update, one tx. Activity record stays a separate service
   * call exactly as Prisma (after the update).
   */
  async refreshInvoiceState(tenantId: string, invoiceId: string) {
    return this.write(tenantId, async (tx) => {
      const found = await tx.query(
        `SELECT i.state::text AS state FROM "CourierSettlementInvoice" i ` +
          `WHERE i.tenant_id = $1 AND i.id = $2 LIMIT 1`,
        [tenantId, invoiceId],
      );
      if (found.length === 0) return { kind: 'missing' as const };
      const state = found[0].state as string;
      const pre = [
        'UPLOADED', 'ANALYZED', 'MAPPING_REQUIRED', 'IMPORTING',
        'READY_FOR_REVIEW', 'REVIEW_REQUIRED', 'ISSUE_FOUND',
      ];
      if (!pre.includes(state)) return { kind: 'missing' as const };
      const counts = await tx.query(
        `SELECT count(*) FILTER (WHERE severity = 'red')::text AS red, ` +
          `count(*) FILTER (WHERE severity = 'yellow')::text AS yellow ` +
          `FROM "CourierSettlementException" WHERE tenant_id = $1 ` +
          `AND "invoiceId" = $2 AND status = 'open'`,
        [tenantId, invoiceId],
      );
      const red = Number(counts[0].red);
      const yellow = Number(counts[0].yellow);
      const next = red > 0 ? 'ISSUE_FOUND' : yellow > 0 ? 'REVIEW_REQUIRED' : 'READY_FOR_REVIEW';
      if (next === state) return { kind: 'unchanged' as const, state };
      const rows = await tx.query(
        `UPDATE "CourierSettlementInvoice" SET ` +
          `state = $3::"CourierSettlementInvoiceState", ` +
          `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2 ` +
          `RETURNING id`,
        [tenantId, invoiceId, next],
      );
      if (rows.length === 0) throw codedError('P2025', 'Record to update not found (CourierSettlementInvoice)');
      return { kind: 'changed' as const, from: state, to: next };
    });
  }

  /** activity.record(): create; dedupe unique -> null (P2002 parity). */
  async recordActivity(
    tenantId: string,
    input: {
      invoiceId: string; action: string; actor?: string | null;
      detail?: Record<string, unknown>; dedupeKey?: string | null;
    },
  ) {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `INSERT INTO "CourierSettlementActivity" (tenant_id, id, ` +
            `"invoiceId", action, actor, timestamp, detail, "dedupeKey") ` +
            `VALUES ($1, $2, $3, $4::"CourierSettlementActivityAction", ` +
            `$5, ${NOW_UTC}, $6::jsonb, $7) ` +
            `RETURNING ${ret('CourierSettlementActivity', ACTIVITY)}`,
          [
            tenantId, randomUUID(), input.invoiceId, input.action,
            input.actor ?? null, JSON.stringify(input.detail ?? {}),
            input.dedupeKey ?? null,
          ],
        );
        return mapRow(rows[0], ACTIVITY);
      } catch (err) {
        if ((err as { code?: string })?.code === '23505') return null;
        rethrowMapped(err);
      }
    });
  }

  /**
   * manualMatch(): row + order + dispatches + row match update +
   * NO_MATCH deleteMany + final row, one tx. Match fields only —
   * no declared/effective money column. credentialSetId is an id
   * only, never a secret column. Activity/refresh stay separate
   * service calls in Prisma order.
   */
  async manualMatchRow(
    tenantId: string, rowId: string, orderId: string,
    reason: string | undefined, actor?: string | null,
  ) {
    return this.write(tenantId, async (tx) => {
      const rowRows = await tx.query(
        `SELECT ${cols('r', SETTLEMENT_ROW)} FROM "CourierSettlementRow" r ` +
          `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
        [tenantId, rowId],
      );
      if (rowRows.length === 0) throw new NotFoundException('Row not found');
      const row = mapRow(rowRows[0], SETTLEMENT_ROW);
      const orderRows = await tx.query(
        `SELECT o.id AS id, o."displayId" AS "displayId" FROM "Order" o ` +
          `WHERE o.tenant_id = $1 AND o.id = $2 LIMIT 1`,
        [tenantId, orderId],
      );
      if (orderRows.length === 0) throw new NotFoundException('Order not found');
      const order = orderRows[0];
      const dispatches = await tx.query(
        `SELECT d.id AS id, d."consignmentId" AS "consignmentId", ` +
          `d."credentialSetId" AS "credentialSetId" FROM "Dispatch" d ` +
          `WHERE d.tenant_id = $1 AND d."orderId" = $2 ORDER BY d.id ASC`,
        [tenantId, orderId],
      );
      const pinned = row.consignmentId
        ? dispatches.filter((d) => d.consignmentId === row.consignmentId)
        : dispatches;
      const accountIds = new Set(
        pinned.map((d) => d.credentialSetId as string | null).filter((v): v is string => !!v),
      );
      const credentialSetId = accountIds.size === 1 ? [...accountIds][0] : null;
      const dispatchId = pinned.length === 1 ? (pinned[0].id as string) : row.dispatchId;
      try {
        const updated = await tx.query(
          `UPDATE "CourierSettlementRow" SET "orderId" = $3, ` +
            `"dispatchId" = $4, "credentialSetId" = $5, ` +
            `"matchMethod" = 'MANUAL', "matchedAt" = ${NOW_UTC}, ` +
            `"matchContext" = $6::jsonb, "updatedAt" = ${NOW_UTC} ` +
            `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
          [
            tenantId, rowId, orderId, dispatchId, credentialSetId,
            JSON.stringify({
              manualBy: actor ?? null, reason: reason ?? null,
              orderDisplayId: order.displayId,
            }),
          ],
        );
        if (updated.length === 0) throw codedError('P2025', 'Record to update not found (CourierSettlementRow)');
        await tx.query(
          `DELETE FROM "CourierSettlementException" WHERE tenant_id = $1 ` +
            `AND "rowId" = $2 AND "ruleId" = 'NO_MATCH' ` +
            `AND status <> 'acknowledged'`,
          [tenantId, rowId],
        );
      } catch (err) {
        rethrowMapped(err);
      }
      const finalRows = await tx.query(
        `SELECT ${cols('r', SETTLEMENT_ROW)} FROM "CourierSettlementRow" r ` +
          `WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
        [tenantId, rowId],
      );
      return {
        row: finalRows[0] ? mapRow(finalRows[0], SETTLEMENT_ROW) : null,
        invoiceId: row.invoiceId as string,
        rowNumber: row.rowNumber as number,
      };
    });
  }

  /** rematchRow() reads: row + invoice provider + match indexes. */
  async rematchPrepare(tenantId: string, rowId: string) {
    return this.read(tenantId, async (tx) => {
      const rowRows = await tx.query(
        `SELECT ${cols('r', SETTLEMENT_ROW)}, i.provider AS "invoice__provider" ` +
          `FROM "CourierSettlementRow" r ` +
          `JOIN "CourierSettlementInvoice" i ON i.id = r."invoiceId" ` +
          `AND i.tenant_id = $1 WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
        [tenantId, rowId],
      );
      if (rowRows.length === 0) return null;
      const row = mapRow(rowRows[0], SETTLEMENT_ROW);
      row.invoice = { provider: rowRows[0]['invoice__provider'] ?? null };
      const normalized = (row.normalized ?? {}) as Record<string, unknown>;
      const str = (v: unknown): string | null => {
        if (v === null || v === undefined) return null;
        const s = String(v).trim();
        return s === '' ? null : s;
      };
      const consignmentIds = [row.consignmentId, str(normalized.consignmentId)].filter(Boolean) as string[];
      const displayIds = [str(normalized.displayId)].filter(Boolean) as string[];
      const trackingCodes = [str(normalized.trackingCode)].filter(Boolean) as string[];
      const dispatchByConsignment = new Map<string, { id: string; orderId: string | null; credentialSetId: string | null }>();
      const dispatchByTracking = new Map<string, { id: string; orderId: string | null; credentialSetId: string | null }>();
      const orderByDisplayId = new Map<string, { id: string }>();
      const orderByConsignment = new Map<string, { id: string }>();
      const orderByTracking = new Map<string, { id: string }>();
      // norm() mirror (matcher.ts): trim + slice(0,100) + lowercase.
      const normKey = (v: string) => String(v).trim().slice(0, 100).toLowerCase();
      if (consignmentIds.length || trackingCodes.length) {
        const dispatches = await tx.query(
          `SELECT d.id AS id, d."orderId" AS "orderId", ` +
            `d."consignmentId" AS "consignmentId", ` +
            `d."trackingCode" AS "trackingCode", ` +
            `d."credentialSetId" AS "credentialSetId" FROM "Dispatch" d ` +
            `WHERE d.tenant_id = $1 AND (d."consignmentId" = ANY($2::text[]) ` +
            `OR d."trackingCode" = ANY($3::text[])) ORDER BY d.id ASC`,
          [tenantId, consignmentIds, trackingCodes],
        );
        for (const d of dispatches) {
          if (!d.orderId) continue;
          const ref = {
            id: d.id as string, orderId: d.orderId as string | null,
            credentialSetId: d.credentialSetId as string | null,
          };
          if (d.consignmentId) dispatchByConsignment.set(normKey(d.consignmentId as string), ref);
          if (d.trackingCode) dispatchByTracking.set(normKey(d.trackingCode as string), ref);
        }
      }
      if (displayIds.length || consignmentIds.length || trackingCodes.length) {
        const orders = await tx.query(
          `SELECT o.id AS id, o."displayId" AS "displayId", ` +
            `o."courierConsignmentId" AS "courierConsignmentId", ` +
            `o."courierTrackingCode" AS "courierTrackingCode" FROM "Order" o ` +
            `WHERE o.tenant_id = $1 AND (o."displayId" = ANY($2::text[]) ` +
            `OR o."courierConsignmentId" = ANY($3::text[]) ` +
            `OR o."courierTrackingCode" = ANY($4::text[])) ORDER BY o.id ASC`,
          [tenantId, displayIds, consignmentIds, trackingCodes],
        );
        for (const o of orders) {
          if (o.displayId) orderByDisplayId.set(normKey(o.displayId as string), { id: o.id as string });
          if (o.courierConsignmentId) orderByConsignment.set(normKey(o.courierConsignmentId as string), { id: o.id as string });
          if (o.courierTrackingCode) orderByTracking.set(normKey(o.courierTrackingCode as string), { id: o.id as string });
        }
      }
      return {
        row,
        indexes: {
          dispatchByConsignment, dispatchByTracking,
          orderByDisplayId, orderByExternalId: new Map(),
          orderByConsignment, orderByTracking,
        },
      };
    });
  }

  /** rematchRow() row match update (match fields only). */
  async rematchApply(
    tenantId: string, rowId: string,
    data: {
      matchMethod: string; matchContext: unknown;
      orderId: string | null; dispatchId: string | null;
      credentialSetId: string | null; matchedAt: Date | null;
    },
  ): Promise<void> {
    return this.write(tenantId, async (tx) => {
      try {
        const rows = await tx.query(
          `UPDATE "CourierSettlementRow" SET "matchMethod" = $3, ` +
            `"matchContext" = $4::jsonb, "orderId" = $5, ` +
            `"dispatchId" = $6, "credentialSetId" = $7, ` +
            `"matchedAt" = $8::timestamp, "updatedAt" = ${NOW_UTC} ` +
            `WHERE tenant_id = $1 AND id = $2 RETURNING id`,
          [
            tenantId, rowId, data.matchMethod,
            JSON.stringify(data.matchContext ?? null), data.orderId,
            data.dispatchId, data.credentialSetId,
            data.matchedAt ? wall(data.matchedAt) : null,
          ],
        );
        if (rows.length === 0) throw codedError('P2025', 'Record to update not found (CourierSettlementRow)');
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  /** revalidateRow() read: full row + invoice provider, or null. */
  async revalidateRowData(tenantId: string, rowId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${cols('r', SETTLEMENT_ROW)}, i.provider AS "invoice__provider" ` +
          `FROM "CourierSettlementRow" r ` +
          `JOIN "CourierSettlementInvoice" i ON i.id = r."invoiceId" ` +
          `AND i.tenant_id = $1 WHERE r.tenant_id = $1 AND r.id = $2 LIMIT 1`,
        [tenantId, rowId],
      );
      if (rows.length === 0) return null;
      const row = mapRow(rows[0], SETTLEMENT_ROW);
      row.invoice = { provider: rows[0]['invoice__provider'] ?? null };
      return row;
    });
  }

  /**
   * approveFinanceRule() write closure: existing + archive version
   * + bump, or create, one tx. Validation + courier-enabled
   * credentials probe stay in the service on Prisma (pinned).
   */
  async approveFinanceRuleWrite(
    tenantId: string,
    input: { courier: string; format?: string },
    data: {
      netRule: string; chargeComponents: unknown;
      identifierOrder: unknown; residualThreshold: number;
      tolerance: number; note: string | null; approvedById: string | null;
      approvedAt: Date;
    },
  ) {
    return this.write(tenantId, async (tx) => {
      const params: unknown[] = [tenantId, input.courier];
      let formatSql: string;
      if (input.format == null) {
        formatSql = 'r.format IS NULL';
      } else {
        params.push(input.format);
        formatSql = 'r.format = $3';
      }
      const existingRows = await tx.query(
        `SELECT ${cols('r', FINANCE_RULE)} FROM "CourierSettlementFinanceRule" r ` +
          `WHERE r.tenant_id = $1 AND r.courier = $2 AND ${formatSql} ` +
          `ORDER BY r.id ASC LIMIT 1`,
        params,
      );
      const existing = existingRows[0] ? mapRow(existingRows[0], FINANCE_RULE) : null;
      try {
        if (existing) {
          await tx.query(
            `INSERT INTO "CourierSettlementFinanceRuleVersion" (tenant_id, id, ` +
              `"ruleId", version, snapshot, "approvedById", "approvedAt", ` +
              `"createdAt") VALUES ($1, $2, $3, $4, $5::jsonb, $6, ` +
              `$7::timestamp, ${NOW_UTC})`,
            [
              tenantId, randomUUID(), existing.id, existing.version,
              JSON.stringify({
                courier: existing.courier, format: existing.format,
                netRule: existing.netRule,
                chargeComponents: existing.chargeComponents ?? [],
                residualThreshold: Number(existing.residualThreshold ?? 0),
                tolerance: Number(existing.tolerance ?? 0),
                identifierOrder: existing.identifierOrder ?? [],
                note: existing.note,
              }),
              existing.approvedById,
              existing.approvedAt ? wall(existing.approvedAt as Date) : null,
            ],
          );
          const rows = await tx.query(
            `UPDATE "CourierSettlementFinanceRule" SET "netRule" = $3, ` +
              `"chargeComponents" = $4::jsonb, "identifierOrder" = $5::jsonb, ` +
              `"residualThreshold" = $6, tolerance = $7, note = $8, ` +
              `approved = true, "approvedById" = $9, ` +
              `"approvedAt" = $10::timestamp, version = version + 1, ` +
              `"updatedAt" = ${NOW_UTC} WHERE tenant_id = $1 AND id = $2 ` +
              `RETURNING ${ret('CourierSettlementFinanceRule', FINANCE_RULE)}`,
            [
              tenantId, existing.id, data.netRule,
              JSON.stringify(data.chargeComponents ?? []),
              JSON.stringify(data.identifierOrder ?? []),
              String(data.residualThreshold), String(data.tolerance),
              data.note, data.approvedById, wall(data.approvedAt),
            ],
          );
          if (rows.length === 0) throw codedError('P2025', 'Record to update not found (CourierSettlementFinanceRule)');
          return mapRow(rows[0], FINANCE_RULE);
        }
        const rows = await tx.query(
          `INSERT INTO "CourierSettlementFinanceRule" (tenant_id, id, courier, ` +
            `format, "netRule", "chargeComponents", "residualThreshold", ` +
            `tolerance, "identifierOrder", "isPrecedence", version, note, ` +
            `approved, "approvedById", "approvedAt", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, 0, 1, ` +
            `$10, true, $11, $12::timestamp, ${NOW_UTC}, ${NOW_UTC}) ` +
            `RETURNING ${ret('CourierSettlementFinanceRule', FINANCE_RULE)}`,
          [
            tenantId, randomUUID(), input.courier, input.format ?? null,
            data.netRule, JSON.stringify(data.chargeComponents ?? []),
            String(data.residualThreshold), String(data.tolerance),
            JSON.stringify(data.identifierOrder ?? []), data.note,
            data.approvedById, wall(data.approvedAt),
          ],
        );
        return mapRow(rows[0], FINANCE_RULE);
      } catch (err) {
        rethrowMapped(err);
      }
    });
  }

  // ── Packet36-A residue ─────────────────────────────────────
  /** settings raw(): exact-key SystemSetting value, never logged. */
  async settingValue(tenantId: string, key: string): Promise<string | null> {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT value FROM "SystemSetting" ` +
          `WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
        [tenantId, key],
      );
      return (rows[0]?.value as string | undefined) ?? null;
    });
  }

  /** settings cashAccountId(): configured account by id, full row. */
  async accountById(tenantId: string, id: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT ${cols('a', ACCOUNT)} FROM "Account" a ` +
          `WHERE a.tenant_id = $1 AND a.id = $2 LIMIT 1`,
        [tenantId, id],
      );
      return rows[0] ? mapRow(rows[0], ACCOUNT) : null;
    });
  }

  /**
   * settings ensureAccount(): find-by-code + lazy create in ONE
   * write tx. Race hardening pinned: ON CONFLICT (tenant_id, code)
   * DO NOTHING + re-select adopts the winner (Prisma path could
   * P2002 on a concurrent first use); never remaps an existing row.
   */
  async ensureAccount(
    tenantId: string,
    code: string,
    name: string,
    type: string,
  ): Promise<{ account: any; created: boolean }> {
    return this.write(tenantId, async (tx) => {
      const existingRows = await tx.query(
        `SELECT ${cols('a', ACCOUNT)} FROM "Account" a ` +
          `WHERE a.tenant_id = $1 AND a.code = $2 LIMIT 1`,
        [tenantId, code],
      );
      if (existingRows[0]) {
        return { account: mapRow(existingRows[0], ACCOUNT), created: false };
      }
      try {
        const rows = await tx.query(
          `INSERT INTO "Account" (tenant_id, id, code, name, type, ` +
            `"isGroup", "createdAt", "updatedAt") ` +
            `VALUES ($1, $2, $3, $4, $5::"AccountType", false, ` +
            `${NOW_UTC}, ${NOW_UTC}) ` +
            `ON CONFLICT (tenant_id, code) DO NOTHING ` +
            `RETURNING ${ret('Account', ACCOUNT)}`,
          [tenantId, randomUUID(), code, name, type],
        );
        if (rows[0]) return { account: mapRow(rows[0], ACCOUNT), created: true };
      } catch (err) {
        rethrowMapped(err);
      }
      const winnerRows = await tx.query(
        `SELECT ${cols('a', ACCOUNT)} FROM "Account" a ` +
          `WHERE a.tenant_id = $1 AND a.code = $2 LIMIT 1`,
        [tenantId, code],
      );
      if (!winnerRows[0]) {
        throw codedError('P2025', 'Record to update not found (Account)');
      }
      return { account: mapRow(winnerRows[0], ACCOUNT), created: false };
    });
  }

  /**
   * cost-projection project(): standalone read only. Charges
   * ::text -> Prisma.Decimal exact; the service's num()/pure
   * projectOrderCost shaping is shared verbatim on both paths
   * (writeBack/writeBackMany caller-tx legs untouched).
   */
  async costProjectionRows(tenantId: string, orderId: string) {
    return this.read(tenantId, async (tx) => {
      const rows = await tx.query(
        `SELECT i.state::text AS "invoiceState", ` +
          `r."rowClass"::text AS "rowClass", r."orderId", ` +
          `r."supersededByRowId", ` +
          `r."effectiveCharges"::text AS "effectiveCharges", ` +
          `r."declaredCharges"::text AS "declaredCharges" ` +
          `FROM "CourierSettlementRow" r ` +
          `JOIN "CourierSettlementInvoice" i ON i.id = r."invoiceId" ` +
          `AND i.tenant_id = $1 ` +
          `WHERE r.tenant_id = $1 AND r."orderId" = $2 ` +
          `ORDER BY r.id ASC`,
        [tenantId, orderId],
      );
      return rows.map((r) => ({
        invoiceState: r.invoiceState as string,
        rowClass: r.rowClass as string,
        orderId: r.orderId as string | null,
        supersededByRowId: r.supersededByRowId as string | null,
        effectiveCharges: decOrNull(r.effectiveCharges),
        declaredCharges: decOrNull(r.declaredCharges),
      }));
    });
  }

}

/**
 * Dual-path selection shared by the courier-settlement read
 * services: 'courier-settlement.reads' via DRIZZLE_CLOSURES /
 * DRIZZLE_CLOSURE_COURIER_SETTLEMENT_READS (+ cohort), gated by
 * DRIZZLE_DATABASE_ENABLED. Anything else is Prisma; enabled but
 * unwired throws rather than silently serving Prisma.
 */
export function courierSettlementDrizzleRead(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: CourierSettlementDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('courier-settlement.reads', tenantId)) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "courier-settlement.reads" is enabled but ' +
        'DatabaseService is not wired into CourierSettlementModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new CourierSettlementDrizzleRepository(database),
    tenantId: requireTenantId(),
  };
}

/**
 * Packet19-D writes selection: 'courier-settlement.writes'
 * (proposed closure, flag OFF until coordinator registers it +
 * env companions; ClosureKey cast goes away then). Same
 * fail-to-Prisma / enabled-but-unwired-throws contract as reads.
 */
export function courierSettlementDrizzleWrite(
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: CourierSettlementDrizzleRepository; tenantId: string } | null {
  const tenantId = getTenantContext()?.tenantId;
  if (!flags?.isClosureEnabled('courier-settlement.writes' as ClosureKey, tenantId)) {
    return null;
  }
  if (!database) {
    throw new Error(
      'Closure "courier-settlement.writes" is enabled but ' +
        'DatabaseService is not wired into CourierSettlementModule; ' +
        'refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new CourierSettlementDrizzleRepository(database),
    tenantId: requireTenantId(),
  };
}

/**
 * Packet36-A residue selection (proposed keys, flag OFF until
 * coordinator registers them + env companions; ClosureKey casts
 * go away then). Context-less callers stay Prisma (packet32-E /
 * packet34-A pattern); enabled-but-unwired throws.
 */
function courierSettlementDrizzlePacket36(
  key: string,
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
): { repository: CourierSettlementDrizzleRepository; tenantId: string } | null {
  if (!flags) return null;
  const tenantId = getTenantContext()?.tenantId;
  if (!tenantId) return null;
  if (!flags.isClosureEnabled(key as ClosureKey, tenantId)) return null;
  if (!database) {
    throw new Error(
      `Closure "${key}" is enabled but DatabaseService is not wired ` +
        'into CourierSettlementModule; refusing to silently fall back to Prisma',
    );
  }
  return {
    repository: new CourierSettlementDrizzleRepository(database),
    tenantId,
  };
}

export const courierSettlementDrizzleSettings = (
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
) => courierSettlementDrizzlePacket36('courier-settlement.settings', database, flags);

export const courierSettlementDrizzleCostProject = (
  database: DatabaseService | undefined,
  flags: ClosureFlagsService | undefined,
) =>
  courierSettlementDrizzlePacket36(
    'courier-settlement.cost-project',
    database,
    flags,
  );
