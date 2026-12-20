import BigNumber from 'bignumber.js';
import { mintOperatorContext, mintSystemContext, type PlatformDatabaseService, type PlatformRole, type PlatformTx } from '../database';

/**
 * Drizzle/SQL-first READ path for platform billing (closure
 * `billing.reads`, purpose `billing.read` — both registered by the
 * coordinator packet; this file only consumes them). Mirrors the
 * leads pilot (leads.drizzle.ts): pure functions on a PlatformTx the
 * caller minted via withPlatform, parameterized pure SQL only ($1
 * placeholders, Rust/SQLx-shareable), no pool, no flag logic inside
 * the query functions, never falls back to Prisma on error (flag-off
 * is the rollback).
 *
 * Scope: SAFE READS ONLY. Every money write / refund / deposit /
 * proof-approval / coupon-redemption mutation — and every pre-read
 * that feeds one directly (approve/reject/submit proof, review
 * refund/deposit, grant/revoke/enable/disable postpaid, create/
 * update/delete method/coupon/credit-note/invoice, settle/apply-
 * credit/apply-discount/next-invoice-number, quote create/expire) —
 * stays on Prisma, pinned. The reads converted here are the console
 * list/detail/summary surfaces plus read-only decision inputs
 * (isPostpaid, getTrustedStatus rows, validateCoupon rows, invoice
 * balance rows) whose result shape and snapshot semantics are
 * identical on either path; the mutations that consume them are
 * untouched and still claim/guard in their own Prisma transactions.
 *
 * Shape contract: exact Prisma shape of the reads replaced — all
 * scalar columns in Prisma model order, relations last, nested
 * includes reproduced with JOINs (single-row selects) or follow-up
 * queries on the SAME tx (one read-only tx, consistent snapshot;
 * mirrors the Prisma $transaction array form for list+count).
 * Platform schema has no @map/@@map: table/column/enum names are the
 * Prisma names verbatim, camelCase quoted. No secret columns exist
 * on these models and none are selected beyond the Prisma include
 * shape (Tenant is only ever id/name/slug[/ownerEmail] as in Prisma;
 * PaymentMethod accountNumber is part of the console Prisma shape
 * itself, not a credential).
 *
 * Decimal: money columns are Decimal(12,2). They are selected
 * `::text` (exact DB text, never float) and wrapped in
 * BigNumber, so the value, toString() and JSON serialisation
 * are byte-identical to the Prisma path (Decimal('123.40') ->
 * "123.4" in JSON on both paths). Never Number() a money column in
 * SQL; sums that Prisma aggregates (summary collected) stay
 * `sum(...)::text` and the service applies the same Number() it
 * applied to the Prisma Decimal.
 *
 * Dates: DateTime columns are timestamp(3) without time zone, wall
 * time = UTC (Prisma's reading). `(col AT TIME ZONE 'UTC')`
 * reproduces that instant as timestamptz on any session TZ; the
 * mapper normalises to Date even if a driver/fake returns UTC text.
 * Instant comparisons (summary overdue) bind ISO text with the Z
 * stripped, wall-time vs wall-time (leads convention).
 *
 * Deliberate divergences (ordering only where Prisma left it
 * unspecified): every list adds the unique `id` tiebreaker in the
 * same direction as its Prisma orderBy; nested collections Prisma
 * did not order (invoice lines, proof-detail payments/proofs,
 * subscription addOns, invoice-list payment amounts) get a stable
 * deterministic order noted at each function. billingSummary runs
 * its four aggregates in ONE statement (one snapshot) where Prisma
 * ran four parallel queries.
 */

export const BILLING_READS_CLOSURE = 'billing.reads' as const;
export const BILLING_READ_PURPOSE = 'billing.read' as const;

/** Authenticated operator identity for dual-path context minting. */
export interface BillingActor {
  id: string;
  role: string;
}

export interface BillingReadDeps {
  platformDb?: PlatformDatabaseService;
  
}

/**
 * Flag check, fail-to-Prisma: absent deps (direct-construction
 * specs, modules the coordinator has not wired yet) or a registry
 * that does not know `billing.reads` yet both mean Prisma — the
 * snapshot existence guard keeps isEnabled from throwing
 * UnknownClosureError in dev/test before the coordinator registry
 * lands, and is a no-op once it has.
 */
export function billingReadsEnabled(deps: BillingReadDeps): boolean {
  return !!deps.platformDb;
}

/**
 * Run one billing read closure. Console callers pass the
 * guard-authenticated actor (purpose-role table must allow
 * READ_ROLES: SUPERADMIN/BILLING/SUPPORT — coordinator registry);
 * internal/system callers (jobs, ceiling check, tenant-internal
 * surfaces, modules without an operator) mint a system context
 * named for the read. The endpoint RolesGuard stays the primary
 * gate either way. Only call when billingReadsEnabled(deps).
 */
export function withBillingRead<T>(
  deps: BillingReadDeps,
  actor: BillingActor | undefined,
  job: string,
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  const ctx =
    actor?.id && actor?.role
      ? mintOperatorContext({
          operatorId: actor.id,
          role: actor.role as PlatformRole,
          purpose: BILLING_READ_PURPOSE,
          operationClass: 'read',
        })
      : mintSystemContext({
          job: `billing.read:${job}`,
          purpose: BILLING_READ_PURPOSE,
          operationClass: 'read',
        });
  return deps.platformDb!.withPlatform(ctx, fn);
}

// ---------------------------------------------------------------------------
// Column specs + row mapping
// ---------------------------------------------------------------------------

type ColKind = 'value' | 'date' | 'decimal';
export type ColSpec = readonly [name: string, kind?: ColKind];

const d = (name: string): ColSpec => [name, 'date'];
const m = (name: string): ColSpec => [name, 'decimal'];
const v = (name: string): ColSpec => [name];

