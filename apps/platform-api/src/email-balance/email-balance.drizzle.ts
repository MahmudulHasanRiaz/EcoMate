import { Prisma } from "../generated/prisma/client";
import type { PlatformTx } from "../database";

/**
 * Drizzle/SQL-first read path for the email balance DISPLAY reads
 * (email-balance.reads closure, platform P3-E; follows the
 * blog.reads pattern). Pure functions on a PlatformTx the caller
 * minted via withPlatform — this file opens no pool, holds no flag
 * logic, and never falls back to Prisma on error (flag-off is the
 * rollback; EmailBalanceService wires the dual-path selection).
 * Parameterized pure SQL only ($1 placeholders,
 * Rust/SQLx-shareable); no raw-SQL escape hatch, no bare pool.
 *
 * SCOPE — display/console reads ONLY, whose result cannot change
 * money behaviour: console balance view (lots/ledger/recent
 * top-ups/spendable display aggregate), tenant-admin internal
 * balance summary, operator top-up history, console overview
 * widget. PINNED on Prisma (never converted here): every write
 * and every money/balance mutation pre-read (consume FEFO drain +
 * idempotency probe, creditTopUp claim, adjust, grant, refund,
 * expire/warn/reconcile job scans), debit/credit decision reads
 * (relay tenant-status + saas_smtp kill-switch setting row,
 * countSendsInWindow — the authoritative billing counter), the
 * getBalance account upsert (a write: ensure-account), and the
 * public spendableBalance() method itself (relay/consume return
 * paths keep the Prisma aggregate; only the display copies below
 * convert). Gateway/SMTP secrets are never selected.
 *
 * Shape contract: exact Prisma select/include shapes of the reads
 * replaced. amountBDT is Decimal(12,2): selected ::text and
 * rebuilt as Prisma.Decimal, byte-identical value/JSON to Prisma.
 * Dates are timestamp(3) wall-time = UTC: selected
 * AT TIME ZONE 'UTC', mapped to Date; expiry comparisons bind
 * ISO text with the Z stripped (wall-time to wall-time, blog
 * convention). rateSnapshot Json arrives parsed; JSON text is
 * also accepted. No search filter exists in this module, so no
 * ILIKE surface. Enum columns are cast ::text.
 *
 * Deliberate divergences (ordering only where Prisma left it
 * unspecified): id tiebreakers appended to lots
 * (expiresAt, createdAt, id — NULL expiresAt first, as Prisma),
 * ledger/top-ups (createdAt DESC, id DESC), overview low accounts
 * (balanceCached, tenantId) and expiring lots (expiresAt, id).
 * Multi-query reads run on the SAME tx handle (one read-only
 * snapshot); the caller owns tx minting/commit.
 */

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(" ", "T")}Z` : text);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

function toJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Wall-time text for timestamp(3) comparisons (see header). */
function wallTime(date: Date): string {
  return date.toISOString().replace("Z", "");
}

export interface EmailTenantHeader {
  id: string;
  name: string;
  slug: string;
  status: string;
}

/** Console balance-view tenant header (existence + display). */
export async function emailTenantHeader(
  tx: PlatformTx,
  tenantId: string,
): Promise<EmailTenantHeader | null> {
  const rows = await tx.query(
    `SELECT id, name, slug, status::text AS status FROM "Tenant" ` +
      `WHERE id = $1 LIMIT 1`,
    [tenantId],
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    id: row.id as string,
    name: row.name as string,
    slug: row.slug as string,
    status: row.status as string,
  };
}

/** Internal balance tenant probe (exact Prisma select shape). */
export async function emailInternalTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ id: string; currentPeriodEnd: Date | null } | null> {
  const rows = await tx.query(
    `SELECT id, ("currentPeriodEnd" AT TIME ZONE 'UTC') AS "currentPeriodEnd" ` +
      `FROM "Tenant" WHERE id = $1 LIMIT 1`,
    [tenantId],
  );
  if (rows.length === 0) return null;
  return {
    id: rows[0].id as string,
    currentPeriodEnd: toDateOrNull(rows[0].currentPeriodEnd),
  };
}

/**
 * Display spendable aggregate: Σ remaining over unexpired lots.
 * Display copy only — the decision paths keep Prisma (see header).
 */
async function spendableDisplay(
  tx: PlatformTx,
  tenantId: string,
  now: Date,
): Promise<number> {
  const rows = await tx.query<{ total: string }>(
    `SELECT COALESCE(SUM("emailsRemaining"), 0)::text AS total ` +
      `FROM "EmailBalanceLot" WHERE "tenantId" = $1 ` +
      `AND "emailsRemaining" > 0 ` +
      `AND ("expiresAt" IS NULL OR "expiresAt" > $2)`,
    [tenantId, wallTime(now)],
  );
  return Number(rows[0]?.total ?? 0);
}

export interface EmailLotDisplayRow {
  id: string;
  source: string;
  emailsTotal: number;
  emailsRemaining: number;
  expiresAt: Date | null;
  createdAt: Date;
}

export interface EmailLedgerDisplayRow {
  id: string;
  kind: string;
  delta: number;
  balanceAfter: number;
  reference: string | null;
  note: string | null;
  createdAt: Date;
}

export interface EmailRecentTopUpRow {
  id: string;
  invoiceId: string;
  emailsGranted: number;
  status: string;
  createdAt: Date;
  paidAt: Date | null;
}

/**
 * Console balance view data (one tx): spendable display aggregate,
 * first 50 lots, ledger page + total, recent 5 top-ups (no amount —
 * counts only, as Prisma). The account upsert stays Prisma.
 */
export async function emailBalanceView(
  tx: PlatformTx,
  tenantId: string,
  query: { page: number; limit: number; now: Date },
): Promise<{
  balance: number;
  lots: EmailLotDisplayRow[];
  ledger: EmailLedgerDisplayRow[];
  ledgerTotal: number;
  topUps: EmailRecentTopUpRow[];
}> {
  const balance = await spendableDisplay(tx, tenantId, query.now);
  const lotRows = await tx.query(
    `SELECT id, source::text AS source, "emailsTotal", "emailsRemaining", ` +
      `("expiresAt" AT TIME ZONE 'UTC') AS "expiresAt", ` +
      `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
      `FROM "EmailBalanceLot" WHERE "tenantId" = $1 ` +
      `ORDER BY "expiresAt" ASC NULLS FIRST, "createdAt" ASC, id ASC ` +
      `LIMIT 50`,
    [tenantId],
  );
  const ledgerRows = await tx.query(
    `SELECT id, kind::text AS kind, delta, "balanceAfter", reference, note, ` +
      `("createdAt" AT TIME ZONE 'UTC') AS "createdAt" ` +
      `FROM "EmailBalanceLedger" WHERE "tenantId" = $1 ` +
      `ORDER BY "createdAt" DESC, id DESC LIMIT $2 OFFSET $3`,
    [tenantId, query.limit, (query.page - 1) * query.limit],
  );
  const countRows = await tx.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM "EmailBalanceLedger" ` +
      `WHERE "tenantId" = $1`,
    [tenantId],
  );
  const topUpRows = await tx.query(
    `SELECT id, "invoiceId", "emailsGranted", status::text AS status, ` +
      `("createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
      `("paidAt" AT TIME ZONE 'UTC') AS "paidAt" ` +
      `FROM "EmailTopUp" WHERE "tenantId" = $1 ` +
      `ORDER BY "createdAt" DESC, id DESC LIMIT 5`,
    [tenantId],
  );
  return {
    balance,
    lots: lotRows.map((row) => ({
      id: row.id as string,
      source: row.source as string,
      emailsTotal: row.emailsTotal as number,
      emailsRemaining: row.emailsRemaining as number,
      expiresAt: toDateOrNull(row.expiresAt),
      createdAt: toDate(row.createdAt),
    })),
    ledger: ledgerRows.map((row) => ({
      id: row.id as string,
      kind: row.kind as string,
      delta: row.delta as number,
      balanceAfter: row.balanceAfter as number,
      reference: row.reference as string | null,
      note: row.note as string | null,
      createdAt: toDate(row.createdAt),
    })),
    ledgerTotal: Number(countRows[0]?.total ?? 0),
    topUps: topUpRows.map((row) => ({
      id: row.id as string,
      invoiceId: row.invoiceId as string,
      emailsGranted: row.emailsGranted as number,
      status: row.status as string,
      createdAt: toDate(row.createdAt),
      paidAt: toDateOrNull(row.paidAt),
    })),
  };
}

