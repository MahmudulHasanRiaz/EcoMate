import { Prisma } from '@prisma/client';
import type { DatabaseService } from '../database/database.service';
import type { ClosureFlagsService } from '../database/flags';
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

const wall = (d: Date) => d.toISOString().replace('Z', '');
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