export function selectCols(
  prefix: string,
  specs: readonly ColSpec[],
  aliasPrefix = '',
): string {
  return specs
    .map(([name, kind]) => {
      const col = `${prefix}"${name}"`;
      const alias = `"${aliasPrefix}${name}"`;
      if (kind === 'date') return `(${col} AT TIME ZONE 'UTC') AS ${alias}`;
      if (kind === 'decimal') return `${col}::text AS ${alias}`;
      return aliasPrefix ? `${col} AS ${alias}` : col;
    })
    .join(', ');
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
    text,
  );
  return new Date(naive ? `${text.replace(' ', 'T')}Z` : text);
}

export function mapRow(
  specs: readonly ColSpec[],
  row: Record<string, unknown>,
  aliasPrefix = '',
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, kind] of specs) {
    const value = row[`${aliasPrefix}${name}`];
    if (value === null || value === undefined) {
      out[name] = null;
    } else if (kind === 'date') {
      out[name] = toDate(value);
    } else if (kind === 'decimal') {
      // Exact DB text -> BigNumber: identical value/JSON to Prisma.
      out[name] = new BigNumber(String(value));
    } else {
      out[name] = value;
    }
  }
  return out;
}

const TENANT_SELECT: readonly ColSpec[] = [v('id'), v('name'), v('slug')];
const TENANT_WITH_EMAIL_SELECT: readonly ColSpec[] = [
  v('id'),
  v('name'),
  v('slug'),
  v('ownerEmail'),
];

export const PAYMENT_PROOF_COLS: readonly ColSpec[] = [
  v('id'), v('invoiceId'), v('tenantId'), v('methodId'), m('amount'),
  v('transactionId'), v('senderNumber'), v('screenshotUrl'), v('note'),
  v('status'), v('reviewedBy'), d('reviewedAt'), v('rejectionReason'),
  d('createdAt'), d('updatedAt'),
];

export const INVOICE_COLS: readonly ColSpec[] = [
  v('id'), v('tenantId'), v('subscriptionId'), v('number'), v('status'),
  m('subtotal'), m('discount'), m('tax'), m('total'), v('currency'),
  d('dueAt'), d('paidAt'), d('periodStart'), d('periodEnd'), v('notes'),
  v('kind'), v('metadata'), d('createdAt'), d('updatedAt'),
];

export const INVOICE_LINE_COLS: readonly ColSpec[] = [
  v('id'), v('invoiceId'), v('description'), v('quantity'),
  m('unitPrice'), m('amount'),
];

export const PAYMENT_METHOD_COLS: readonly ColSpec[] = [
  v('id'), v('type'), v('name'), v('accountName'), v('accountNumber'),
  v('instructions'), v('qrMediaUrl'), v('isActive'), v('visibility'),
  v('sortOrder'), d('createdAt'), d('updatedAt'),
];

const PAYMENT_COLS: readonly ColSpec[] = [
  v('id'), v('invoiceId'), v('tenantId'), v('methodId'), v('proofId'),
  m('amount'), v('currency'), v('reference'), d('receivedAt'),
  v('recordedBy'), d('createdAt'),
];

export const CREDIT_NOTE_COLS: readonly ColSpec[] = [
  v('id'), v('tenantId'), m('amount'), v('currency'), v('reason'),
  v('appliedInvoiceId'), d('createdAt'),
];

export const COUPON_COLS: readonly ColSpec[] = [
  v('id'), v('code'), v('type'), m('value'), v('duration'),
  v('durationMonths'), v('planIds'), v('maxRedemptions'),
  v('redeemedCount'), d('expiresAt'), v('isActive'), d('createdAt'),
  d('updatedAt'),
];

const SUBSCRIPTION_COLS: readonly ColSpec[] = [
  v('id'), v('tenantId'), v('planVersionId'), v('status'), d('startedAt'),
  d('currentPeriodStart'), d('currentPeriodEnd'), d('trialEndsAt'),
  v('cancelAtPeriodEnd'), d('canceledAt'), d('endedAt'),
  v('pendingPlanVersionId'), d('pendingPlanEffectiveAt'),
  v('entitlementsSnapshot'), v('freePeriodsRemaining'), d('createdAt'),
  d('updatedAt'),
];

const PLAN_VERSION_COLS: readonly ColSpec[] = [
  v('id'), v('planId'), v('version'), m('price'), v('currency'),
  v('interval'), v('intervalDays'), v('trialDays'), v('features'),
  v('limits'), v('pricing'), v('graceDays'), d('effectiveFrom'),
  d('archivedAt'), v('isDefault'), d('createdAt'), d('updatedAt'),
];

const ADD_ON_COLS: readonly ColSpec[] = [
  v('id'), v('slug'), v('name'), v('description'), m('price'),
  v('currency'), v('interval'), v('intervalDays'), v('features'),
  v('limits'), v('isActive'), v('isPublic'), v('sortOrder'),
  v('metering'), d('createdAt'), d('updatedAt'),
];

const SUBSCRIPTION_ADD_ON_COLS: readonly ColSpec[] = [
  v('id'), v('subscriptionId'), v('addOnId'), d('startedAt'),
  d('endedAt'), v('trialGranted'), v('quantity'), d('confirmedAt'),
];

export const POSTPAID_GRANT_COLS: readonly ColSpec[] = [
  v('id'), v('tenantId'), v('metric'), v('grantedById'), v('reason'),
  d('revokedAt'), v('revokedById'), m('depositHeldAmount'),
  m('peakMonthlyAmount'), d('createdAt'), d('updatedAt'),
];

export const QUOTE_COLS: readonly ColSpec[] = [
  v('id'), v('tenantId'), v('planId'), v('planVersionId'), v('pricing'),
  v('status'), d('validUntil'), v('note'), v('createdById'), d('sentAt'),
  d('decidedAt'), v('declineReason'), d('createdAt'), d('updatedAt'),
];

export const REFUND_REQUEST_COLS: readonly ColSpec[] = [
  v('id'), v('tenantId'), v('subscriptionId'), v('invoiceId'),
  m('amount'), v('currency'), v('reason'), v('status'),
  v('reviewedById'), v('rejectionReason'), d('decidedAt'),
  d('createdAt'), d('updatedAt'),
];