/** Tenant-admin internal summary data: balance + expiring lots. */
export async function emailInternalBalanceData(
  tx: PlatformTx,
  tenantId: string,
  now: Date,
  warnHorizon: Date,
): Promise<{
  balance: number;
  expiring: Array<{
    id: string;
    emailsRemaining: number;
    expiresAt: Date | null;
  }>;
}> {
  const balance = await spendableDisplay(tx, tenantId, now);
  const rows = await tx.query(
    `SELECT id, "emailsRemaining", ` +
      `("expiresAt" AT TIME ZONE 'UTC') AS "expiresAt" ` +
      `FROM "EmailBalanceLot" WHERE "tenantId" = $1 ` +
      `AND "emailsRemaining" > 0 AND "expiresAt" > $2 AND "expiresAt" <= $3 ` +
      `ORDER BY "expiresAt" ASC, id ASC`,
    [tenantId, wallTime(now), wallTime(warnHorizon)],
  );
  return {
    balance,
    expiring: rows.map((row) => ({
      id: row.id as string,
      emailsRemaining: row.emailsRemaining as number,
      expiresAt: toDateOrNull(row.expiresAt),
    })),
  };
}

export interface EmailTopUpHistoryRow {
  id: string;
  tenantId: string;
  invoiceId: string;
  amountBDT: Prisma.Decimal;
  emailsGranted: number;
  rateSnapshot: unknown;
  status: string;
  createdAt: Date;
  paidAt: Date | null;
  invoice: { id: string; number: string; status: string };
}