export const PREPAID_DEPOSIT_COLS: readonly ColSpec[] = [
  v('id'), v('tenantId'), m('amount'), v('currency'), v('methodId'),
  v('transactionId'), v('status'), v('reviewedById'),
  v('rejectionReason'), d('decidedAt'), v('creditNoteId'),
  d('createdAt'), d('updatedAt'),
];

/* eslint-disable @typescript-eslint/no-explicit-any */
export type BillingRow = Record<string, any>;

function joinedSelect(
  row: Record<string, unknown>,
  specs: readonly ColSpec[],
  aliasPrefix: string,
): BillingRow | null {
  if (row[`${aliasPrefix}id`] === null || row[`${aliasPrefix}id`] === undefined) {
    return null;
  }
  return mapRow(specs, row, aliasPrefix);
}

async function countRows(
  tx: PlatformTx,
  fromWhere: string,
  params: unknown[],
): Promise<number> {
  const rows = await tx.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM ${fromWhere}`,
    params,
  );
  return Number(rows[0]?.total ?? 0);
}

/** `$n, $n+1, ...` for an IN list; params are appended by the caller. */
function placeholders(start: number, count: number): string {
  return Array.from({ length: count }, (_, i) => `$${start + i}`).join(', ');
}

function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

interface WhereBuilder {
  params: unknown[];
  bind: (value: unknown) => string;
  where: string[];
  sql: () => string;
}

function whereBuilder(): WhereBuilder {
  const params: unknown[] = [];
  const where: string[] = [];
  return {
    params,
    where,
    bind: (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    },
    sql: () => (where.length > 0 ? `WHERE ${where.join(' AND ')} ` : ''),
  };
}

// ---------------------------------------------------------------------------
// BillingService reads
// ---------------------------------------------------------------------------

/** proofQueue: findMany + count, tenant/invoice/method selects. */
export async function listProofQueue(
  tx: PlatformTx,
  query: { status: string; tenantId?: string; search?: string; skip: number; take: number },
): Promise<{ data: BillingRow[]; total: number }> {
  const w = whereBuilder();
  w.where.push(`p.status = ${w.bind(query.status)}::"PaymentProofStatus"`);
  if (query.tenantId) w.where.push(`p."tenantId" = ${w.bind(query.tenantId)}`);
  if (query.search) {
    const q = w.bind(`%${query.search}%`);
    w.where.push(
      `(p."transactionId" ILIKE ${q} OR t.name ILIKE ${q} OR t.slug ILIKE ${q} OR i.number ILIKE ${q})`,
    );
  }
  const rows = await tx.query(
    `SELECT ${selectCols('p.', PAYMENT_PROOF_COLS)}, ` +
      `${selectCols('t.', TENANT_SELECT, 'tenant_')}, ` +
      `${selectCols('i.', [v('id'), v('number'), v('status'), v('kind'), m('total'), v('currency')], 'invoice_')}, ` +
      `${selectCols('me.', [v('id'), v('type'), v('name')], 'method_')} ` +
      `FROM "PaymentProof" p ` +
      `LEFT JOIN "Tenant" t ON t.id = p."tenantId" ` +
      `LEFT JOIN "Invoice" i ON i.id = p."invoiceId" ` +
      `LEFT JOIN "PaymentMethod" me ON me.id = p."methodId" ` +
      `${w.sql()}ORDER BY p."createdAt" ASC, p.id ASC ` +
      `LIMIT $${w.params.length + 1} OFFSET $${w.params.length + 2}`,
    [...w.params, query.take, query.skip],
  );
  const total = await countRows(tx, `"PaymentProof" p LEFT JOIN "Tenant" t ON t.id = p."tenantId" LEFT JOIN "Invoice" i ON i.id = p."invoiceId" ${w.sql()}`.trimEnd(), w.params);
  return {
    data: rows.map((row) => ({
      ...mapRow(PAYMENT_PROOF_COLS, row),
      tenant: joinedSelect(row, TENANT_SELECT, 'tenant_'),
      invoice: joinedSelect(
        row,
        [v('id'), v('number'), v('status'), v('kind'), m('total'), v('currency')],
        'invoice_',
      ),
      method: joinedSelect(row, [v('id'), v('type'), v('name')], 'method_'),
    })),
    total,
  };
}

async function paymentsWithMethod(
  tx: PlatformTx,
  whereSql: string,
  params: unknown[],
): Promise<BillingRow[]> {
  const rows = await tx.query(
    `SELECT ${selectCols('pay.', PAYMENT_COLS)}, ` +
      `${selectCols('me.', PAYMENT_METHOD_COLS, 'method_')} ` +
      `FROM "Payment" pay ` +
      `LEFT JOIN "PaymentMethod" me ON me.id = pay."methodId" ` +
      `${whereSql}ORDER BY pay."receivedAt" DESC, pay.id DESC`,
    params,
  );
  return rows.map((row) => ({
    ...mapRow(PAYMENT_COLS, row),
    method: joinedSelect(row, PAYMENT_METHOD_COLS, 'method_'),
  }));
}

async function proofsWithMethod(
  tx: PlatformTx,
  whereSql: string,
  params: unknown[],
): Promise<BillingRow[]> {
  const rows = await tx.query(
    `SELECT ${selectCols('p.', PAYMENT_PROOF_COLS)}, ` +
      `${selectCols('me.', PAYMENT_METHOD_COLS, 'method_')} ` +
      `FROM "PaymentProof" p ` +
      `LEFT JOIN "PaymentMethod" me ON me.id = p."methodId" ` +
      `${whereSql}ORDER BY p."createdAt" DESC, p.id DESC`,
    params,
  );
  return rows.map((row) => ({
    ...mapRow(PAYMENT_PROOF_COLS, row),
    method: joinedSelect(row, PAYMENT_METHOD_COLS, 'method_'),
  }));
}

/**
 * proofDetail: proof + tenant select + invoice (full, with its
 * payments/proofs each including full method) + full method +
 * payments. Nested collections Prisma left unordered get
 * receivedAt/createdAt DESC + id DESC.
 */
export async function proofDetail(
  tx: PlatformTx,
  id: string,
): Promise<BillingRow | null> {
  const rows = await tx.query(
    `SELECT ${selectCols('p.', PAYMENT_PROOF_COLS)}, ` +
      `${selectCols('t.', TENANT_SELECT, 'tenant_')}, ` +
      `${selectCols('me.', PAYMENT_METHOD_COLS, 'method_')} ` +
      `FROM "PaymentProof" p ` +
      `LEFT JOIN "Tenant" t ON t.id = p."tenantId" ` +
      `LEFT JOIN "PaymentMethod" me ON me.id = p."methodId" ` +
      `WHERE p.id = $1 LIMIT 1`,
    [id],
  );
  if (rows.length === 0) return null;
  const proof = mapRow(PAYMENT_PROOF_COLS, rows[0]);
  const invoiceRows = await tx.query(
    `SELECT ${selectCols('', INVOICE_COLS)} FROM "Invoice" WHERE id = $1 LIMIT 1`,
    [proof.invoiceId],
  );
  const invoice =
    invoiceRows.length > 0 ? mapRow(INVOICE_COLS, invoiceRows[0]) : null;
  // Sequential on the one tx client (never concurrent queries on it).
  const invoicePayments = await paymentsWithMethod(
    tx,
    'WHERE pay."invoiceId" = $1 ',
    [proof.invoiceId],
  );
  const invoiceProofs = await proofsWithMethod(
    tx,
    'WHERE p."invoiceId" = $1 ',
    [proof.invoiceId],
  );
  const payments = (
    await tx.query(
      `SELECT ${selectCols('', PAYMENT_COLS)} FROM "Payment" ` +
        `WHERE "proofId" = $1 ORDER BY "receivedAt" DESC, id DESC`,
      [id],
    )
  ).map((r) => mapRow(PAYMENT_COLS, r));
  return {
    ...proof,
    tenant: joinedSelect(rows[0], TENANT_SELECT, 'tenant_'),
    invoice: invoice
      ? { ...invoice, payments: invoicePayments, proofs: invoiceProofs }
      : null,
    method: joinedSelect(rows[0], PAYMENT_METHOD_COLS, 'method_'),
    payments,
  };
}

/** invoices: findMany + count, tenant select, payment amounts, _count. */
export async function listInvoices(
  tx: PlatformTx,
  query: {
    status?: string;
    kind?: string;
    tenantId?: string;
    search?: string;
    skip: number;
    take: number;
  },
): Promise<{ data: BillingRow[]; total: number }> {
  const w = whereBuilder();
  if (query.status) {
    w.where.push(`i.status = ${w.bind(query.status)}::"InvoiceStatus"`);
  }
  if (query.kind) {
    w.where.push(`i.kind = ${w.bind(query.kind)}::"InvoiceKind"`);
  }
  if (query.tenantId) w.where.push(`i."tenantId" = ${w.bind(query.tenantId)}`);
  const search = query.search?.trim();
  if (search) {
    w.where.push(`i.number ILIKE ${w.bind(likePattern(search))} ESCAPE '\\'`);
  }
  const rows = await tx.query(
    `SELECT ${selectCols('i.', INVOICE_COLS)}, ` +
      `${selectCols('t.', TENANT_SELECT, 'tenant_')}, ` +
      `(SELECT count(*)::text FROM "InvoiceLine" l WHERE l."invoiceId" = i.id) AS "_count_lines", ` +
      `(SELECT count(*)::text FROM "PaymentProof" p WHERE p."invoiceId" = i.id) AS "_count_proofs" ` +
      `FROM "Invoice" i LEFT JOIN "Tenant" t ON t.id = i."tenantId" ` +
      `${w.sql()}ORDER BY i."createdAt" DESC, i.id DESC ` +
      `LIMIT $${w.params.length + 1} OFFSET $${w.params.length + 2}`,
    [...w.params, query.take, query.skip],
  );
  const total = await countRows(tx, `"Invoice" i ${w.sql()}`.trimEnd(), w.params);
  const ids = rows.map((row) => row.id as string);
  const paymentsByInvoice = new Map<string, BillingRow[]>();
  if (ids.length > 0) {
    const paymentRows = await tx.query(
      `SELECT "invoiceId", amount::text AS amount FROM "Payment" ` +
        `WHERE "invoiceId" IN (${placeholders(1, ids.length)}) ` +
        `ORDER BY "receivedAt" ASC, id ASC`,
      ids,
    );
    for (const row of paymentRows) {
      const list = paymentsByInvoice.get(row.invoiceId as string) ?? [];
      list.push({ amount: new BigNumber(String(row.amount)) });
      paymentsByInvoice.set(row.invoiceId as string, list);
    }
  }
  return {
    data: rows.map((row) => ({
      ...mapRow(INVOICE_COLS, row),
      tenant: joinedSelect(row, TENANT_SELECT, 'tenant_'),
      payments: paymentsByInvoice.get(row.id as string) ?? [],
      _count: {
        lines: Number(row._count_lines ?? 0),
        proofs: Number(row._count_proofs ?? 0),
      },
    })),
    total,
  };
}

/**
 * invoiceDetail: invoice + tenant (with ownerEmail) + lines +
 * payments/proofs (full method, Prisma orderBy kept + id tiebreak)
 * + creditNotes + purchase select. Lines have no createdAt; Prisma
 * left them unordered — id ASC for determinism.
 */
export async function invoiceDetail(
  tx: PlatformTx,
  id: string,
): Promise<BillingRow | null> {
  const rows = await tx.query(
    `SELECT ${selectCols('i.', INVOICE_COLS)}, ` +
      `${selectCols('t.', TENANT_WITH_EMAIL_SELECT, 'tenant_')} ` +
      `FROM "Invoice" i LEFT JOIN "Tenant" t ON t.id = i."tenantId" ` +
      `WHERE i.id = $1 LIMIT 1`,
    [id],
  );
  if (rows.length === 0) return null;
  // Sequential on the one tx client (never concurrent queries on it).
  const lines = (
    await tx.query(
      `SELECT ${selectCols('', INVOICE_LINE_COLS)} FROM "InvoiceLine" ` +
        `WHERE "invoiceId" = $1 ORDER BY id ASC`,
      [id],
    )
  ).map((r) => mapRow(INVOICE_LINE_COLS, r));
  const payments = await paymentsWithMethod(tx, 'WHERE pay."invoiceId" = $1 ', [
    id,
  ]);
  const proofs = await proofsWithMethod(tx, 'WHERE p."invoiceId" = $1 ', [id]);
  const creditNotes = (
    await tx.query(
      `SELECT ${selectCols('', CREDIT_NOTE_COLS)} FROM "CreditNote" ` +
        `WHERE "appliedInvoiceId" = $1 ORDER BY "createdAt" DESC, id DESC`,
      [id],
    )
  ).map((r) => mapRow(CREDIT_NOTE_COLS, r));
  const purchaseRows = await tx.query(
    `SELECT ${selectCols('', [v('id'), v('feeKey'), v('label'), v('type'), v('status'), d('appliedAt')])} ` +
      `FROM "TenantPurchase" WHERE "invoiceId" = $1 LIMIT 1`,
    [id],
  );
  return {
    ...mapRow(INVOICE_COLS, rows[0]),
    tenant: joinedSelect(rows[0], TENANT_WITH_EMAIL_SELECT, 'tenant_'),
    lines,
    payments,
    proofs,
    creditNotes,
    purchase:
      purchaseRows.length > 0
        ? mapRow(
            [v('id'), v('feeKey'), v('label'), v('type'), v('status'), d('appliedAt')],
            purchaseRows[0],
          )
        : null,
  };
}

/** payments: findMany + count, tenant/invoice/method/proof selects. */
export async function listPayments(
  tx: PlatformTx,
  query: { tenantId?: string; search?: string; skip: number; take: number },
): Promise<{ data: BillingRow[]; total: number }> {
  const w = whereBuilder();
  if (query.tenantId) {
    w.where.push(`pay."tenantId" = ${w.bind(query.tenantId)}`);
  }
  if (query.search) {
    const q = w.bind(`%${query.search}%`);
    w.where.push(
      `(pay.reference ILIKE ${q} OR t.name ILIKE ${q} OR t.slug ILIKE ${q} OR i.number ILIKE ${q})`,
    );
  }
  const rows = await tx.query(
    `SELECT ${selectCols('pay.', PAYMENT_COLS)}, ` +
      `${selectCols('t.', TENANT_SELECT, 'tenant_')}, ` +
      `${selectCols('i.', [v('id'), v('number')], 'invoice_')}, ` +
      `${selectCols('me.', [v('id'), v('type'), v('name')], 'method_')}, ` +
      `${selectCols('pr.', [v('id'), v('transactionId')], 'proof_')} ` +
      `FROM "Payment" pay ` +
      `LEFT JOIN "Tenant" t ON t.id = pay."tenantId" ` +
      `LEFT JOIN "Invoice" i ON i.id = pay."invoiceId" ` +
      `LEFT JOIN "PaymentMethod" me ON me.id = pay."methodId" ` +
      `LEFT JOIN "PaymentProof" pr ON pr.id = pay."proofId" ` +
      `${w.sql()}ORDER BY pay."receivedAt" DESC, pay.id DESC ` +
      `LIMIT $${w.params.length + 1} OFFSET $${w.params.length + 2}`,
    [...w.params, query.take, query.skip],
  );
  const total = await countRows(tx, `"Payment" pay LEFT JOIN "Tenant" t ON t.id = pay."tenantId" LEFT JOIN "Invoice" i ON i.id = pay."invoiceId" ${w.sql()}`.trimEnd(), w.params);
  return {
    data: rows.map((row) => ({
      ...mapRow(PAYMENT_COLS, row),
      tenant: joinedSelect(row, TENANT_SELECT, 'tenant_'),
      invoice: joinedSelect(row, [v('id'), v('number')], 'invoice_'),
      method: joinedSelect(row, [v('id'), v('type'), v('name')], 'method_'),
      proof: joinedSelect(row, [v('id'), v('transactionId')], 'proof_'),
    })),
    total,
  };
}

/** methods: every payment method, sortOrder/name order (+ id tiebreak). */
export async function listPaymentMethods(
  tx: PlatformTx,
): Promise<BillingRow[]> {
  const rows = await tx.query(
    `SELECT ${selectCols('', PAYMENT_METHOD_COLS)} FROM "PaymentMethod" ` +
      `ORDER BY "sortOrder" ASC, name ASC, id ASC`,
  );
  return rows.map((row) => mapRow(PAYMENT_METHOD_COLS, row));
}

/** subscriptions: findMany + count, tenant, planVersion+plan, addOns+addOn. */
export async function listSubscriptions(
  tx: PlatformTx,
  query: { status?: string; search?: string; skip: number; take: number },
): Promise<{ data: BillingRow[]; total: number }> {
  const w = whereBuilder();
  if (query.status) {
    w.where.push(`s.status = ${w.bind(query.status)}::"SubscriptionStatus"`);
  }
  if (query.search) {
    const q = w.bind(`%${query.search}%`);
    w.where.push(`(t.name ILIKE ${q} OR t.slug ILIKE ${q} OR pl.name ILIKE ${q})`);
  }
  const rows = await tx.query(
    `SELECT ${selectCols('s.', SUBSCRIPTION_COLS)}, ` +
      `${selectCols('t.', TENANT_SELECT, 'tenant_')}, ` +
      `${selectCols('pv.', PLAN_VERSION_COLS, 'planVersion_')}, ` +
      `${selectCols('pl.', TENANT_SELECT, 'plan_')} ` +
      `FROM "Subscription" s ` +
      `LEFT JOIN "Tenant" t ON t.id = s."tenantId" ` +
      `LEFT JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ` +
      `LEFT JOIN "Plan" pl ON pl.id = pv."planId" ` +
      `${w.sql()}ORDER BY s."currentPeriodEnd" ASC, s.id ASC ` +
      `LIMIT $${w.params.length + 1} OFFSET $${w.params.length + 2}`,
    [...w.params, query.take, query.skip],
  );
  const total = await countRows(tx, `"Subscription" s LEFT JOIN "Tenant" t ON t.id = s."tenantId" LEFT JOIN "PlanVersion" pv ON pv.id = s."planVersionId" LEFT JOIN "Plan" pl ON pl.id = pv."planId" ${w.sql()}`.trimEnd(), w.params);
  const ids = rows.map((row) => row.id as string);
  const addOnsBySubscription = new Map<string, BillingRow[]>();
  if (ids.length > 0) {
    const addOnRows = await tx.query(
      `SELECT ${selectCols('sa.', SUBSCRIPTION_ADD_ON_COLS)}, ` +
        `${selectCols('ao.', ADD_ON_COLS, 'addOn_')} ` +
        `FROM "SubscriptionAddOn" sa ` +
        `LEFT JOIN "AddOn" ao ON ao.id = sa."addOnId" ` +
        `WHERE sa."subscriptionId" IN (${placeholders(1, ids.length)}) ` +
        `ORDER BY sa."startedAt" ASC, sa.id ASC`,
      ids,
    );
    for (const row of addOnRows) {
      const list =
        addOnsBySubscription.get(row.subscriptionId as string) ?? [];
      list.push({
        ...mapRow(SUBSCRIPTION_ADD_ON_COLS, row),
        addOn: joinedSelect(row, ADD_ON_COLS, 'addOn_'),
      });
      addOnsBySubscription.set(row.subscriptionId as string, list);
    }
  }
  return {
    data: rows.map((row) => {
      const planVersion = joinedSelect(row, PLAN_VERSION_COLS, 'planVersion_');
      return {
        ...mapRow(SUBSCRIPTION_COLS, row),
        tenant: joinedSelect(row, TENANT_SELECT, 'tenant_'),
        planVersion: planVersion
          ? { ...planVersion, plan: joinedSelect(row, TENANT_SELECT, 'plan_') }
          : null,
        addOns: addOnsBySubscription.get(row.id as string) ?? [],
      };
    }),
    total,
  };
}

/** creditNotes: findMany + count, tenant/appliedInvoice selects. */
export async function listCreditNotes(
  tx: PlatformTx,
  query: { tenantId?: string; search?: string; skip: number; take: number },
): Promise<{ data: BillingRow[]; total: number }> {
  const w = whereBuilder();
  if (query.tenantId) w.where.push(`cn."tenantId" = ${w.bind(query.tenantId)}`);
  if (query.search) {
    const q = w.bind(`%${query.search}%`);
    w.where.push(
      `(cn.reason ILIKE ${q} OR t.name ILIKE ${q} OR t.slug ILIKE ${q} OR i.number ILIKE ${q})`,
    );
  }
  const rows = await tx.query(
    `SELECT ${selectCols('cn.', CREDIT_NOTE_COLS)}, ` +
      `${selectCols('t.', TENANT_SELECT, 'tenant_')}, ` +
      `${selectCols('i.', [v('id'), v('number')], 'appliedInvoice_')} ` +
      `FROM "CreditNote" cn ` +
      `LEFT JOIN "Tenant" t ON t.id = cn."tenantId" ` +
      `LEFT JOIN "Invoice" i ON i.id = cn."appliedInvoiceId" ` +
      `${w.sql()}ORDER BY cn."createdAt" DESC, cn.id DESC ` +
      `LIMIT $${w.params.length + 1} OFFSET $${w.params.length + 2}`,
    [...w.params, query.take, query.skip],
  );
  const total = await countRows(tx, `"CreditNote" cn LEFT JOIN "Tenant" t ON t.id = cn."tenantId" LEFT JOIN "Invoice" i ON i.id = cn."appliedInvoiceId" ${w.sql()}`.trimEnd(), w.params);
  return {
    data: rows.map((row) => ({
      ...mapRow(CREDIT_NOTE_COLS, row),
      tenant: joinedSelect(row, TENANT_SELECT, 'tenant_'),
      appliedInvoice: joinedSelect(
        row,
        [v('id'), v('number')],
        'appliedInvoice_',
      ),
    })),
    total,
  };
}

/** coupons: findMany + count, _count.redemptions. */
export async function listCoupons(
  tx: PlatformTx,
  query: { active?: boolean; search?: string; skip: number; take: number },
): Promise<{ data: BillingRow[]; total: number }> {
  const w = whereBuilder();
  if (query.active !== undefined) {
    w.where.push(`c."isActive" = ${w.bind(query.active)}`);
  }
  if (query.search) {
    const q = w.bind(`%${query.search}%`);
    w.where.push(`c.code ILIKE ${q}`);
  }
  const rows = await tx.query(
    `SELECT ${selectCols('c.', COUPON_COLS)}, ` +
      `(SELECT count(*)::text FROM "CouponRedemption" r WHERE r."couponId" = c.id) AS "_count_redemptions" ` +
      `FROM "Coupon" c ${w.sql()}ORDER BY c."createdAt" DESC, c.id DESC ` +
      `LIMIT $${w.params.length + 1} OFFSET $${w.params.length + 2}`,
    [...w.params, query.take, query.skip],
  );
  const total = await countRows(tx, `"Coupon" c ${w.sql()}`.trimEnd(), w.params);
  return {
    data: rows.map((row) => ({
      ...mapRow(COUPON_COLS, row),
      _count: { redemptions: Number(row._count_redemptions ?? 0) },
    })),
    total,
  };
}

/**
 * summary: pending proofs, open invoices, overdue open invoices,
 * collected sum — one statement, one snapshot. Collected stays
 * exact text; the service Number()s it exactly as it Number()ed
 * the Prisma Decimal aggregate (null sum -> '0', matching `?? 0`).
 */
export async function billingSummary(
  tx: PlatformTx,
  now: Date,
): Promise<{
  pendingProofs: number;
  openInvoices: number;
  overdueInvoices: number;
  collectedAmountText: string;
  collectedCurrency: string | null;
}> {
  const rows = await tx.query(
    `SELECT ` +
      `(SELECT count(*)::text FROM "PaymentProof" WHERE status = 'PENDING') AS "pendingProofs", ` +
      `(SELECT count(*)::text FROM "Invoice" WHERE status = 'OPEN') AS "openInvoices", ` +
      `(SELECT count(*)::text FROM "Invoice" WHERE status = 'OPEN' AND "dueAt" < $1) AS "overdueInvoices", ` +
      `coalesce((SELECT sum(amount) FROM "Payment"), 0)::text AS "collectedAmount", ` +
      `(SELECT CASE WHEN count(DISTINCT currency) = 1 THEN min(currency) ELSE NULL END FROM "Payment") AS "collectedCurrency"`,
    [now.toISOString().replace('Z', '')],
  );
  const row = rows[0] ?? {};
  return {
    pendingProofs: Number(row.pendingProofs ?? 0),
    openInvoices: Number(row.openInvoices ?? 0),
    overdueInvoices: Number(row.overdueInvoices ?? 0),
    collectedAmountText: String(row.collectedAmount ?? '0'),
    collectedCurrency: (row.collectedCurrency as string | null) ?? null,
  };
}

// ---------------------------------------------------------------------------
// BillingModeService reads
// ---------------------------------------------------------------------------

/** isPostpaid existence probe (Prisma: findMany select id, length > 0). */
export async function hasActivePostpaidGrant(
  tx: PlatformTx,
  tenantId: string,
  metric: string,
): Promise<boolean> {
  const rows = await tx.query(
    `SELECT id FROM "PostpaidGrant" ` +
      `WHERE "tenantId" = $1 AND "revokedAt" IS NULL ` +
      `AND (metric = $2 OR metric = $3) LIMIT 1`,
    [tenantId, metric, '*'],
  );
  return rows.length > 0;
}

/** listGrants: all grants, or one tenant's, newest first. */
export async function listPostpaidGrants(
  tx: PlatformTx,
  tenantId?: string,
): Promise<BillingRow[]> {
  const w = whereBuilder();
  if (tenantId) w.where.push(`"tenantId" = ${w.bind(tenantId)}`);
  const rows = await tx.query(
    `SELECT ${selectCols('', POSTPAID_GRANT_COLS)} FROM "PostpaidGrant" ` +
      `${w.sql()}ORDER BY "createdAt" DESC, id DESC LIMIT 200`,
    w.params,
  );
  return rows.map((row) => mapRow(POSTPAID_GRANT_COLS, row));
}

/**
 * getTrustedStatus rows: the '*' grant plus, only when a grant
 * exists (Prisma parity), metadata of OPEN trusted-deposit invoices.
 * The unpaid-deposit arithmetic stays in the service, shared by
 * both paths. JSON path equality replicates Prisma
 * `metadata: { path: ['trustedDepositKind'], equals: ... }`.
 */
export async function trustedStatusRows(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ grant: BillingRow | null; openMetadata: unknown[] }> {
  const grantRows = await tx.query(
    `SELECT ${selectCols('', POSTPAID_GRANT_COLS)} FROM "PostpaidGrant" ` +
      `WHERE "tenantId" = $1 AND metric = $2 LIMIT 1`,
    [tenantId, '*'],
  );
  const grant =
    grantRows.length > 0 ? mapRow(POSTPAID_GRANT_COLS, grantRows[0]) : null;
  if (!grant) return { grant: null, openMetadata: [] };
  const openRows = await tx.query(
    `SELECT metadata FROM "Invoice" ` +
      `WHERE "tenantId" = $1 AND status = 'OPEN' ` +
      `AND (metadata->>'trustedDepositKind' = $2 ` +
      `OR metadata->>'trustedDepositKind' = $3)`,
    [tenantId, 'initial', 'topup'],
  );
  return { grant, openMetadata: openRows.map((row) => row.metadata) };
}

/**
 * registryBillingState rows (audit P1 N+1): grants for ALL registry
 * tenants in one query (meter + '*', revoked included — the service
 * applies the same active/trusted rules as the Prisma leg), then
 * OPEN trusted-deposit invoice metadata for tenants holding a '*'
 * grant only (Prisma parity: unpaidDepositDue runs only with a
 * grant). Constant 2 queries regardless of tenant count.
 */
export async function registryBillingRows(
  tx: PlatformTx,
  tenantIds: string[],
  metric: string,
): Promise<{
  grants: BillingRow[];
  openInvoices: Array<{ tenantId: string; metadata: unknown }>;
}> {
  const metrics = [...new Set([metric, '*'])];
  const grantRows = await tx.query(
    `SELECT ${selectCols('', POSTPAID_GRANT_COLS)} FROM "PostpaidGrant" ` +
      `WHERE "tenantId" IN (${placeholders(1, tenantIds.length)}) ` +
      `AND metric IN (${placeholders(tenantIds.length + 1, metrics.length)})`,
    [...tenantIds, ...metrics],
  );
  const grants = grantRows.map((row) => mapRow(POSTPAID_GRANT_COLS, row));
  const starTenantIds = [
    ...new Set(
      grants
        .filter((g) => g.metric === '*')
        .map((g) => g.tenantId as string),
    ),
  ];
  if (starTenantIds.length === 0) return { grants, openInvoices: [] };
  const openRows = await tx.query(
    `SELECT "tenantId", metadata FROM "Invoice" ` +
      `WHERE "tenantId" IN (${placeholders(1, starTenantIds.length)}) ` +
      `AND status = 'OPEN' ` +
      `AND (metadata->>'trustedDepositKind' = $${starTenantIds.length + 1} ` +
      `OR metadata->>'trustedDepositKind' = $${starTenantIds.length + 2})`,
    [...starTenantIds, 'initial', 'topup'],
  );
  return {
    grants,
    openInvoices: openRows.map((row) => ({
      tenantId: row.tenantId as string,
      metadata: row.metadata,
    })),
  };
}

// ---------------------------------------------------------------------------
// OffersService reads
// ---------------------------------------------------------------------------

/** listOffers: coupons, optionally active only, newest first. */
export async function listOffers(
  tx: PlatformTx,
  activeOnly: boolean,
): Promise<BillingRow[]> {
  const rows = activeOnly
    ? await tx.query(
        `SELECT ${selectCols('', COUPON_COLS)} FROM "Coupon" ` +
          `WHERE "isActive" = $1 ORDER BY "createdAt" DESC, id DESC LIMIT 200`,
        [true],
      )
    : await tx.query(
        `SELECT ${selectCols('', COUPON_COLS)} FROM "Coupon" ` +
          `ORDER BY "createdAt" DESC, id DESC LIMIT 200`,
      );
  return rows.map((row) => mapRow(COUPON_COLS, row));
}

/**
 * validateCoupon rows: coupon by (already normalised) code plus
 * whether this tenant already redeemed it. Validation order and
 * errors stay in the service, shared by both paths.
 */
export async function couponValidationRows(
  tx: PlatformTx,
  code: string,
  tenantId: string,
): Promise<{ coupon: BillingRow | null; alreadyRedeemed: boolean }> {
  const rows = await tx.query(
    `SELECT ${selectCols('', COUPON_COLS)} FROM "Coupon" WHERE code = $1 LIMIT 1`,
    [code],
  );
  if (rows.length === 0) return { coupon: null, alreadyRedeemed: false };
  const coupon = mapRow(COUPON_COLS, rows[0]);
  const redemption = await tx.query(
    `SELECT id FROM "CouponRedemption" ` +
      `WHERE "couponId" = $1 AND "tenantId" = $2 LIMIT 1`,
    [coupon.id, tenantId],
  );
  return { coupon, alreadyRedeemed: redemption.length > 0 };
}

// ---------------------------------------------------------------------------
// InvoiceService read
// ---------------------------------------------------------------------------

/** balance rows: invoice total + payment/credit amounts, or null. */
export async function invoiceBalanceRows(
  tx: PlatformTx,
  invoiceId: string,
): Promise<{
  total: BigNumber;
  payments: { amount: BigNumber }[];
  creditNotes: { amount: BigNumber }[];
} | null> {
  const rows = await tx.query(
    `SELECT total::text AS total FROM "Invoice" WHERE id = $1 LIMIT 1`,
    [invoiceId],
  );
  if (rows.length === 0) return null;
  const payments = await tx.query(
    `SELECT amount::text AS amount FROM "Payment" WHERE "invoiceId" = $1 ` +
      `ORDER BY "receivedAt" ASC, id ASC`,
    [invoiceId],
  );
  const creditNotes = await tx.query(
    `SELECT amount::text AS amount FROM "CreditNote" ` +
      `WHERE "appliedInvoiceId" = $1 ORDER BY "createdAt" ASC, id ASC`,
    [invoiceId],
  );
  const amounts = (rs: Record<string, unknown>[]) =>
    rs.map((r) => ({ amount: new BigNumber(String(r.amount)) }));
  return {
    total: new BigNumber(String(rows[0].total)),
    payments: amounts(payments),
    creditNotes: amounts(creditNotes),
  };
}

// ---------------------------------------------------------------------------
// Quotes / deposits / refunds reads (plain-string statuses, no enum cast)
// ---------------------------------------------------------------------------

export async function getQuote(
  tx: PlatformTx,
  id: string,
): Promise<BillingRow | null> {
  const rows = await tx.query(
    `SELECT ${selectCols('', QUOTE_COLS)} FROM "Quote" WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows.length > 0 ? mapRow(QUOTE_COLS, rows[0]) : null;
}

export async function listQuotesForTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<BillingRow[]> {
  const rows = await tx.query(
    `SELECT ${selectCols('', QUOTE_COLS)} FROM "Quote" ` +
      `WHERE "tenantId" = $1 ORDER BY "createdAt" DESC, id DESC LIMIT 200`,
    [tenantId],
  );
  return rows.map((row) => mapRow(QUOTE_COLS, row));
}

export async function listQuotesForConsole(
  tx: PlatformTx,
  status?: string,
): Promise<BillingRow[]> {
  const w = whereBuilder();
  if (status) w.where.push(`status = ${w.bind(status)}`);
  const rows = await tx.query(
    `SELECT ${selectCols('', QUOTE_COLS)} FROM "Quote" ` +
      `${w.sql()}ORDER BY "createdAt" DESC, id DESC LIMIT 200`,
    w.params,
  );
  return rows.map((row) => mapRow(QUOTE_COLS, row));
}

export async function listDepositsForConsole(
  tx: PlatformTx,
  status?: string,
): Promise<BillingRow[]> {
  const w = whereBuilder();
  if (status) w.where.push(`status = ${w.bind(status)}`);
  const rows = await tx.query(
    `SELECT ${selectCols('', PREPAID_DEPOSIT_COLS)} FROM "PrepaidDeposit" ` +
      `${w.sql()}ORDER BY "createdAt" DESC, id DESC LIMIT 200`,
    w.params,
  );
  return rows.map((row) => mapRow(PREPAID_DEPOSIT_COLS, row));
}