/**
 * Operator top-up history page + total (one tx): full EmailTopUp
 * row (money labelled as payment amount, console only) + invoice
 * select, exact Prisma include shape and key order.
 */
export async function emailTopUpHistory(
  tx: PlatformTx,
  tenantId: string,
  query: { status?: string; page: number; limit: number },
): Promise<{ data: EmailTopUpHistoryRow[]; total: number }> {
  const params: unknown[] = [tenantId];
  let statusSql = "";
  if (query.status) {
    params.push(query.status);
    statusSql = ` AND t.status = $${params.length}::"EmailTopUpStatus"`;
  }
  const rows = await tx.query(
    `SELECT t.id, t."tenantId", t."invoiceId", ` +
      `t."amountBDT"::text AS "amountBDT", t."emailsGranted", ` +
      `t."rateSnapshot", t.status::text AS status, ` +
      `(t."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
      `(t."paidAt" AT TIME ZONE 'UTC') AS "paidAt", ` +
      `i.id AS "invoice_id", i.number AS "invoice_number", ` +
      `i.status::text AS "invoice_status" ` +
      `FROM "EmailTopUp" t JOIN "Invoice" i ON i.id = t."invoiceId" ` +
      `WHERE t."tenantId" = $1${statusSql} ` +
      `ORDER BY t."createdAt" DESC, t.id DESC ` +
      `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, query.limit, (query.page - 1) * query.limit],
  );
  const countRows = await tx.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM "EmailTopUp" t ` +
      `WHERE t."tenantId" = $1${statusSql}`,
    params,
  );
  return {
    data: rows.map((row) => ({
      id: row.id as string,
      tenantId: row.tenantId as string,
      invoiceId: row.invoiceId as string,
      amountBDT: new Prisma.Decimal(String(row.amountBDT)),
      emailsGranted: row.emailsGranted as number,
      rateSnapshot: toJson(row.rateSnapshot),
      status: row.status as string,
      createdAt: toDate(row.createdAt),
      paidAt: toDateOrNull(row.paidAt),
      invoice: {
        id: row.invoice_id as string,
        number: row.invoice_number as string,
        status: row.invoice_status as string,
      },
    })),
    total: Number(countRows[0]?.total ?? 0),
  };
}

export interface EmailOverviewData {
  lowAccounts: Array<{
    tenantId: string;
    balanceCached: number;
    freeGrantClaimed: boolean;
    lowBalanceNotifiedAt: Date | null;
    updatedAt: Date;
    tenant: { id: string; slug: string; name: string; status: string };
  }>;
  expiring: Array<{
    id: string;
    tenantId: string;
    source: string;
    emailsTotal: number;
    emailsRemaining: number;
    expiresAt: Date | null;
    topUpId: string | null;
    createdAt: Date;
    tenant: { id: string; slug: string; name: string };
  }>;
  volume: {
    _count: { id: number };
    _sum: { emailsGranted: number | null; amountBDT: Prisma.Decimal | null };
  };
}

/**
 * Console overview widget data (one tx): low-balance accounts +
 * tenant select, lots expiring within the horizon + tenant select,
 * PAID top-up volume aggregate — exact Prisma include/aggregate
 * shapes (full account/lot rows, as Prisma returns them).
 */
export async function emailOverviewData(
  tx: PlatformTx,
  query: { threshold: number; now: Date; weekOut: Date },
): Promise<EmailOverviewData> {
  const lowRows = await tx.query(
    `SELECT a."tenantId", a."balanceCached", a."freeGrantClaimed", ` +
      `(a."lowBalanceNotifiedAt" AT TIME ZONE 'UTC') AS "lowBalanceNotifiedAt", ` +
      `(a."updatedAt" AT TIME ZONE 'UTC') AS "updatedAt", ` +
      `t.id AS "tenant_id", t.slug AS "tenant_slug", ` +
      `t.name AS "tenant_name", t.status::text AS "tenant_status" ` +
      `FROM "TenantEmailAccount" a JOIN "Tenant" t ON t.id = a."tenantId" ` +
      `WHERE a."balanceCached" <= $1 ` +
      `ORDER BY a."balanceCached" ASC, a."tenantId" ASC LIMIT 50`,
    [query.threshold],
  );
  const expiringRows = await tx.query(
    `SELECT l.id, l."tenantId", l.source::text AS source, ` +
      `l."emailsTotal", l."emailsRemaining", ` +
      `(l."expiresAt" AT TIME ZONE 'UTC') AS "expiresAt", l."topUpId", ` +
      `(l."createdAt" AT TIME ZONE 'UTC') AS "createdAt", ` +
      `t.id AS "tenant_id", t.slug AS "tenant_slug", t.name AS "tenant_name" ` +
      `FROM "EmailBalanceLot" l JOIN "Tenant" t ON t.id = l."tenantId" ` +
      `WHERE l."emailsRemaining" > 0 ` +
      `AND l."expiresAt" > $1 AND l."expiresAt" <= $2 ` +
      `ORDER BY l."expiresAt" ASC, l.id ASC LIMIT 50`,
    [wallTime(query.now), wallTime(query.weekOut)],
  );
  const volumeRows = await tx.query<{
    count: string;
    emailsGranted: string | null;
    amountBDT: string | null;
  }>(
    `SELECT count(id)::text AS count, ` +
      `SUM("emailsGranted")::text AS "emailsGranted", ` +
      `SUM("amountBDT")::text AS "amountBDT" ` +
      `FROM "EmailTopUp" WHERE status = 'PAID'`,
  );
  const volume = volumeRows[0];
  return {
    lowAccounts: lowRows.map((row) => ({
      tenantId: row.tenantId as string,
      balanceCached: row.balanceCached as number,
      freeGrantClaimed: row.freeGrantClaimed as boolean,
      lowBalanceNotifiedAt: toDateOrNull(row.lowBalanceNotifiedAt),
      updatedAt: toDate(row.updatedAt),
      tenant: {
        id: row.tenant_id as string,
        slug: row.tenant_slug as string,
        name: row.tenant_name as string,
        status: row.tenant_status as string,
      },
    })),
    expiring: expiringRows.map((row) => ({
      id: row.id as string,
      tenantId: row.tenantId as string,
      source: row.source as string,
      emailsTotal: row.emailsTotal as number,
      emailsRemaining: row.emailsRemaining as number,
      expiresAt: toDateOrNull(row.expiresAt),
      topUpId: row.topUpId as string | null,
      createdAt: toDate(row.createdAt),
      tenant: {
        id: row.tenant_id as string,
        slug: row.tenant_slug as string,
        name: row.tenant_name as string,
      },
    })),
    volume: {
      _count: { id: Number(volume?.count ?? 0) },
      _sum: {
        emailsGranted:
          volume?.emailsGranted === null || volume?.emailsGranted === undefined
            ? null
            : Number(volume.emailsGranted),
        amountBDT:
          volume?.amountBDT === null || volume?.amountBDT === undefined
            ? null
            : new Prisma.Decimal(String(volume.amountBDT)),
      },
    },
  };
}