export async function listDepositsForTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<BillingRow[]> {
  const rows = await tx.query(
    `SELECT ${selectCols('', PREPAID_DEPOSIT_COLS)} FROM "PrepaidDeposit" ` +
      `WHERE "tenantId" = $1 ORDER BY "createdAt" DESC, id DESC LIMIT 200`,
    [tenantId],
  );
  return rows.map((row) => mapRow(PREPAID_DEPOSIT_COLS, row));
}

export async function listRefundsForConsole(
  tx: PlatformTx,
  status?: string,
): Promise<BillingRow[]> {
  const w = whereBuilder();
  if (status) w.where.push(`status = ${w.bind(status)}`);
  const rows = await tx.query(
    `SELECT ${selectCols('', REFUND_REQUEST_COLS)} FROM "RefundRequest" ` +
      `${w.sql()}ORDER BY "createdAt" DESC, id DESC LIMIT 200`,
    w.params,
  );
  return rows.map((row) => mapRow(REFUND_REQUEST_COLS, row));
}

export async function listRefundsForTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<BillingRow[]> {
  const rows = await tx.query(
    `SELECT ${selectCols('', REFUND_REQUEST_COLS)} FROM "RefundRequest" ` +
      `WHERE "tenantId" = $1 ORDER BY "createdAt" DESC, id DESC LIMIT 200`,
    [tenantId],
  );
  return rows.map((row) => mapRow(REFUND_REQUEST_COLS, row));
}
