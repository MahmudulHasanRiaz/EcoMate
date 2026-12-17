import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import BigNumber from 'bignumber.js';
import {
  mintOperatorContext,
  mintSystemContext,
  type PlatformAuditDescriptor,
  type PlatformPurpose,
  type PlatformRole,
  type PlatformTx,
} from '../database';
import {
  CREDIT_NOTE_COLS,
  INVOICE_COLS,
  INVOICE_LINE_COLS,
  POSTPAID_GRANT_COLS,
  PREPAID_DEPOSIT_COLS,
  REFUND_REQUEST_COLS,
  mapRow,
  selectCols,
  type BillingActor,
  type BillingReadDeps,
  type BillingRow,
} from './billing.drizzle';
import { moneyText } from './billing.writes.drizzle';

/**
 * Drizzle/SQL-first SAFE money-posting path for platform billing
 * (closure `billing.money`, purpose `billing.money`, platform
 * P6-A; follows the billing.writes P5 pattern). Pure functions on a
 * PlatformTx minted via withPlatform; parameterized pure SQL only
 * ($1 placeholders, Rust/SQLx-shareable), WHOLE logical operation
 * per tx, D1 audit descriptor inserted by the facade in the same
 * tx fail-closed, operationClass 'money' with NO idempotencyKey
 * (facade therefore never auto-retries — Prisma single-attempt
 * parity; conditional claims below are the exactly-once guards).
 * The Prisma path keeps its post-commit AuditService.record()
 * byte-identical; the SQL path never calls it.
 *
 * COORDINATOR INTEGRATION (shared files, not edited here):
 * register closure 'billing.money' + env pass-throughs OFF
 * (PLATFORM_DRIZZLE_CLOSURE_BILLING_MONEY + key in
 * PLATFORM_DRIZZLE_CLOSURES in compose/.env.example/platform
 * .env.example/portainer), and purpose 'billing.money' in
 * database.types.ts (PLATFORM_PURPOSES, roles SUPERADMIN/BILLING
 * — the union of the converted console guards; approveProof's
 * SUPPORT is NOT included, it stays pinned) + context.ts
 * allowlist operationClass 'money' ONLY + default 'money'. The
 * casts below compile pre-registration; pre-registration the flag
 * check fails to Prisma (snapshot guard) and the purpose mint
 * throws. Golden spec lives in this folder for the disjoint
 * batch; coordinator moves it to test/golden at registration.
 *
 * CONVERTED (whole-op, no external-service logic inside the tx):
 * - DepositService.review APPROVED: PENDING claim + open-credit
 *   mint + creditNoteId link (amount/currency copied DB-text ->
 *   DB, no JS arithmetic at all).
 * - RefundService.review APPROVED: PENDING claim + open-credit
 *   mint (same DB-text copy).
 * - BillingService.createCreditNote OPEN branch (no
 *   appliedInvoiceId): tenant check + open-credit mint.
 * - BillingModeService.enableTrusted WHOLE op in one tx:
 *   self-heal sweep of PAID-unapplied deposit invoices, '*'
 *   grant create/reactivate + peak seed, unpaid-deposit-due,
 *   deposit invoice create (numbering + line + open-credit
 *   spend/split + settle, the InvoiceService.createInvoice
 *   shape for its one untaxed MANUAL line), PAID-deposit apply
 *   into held. Prisma ran this as 4+ transactions (sweep per
 *   invoice, grant, invoice, apply) — atomicity GAIN: an invoice
 *   failure now rolls the grant back instead of leaving trusted
 *   enabled with no deposit invoice (Boss call at flip).
 * - BillingModeService.monthEndTopUp WHOLE op in one tx: sweep,
 *   exact calc, conditional peak persist. No active grant ->
 *   sentinel throw -> tx rollback -> service returns null with
 *   NO audit row (Prisma null parity). When it does run, D1
 *   forces an audit row Prisma never wrote (audit-count gain,
 *   SYSTEM actor — Boss call at flip).
 *
 * PINNED PRISMA (census, not provably safe inside billing/**):
 * - approveProof, BillingService.createInvoice, createCreditNote
 *   APPLIED branch, OffersService.applyToInvoice: every one can
 *   settle an invoice PAID and then must run
 *   applyPaidInvoiceEffects in the SAME tx, which calls
 *   EmailBalanceService.creditTopUp + SmsBalanceService
 *   .creditTopUp (lot/ledger/cache/expiry logic owned by those
 *   modules, Prisma-tx shaped). Replicating that logic here
 *   would fork money-adjacent truth; converting without it
 *   would split the tx across pools. Blocked on those modules
 *   exposing PlatformTx closures (their batches), then these
 *   four convert as one whole-op each. applyOneTimePurchase
 *   Effect + subscription extension + reactivation are inside
 *   billing and convert with them.
 * - InvoiceService.createInvoice standalone: the op itself is
 *   whole (numbering/credit/settle — primitives below prove it
 *   via enableTrusted), but its standalone callers (jobs
 *   renewal, email/SMS top-up create, pricing add-ons/purchases,
 *   provisioning/tenants/ceiling in caller txs) thread no
 *   operator role / system identity; wiring it now would make
 *   the flag unflippable until six external modules thread
 *   identity, or force SYSTEM attribution losing the operator
 *   on money audit. Blocked on identity threading (coordinator
 *   list in the P6-A report); tx-form stays pinned by caller tx.
 * - settleInvoice/applyOpenCredit/applyDiscount/nextInvoice
 *   Number/recordRedemption/applyPaidDeposit as standalone
 *   entry points: Prisma-tx primitives called inside other
 *   modules' transactions (jobs, provisioning, tenants,
 *   offers) — SQL versions exist below only as in-closure
 *   steps of converted whole-ops, never as split-tx branches.
 * - QuotesService.accept: pricing.setOverride (own closure/
 *   audit per override) + tenants.changePlan (tenants module)
 *   + quote mark, deliberately non-atomic today; whole-op
 *   conversion needs pricing+tenants PlatformTx closures.
 * - BillingModeService.applyUnappliedPaidDeposits standalone:
 *   only internal callers (enableTrusted/monthEndTopUp), both
 *   converted with the sweep inlined; the Prisma method stays
 *   for the flag-off path.
 *
 * Money (DEC-13): exact bignumber.js end-to-end. DTO numbers
 * enter via shortest round-trip decimal text, rounded ONCE
 * HALF_UP 2dp at the persist boundary (moneyText); DB decimals
 * travel as ::text and are compared/added in bignumber, never
 * Number()/parseFloat. JS numbers appear only in return/audit
 * shapes where Prisma returned Number(Decimal) (shape parity,
 * after exact arithmetic). Exact-vs-float divergences are
 * invalid-input-only under DTO maxDecimalPlaces(2): e.g.
 * estimate 1.005 -> '1.01' here, float round2 gave 1.00.
 *
 * Guards stronger than Prisma where free: deposit/refund/credit
 * claims conditional on PENDING/open (Prisma already claimed;
 * kept), settle conditional on OPEN, peak persist conditional
 * on peak < newPeak, trusted enable/month-end serialised per
 * tenant by pg_advisory_xact_lock (Prisma raced two enables
 * into two deposit invoices), invoice row FOR UPDATE in
 * applyPaidDeposit (metadata flag + held increment exactly
 * once). Invoice numbering keeps Prisma's count+candidate
 * shape and unique-constraint backstop (collision fails the tx,
 * same as Prisma; no silent renumber).
 */

export const BILLING_MONEY_CLOSURE = 'billing.money' as const;
export const BILLING_MONEY_PURPOSE = 'billing.money' as const;

export type BillingMoneyDeps = BillingReadDeps;

/** Flag check, fail-to-Prisma (billing.writes snapshot-guard shape). */
export function billingMoneyEnabled(deps: BillingMoneyDeps): boolean {
  if (!deps.platformDb || !deps.closureFlags) return false;
  const known = deps.closureFlags
    .snapshot()
    .some((state) => state.key === (BILLING_MONEY_CLOSURE as string));
  return (
    known &&
    deps.closureFlags.isEnabled(BILLING_MONEY_CLOSURE as never)
  );
}

export type BillingMoneyIdentity =
  | { actor: BillingActor | undefined }
  | { systemJob: string };

/**
 * Run one billing money closure with its D1 audit descriptor.
 * Only call when billingMoneyEnabled(deps). No idempotencyKey:
 * money never auto-retries (conditional claims are the guard).
 */
export function runBillingMoney<T>(
  deps: BillingMoneyDeps,
  identity: BillingMoneyIdentity,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  audit: PlatformAuditDescriptor | ((result: any) => PlatformAuditDescriptor),
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  const ctx =
    'systemJob' in identity
      ? mintSystemContext({
          job: identity.systemJob,
          purpose: BILLING_MONEY_PURPOSE as PlatformPurpose,
          operationClass: 'money',
        })
      : mintOperatorMoneyContext(identity.actor);
  return deps.platformDb!.withPlatform(ctx, fn, { audit });
}

function mintOperatorMoneyContext(actor: BillingActor | undefined) {
  if (!actor?.id || !actor?.role) {
    throw new BadRequestException(
      'Operator identity with role is required for this write',
    );
  }
  return mintOperatorContext({
    operatorId: actor.id,
    role: actor.role as PlatformRole,
    purpose: BILLING_MONEY_PURPOSE as PlatformPurpose,
    operationClass: 'money',
  });
}

// ── exact-money helpers ─────────────────────────────────────────────

const bn = (text: string): BigNumber => new BigNumber(text);
/** Exact 2dp text from a bignumber, rounded once HALF_UP. */
const text2 = (value: BigNumber): string =>
  value.decimalPlaces(2, BigNumber.ROUND_HALF_UP).toFixed(2);
const max0Text = (value: BigNumber): string =>
  text2(BigNumber.maximum(0, value));
/** Metadata JSON number -> exact text (Prisma: round2(max(0, Number(v)||0))). */
function metadataMoneyText(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '0.00';
  return max0Text(bn(String(value)));
}

function wallTime(value: Date): string {
  return value.toISOString().replace('Z', '');
}

function mapPgError(err: unknown): unknown {
  if (!err || typeof err !== 'object') return err;
  const code = (err as { code?: unknown }).code;
  if (code !== '23505' && code !== '23503') return err;
  const constraint = (err as { constraint?: unknown }).constraint;
  const shaped = new Error(
    code === '23505'
      ? 'Unique constraint failed'
      : 'Foreign key constraint failed',
  ) as Error & { code: string; meta: { target?: string } };
  shaped.code = code === '23505' ? 'P2002' : 'P2003';
  shaped.meta = typeof constraint === 'string' ? { target: constraint } : {};
  return shaped;
}

async function query<T extends Record<string, unknown>>(
  tx: PlatformTx,
  text: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  try {
    return await tx.query<T>(text, params);
  } catch (err) {
    throw mapPgError(err);
  }
}

function returning(specs: Parameters<typeof selectCols>[1]): string {
  return selectCols('', specs);
}

async function rowById(
  tx: PlatformTx,
  table: string,
  specs: Parameters<typeof selectCols>[1],
  id: string,
): Promise<BillingRow | null> {
  const rows = await query(
    tx,
    `SELECT ${returning(specs)} FROM "${table}" WHERE id = $1 LIMIT 1`,
    [id],
  );
  return rows.length === 0 ? null : mapRow(specs, rows[0]);
}

async function insertCreditNote(
  tx: PlatformTx,
  data: {
    tenantId: string;
    amountText: string;
    currency: string;
    reason: string;
    appliedInvoiceId: string | null;
  },
): Promise<BillingRow> {
  const rows = await query(
    tx,
    'INSERT INTO "CreditNote" ("id", "tenantId", "amount", "currency", ' +
      '"reason", "appliedInvoiceId", "createdAt") VALUES ' +
      `($1, $2, $3::numeric, $4, $5, $6, $7::timestamp) ` +
      `RETURNING ${returning(CREDIT_NOTE_COLS)}`,
    [
      randomUUID(),
      data.tenantId,
      data.amountText,
      data.currency,
      data.reason,
      data.appliedInvoiceId,
      wallTime(new Date()),
    ],
  );
  return mapRow(CREDIT_NOTE_COLS, rows[0]);
}

// ── deposit / refund APPROVED (claim + open-credit mint) ─────────────

export async function approveDepositRow(
  tx: PlatformTx,
  id: string,
  reviewerId: string | undefined,
): Promise<{ deposit: BillingRow; creditNote: BillingRow }> {
  const existing = await query<{
    tenantId: string;
    amount: string;
    currency: string;
    status: string;
  }>(
    tx,
    'SELECT "tenantId", amount::text AS amount, currency, status ' +
      'FROM "PrepaidDeposit" WHERE id = $1 LIMIT 1',
    [id],
  );
  const deposit = existing[0];
  if (!deposit) throw new NotFoundException('Deposit not found');
  if (deposit.status !== 'PENDING') {
    throw new ConflictException('This deposit has already been decided');
  }
  const now = wallTime(new Date());
  const claimed = await query(
    tx,
    'UPDATE "PrepaidDeposit" SET status = $1, "reviewedById" = $2, ' +
      '"decidedAt" = $3::timestamp, "updatedAt" = $4::timestamp ' +
      `WHERE id = $5 AND status = $6 RETURNING ${returning(PREPAID_DEPOSIT_COLS)}`,
    ['APPROVED', reviewerId ?? null, now, now, id, 'PENDING'],
  );
  if (claimed.length === 0) {
    throw new ConflictException('This deposit has already been decided');
  }
  // Amount/currency copied DB-text -> DB: no JS arithmetic.
  const creditNote = await insertCreditNote(tx, {
    tenantId: deposit.tenantId,
    amountText: deposit.amount,
    currency: deposit.currency,
    reason: `Flexible deposit approved (${id})`,
    appliedInvoiceId: null,
  });
  const linked = await query(
    tx,
    'UPDATE "PrepaidDeposit" SET "creditNoteId" = $1, ' +
      `"updatedAt" = $2::timestamp WHERE id = $3 ` +
      `RETURNING ${returning(PREPAID_DEPOSIT_COLS)}`,
    [creditNote.id, wallTime(new Date()), id],
  );
  return {
    deposit: mapRow(PREPAID_DEPOSIT_COLS, linked[0]),
    creditNote,
  };
}

export async function approveRefundRow(
  tx: PlatformTx,
  id: string,
  reviewerId: string | undefined,
): Promise<{ request: BillingRow; creditNote: BillingRow }> {
  const existing = await query<{
    tenantId: string;
    amount: string;
    currency: string;
    status: string;
  }>(
    tx,
    'SELECT "tenantId", amount::text AS amount, currency, status ' +
      'FROM "RefundRequest" WHERE id = $1 LIMIT 1',
    [id],
  );
  const request = existing[0];
  if (!request) throw new NotFoundException('Refund request not found');
  if (request.status !== 'PENDING') {
    throw new ConflictException(
      'This refund request has already been decided',
    );
  }
  const now = wallTime(new Date());
  const claimed = await query(
    tx,
    'UPDATE "RefundRequest" SET status = $1, "reviewedById" = $2, ' +
      '"decidedAt" = $3::timestamp, "updatedAt" = $4::timestamp ' +
      `WHERE id = $5 AND status = $6 RETURNING ${returning(REFUND_REQUEST_COLS)}`,
    ['APPROVED', reviewerId ?? null, now, now, id, 'PENDING'],
  );
  if (claimed.length === 0) {
    throw new ConflictException(
      'This refund request has already been decided',
    );
  }
  const creditNote = await insertCreditNote(tx, {
    tenantId: request.tenantId,
    amountText: request.amount,
    currency: request.currency,
    reason: `Refund approved (request ${id})`,
    appliedInvoiceId: null,
  });
  return {
    request: mapRow(REFUND_REQUEST_COLS, claimed[0]),
    creditNote,
  };
}

// ── open credit note mint (applied branch pinned: paid effects) ─────

export async function createOpenCreditNoteRow(
  tx: PlatformTx,
  dto: {
    tenantId: string;
    amount: number;
    currency?: string;
    reason: string;
  },
): Promise<BillingRow> {
  const tenants = await query<{ id: string; name: string; slug: string }>(
    tx,
    'SELECT id, name, slug FROM "Tenant" WHERE id = $1 LIMIT 1',
    [dto.tenantId],
  );
  const tenant = tenants[0];
  if (!tenant) throw new NotFoundException('Tenant not found');
  const note = await insertCreditNote(tx, {
    tenantId: dto.tenantId,
    amountText: moneyText(dto.amount),
    currency: (dto.currency || 'BDT').toUpperCase(),
    reason: dto.reason.trim(),
    appliedInvoiceId: null,
  });
  // Prisma include shape: tenant + appliedInvoice relations last.
  note.tenant = tenant;
  note.appliedInvoice = null;
  return note;
}

// ── invoice primitives (in-closure steps only, see header) ──────────

/** InvoiceService.nextInvoiceNumber shape: count + candidate probe. */
async function nextInvoiceNumberSql(
  tx: PlatformTx,
  now: Date,
): Promise<string> {
  const prefix = `INV-${String(now.getFullYear()).slice(2)}${String(
    now.getMonth() + 1,
  ).padStart(2, '0')}-`;
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const counts = await query<{ count: string }>(
    tx,
    'SELECT count(*)::text AS count FROM "Invoice" ' +
      'WHERE "createdAt" >= $1::timestamp AND "createdAt" < $2::timestamp',
    [wallTime(monthStart), wallTime(monthEnd)],
  );
  const count = Number(counts[0].count);
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = `${prefix}${String(count + 1 + attempt).padStart(4, '0')}`;
    const existing = await query(
      tx,
      'SELECT id FROM "Invoice" WHERE number = $1 LIMIT 1',
      [candidate],
    );
    if (existing.length === 0) return candidate;
  }
  return `${prefix}${Date.now().toString().slice(-6)}`;
}

interface BalanceText {
  totalText: string;
  paidText: string;
  creditText: string;
  remainingText: string;
}

async function invoiceBalanceSql(
  tx: PlatformTx,
  invoiceId: string,
): Promise<BalanceText & { status: string; number: string }> {
  const rows = await query<{
    total: string;
    status: string;
    number: string;
    paid: string;
    credit: string;
  }>(
    tx,
    'SELECT i.total::text AS total, i.status::text AS status, i.number, ' +
      'COALESCE((SELECT sum(amount) FROM "Payment" ' +
      'WHERE "invoiceId" = i.id), 0)::text AS paid, ' +
      'COALESCE((SELECT sum(amount) FROM "CreditNote" ' +
      'WHERE "appliedInvoiceId" = i.id), 0)::text AS credit ' +
      'FROM "Invoice" i WHERE i.id = $1 LIMIT 1',
    [invoiceId],
  );
  const row = rows[0];
  if (!row) throw new NotFoundException('Invoice not found');
  const remaining = bn(row.total).minus(row.paid).minus(row.credit);
  return {
    totalText: text2(bn(row.total)),
    paidText: text2(bn(row.paid)),
    creditText: text2(bn(row.credit)),
    remainingText: max0Text(remaining),
    status: row.status,
    number: row.number,
  };
}

/** InvoiceService.applyOpenCredit shape: oldest-first claim + split. */
async function applyOpenCreditSql(
  tx: PlatformTx,
  tenantId: string,
  invoiceId: string,
): Promise<{ appliedText: string }> {
  const balance = await invoiceBalanceSql(tx, invoiceId);
  let remaining = bn(balance.remainingText);
  if (remaining.isLessThanOrEqualTo(0)) return { appliedText: '0.00' };
  const openNotes = await query<{
    id: string;
    amount: string;
    currency: string;
  }>(
    tx,
    'SELECT id, amount::text AS amount, currency FROM "CreditNote" ' +
      'WHERE "tenantId" = $1 AND "appliedInvoiceId" IS NULL ' +
      'ORDER BY "createdAt" ASC, id ASC',
    [tenantId],
  );
  let applied = bn('0');
  for (const note of openNotes) {
    if (remaining.isLessThanOrEqualTo(0)) break;
    const claimed = await query(
      tx,
      'UPDATE "CreditNote" SET "appliedInvoiceId" = $1 ' +
        'WHERE id = $2 AND "appliedInvoiceId" IS NULL RETURNING id',
      [invoiceId, note.id],
    );
    if (claimed.length === 0) continue;
    const amount = bn(note.amount);
    if (amount.isLessThanOrEqualTo(remaining)) {
      remaining = remaining.minus(amount);
      applied = applied.plus(amount);
    } else {
      const excess = amount.minus(remaining);
      await insertCreditNote(tx, {
        tenantId,
        amountText: text2(excess),
        currency: note.currency,
        reason: `Credit remainder from invoice ${balance.number}`,
        appliedInvoiceId: null,
      });
      applied = applied.plus(remaining);
      remaining = bn('0');
    }
  }
  return { appliedText: text2(applied) };
}

/** InvoiceService.settleInvoice shape: OPEN + remaining 0 -> PAID. */
async function settleInvoiceSql(
  tx: PlatformTx,
  invoiceId: string,
  now: Date,
): Promise<BalanceText & { status: string }> {
  const balance = await invoiceBalanceSql(tx, invoiceId);
  let status = balance.status;
  if (status === 'OPEN' && bn(balance.remainingText).isLessThanOrEqualTo(0)) {
    const rows = await query(
      tx,
      'UPDATE "Invoice" SET status = $1::"InvoiceStatus", ' +
        '"paidAt" = $2::timestamp, "updatedAt" = $3::timestamp ' +
        'WHERE id = $4 AND status = $5::"InvoiceStatus" RETURNING id',
      ['PAID', wallTime(now), wallTime(now), invoiceId, 'OPEN'],
    );
    if (rows.length > 0) status = 'PAID';
    else {
      // Concurrent settler won; report the row's real status.
      const fresh = await invoiceBalanceSql(tx, invoiceId);
      status = fresh.status;
    }
  }
  return { ...balance, status };
}

/**
 * The InvoiceService.createInvoice shape for the one line
 * enableTrusted creates (MANUAL, taxRatePercent 0, discount 0):
 * numbering + invoice + line + open-credit spend + settle, in
 * this tx. General standalone createInvoice stays pinned (see
 * header: identity threading), so this is deliberately not a
 * general-purpose export.
 */
async function createDepositInvoiceSql(
  tx: PlatformTx,
  input: {
    tenantId: string;
    dueText: string;
    metadata: Record<string, unknown>;
    notes: string;
    now: Date;
  },
): Promise<BillingRow> {
  const number = await nextInvoiceNumberSql(tx, input.now);
  const invoiceId = randomUUID();
  const dueAt = new Date(input.now.getTime() + 7 * 86_400_000);
  const rows = await query(
    tx,
    'INSERT INTO "Invoice" ("id", "tenantId", "subscriptionId", "number", ' +
      '"status", "subtotal", "discount", "tax", "total", "currency", ' +
      '"dueAt", "paidAt", "periodStart", "periodEnd", "notes", "kind", ' +
      '"metadata", "createdAt", "updatedAt") VALUES ($1, $2, NULL, $3, ' +
      '$4::"InvoiceStatus", $5::numeric, 0, 0, $5::numeric, $6, ' +
      '$7::timestamp, NULL, NULL, NULL, $8, $9::"InvoiceKind", ' +
      `$10::jsonb, $11::timestamp, $11::timestamp) ` +
      `RETURNING ${returning(INVOICE_COLS)}`,
    [
      invoiceId,
      input.tenantId,
      number,
      'OPEN',
      input.dueText,
      'BDT',
      wallTime(dueAt),
      input.notes,
      'MANUAL',
      JSON.stringify(input.metadata),
      wallTime(input.now),
    ],
  );
  const invoice = mapRow(INVOICE_COLS, rows[0]);
  const lineRows = await query(
    tx,
    'INSERT INTO "InvoiceLine" ("id", "invoiceId", "description", ' +
      '"quantity", "unitPrice", "amount") VALUES ' +
      `($1, $2, $3, 1, $4::numeric, $4::numeric) ` +
      `RETURNING ${returning(INVOICE_LINE_COLS)}`,
    [
      randomUUID(),
      invoiceId,
      'Trusted postpaid security deposit (held — refundable on closure after all dues are settled)',
      input.dueText,
    ],
  );
  invoice.lines = [mapRow(INVOICE_LINE_COLS, lineRows[0])];
  if (bn(input.dueText).isGreaterThan(0)) {
    await applyOpenCreditSql(tx, input.tenantId, invoiceId);
  }
  const settled = await settleInvoiceSql(tx, invoiceId, input.now);
  // Prisma createInvoice merge: {...created, ...settled}.
  return {
    ...invoice,
    paidAmount: Number(settled.paidText),
    creditAmount: Number(settled.creditText),
    remaining: Number(settled.remainingText),
    status: settled.status,
    total: Number(settled.totalText),
  };
}

// ── trusted postpaid (enable / month-end, whole-op) ─────────────────

export interface MissingGrantApply {
  invoiceId: string;
  tenantId: string;
  amountText: string;
}

/** BillingModeService.applyPaidDeposit shape, exactly-once. */
async function applyPaidDepositSql(
  tx: PlatformTx,
  invoiceId: string,
  missing: MissingGrantApply[],
): Promise<string> {
  const rows = await query<{
    tenantId: string;
    status: string;
    metadata: Record<string, unknown> | null;
  }>(
    tx,
    'SELECT "tenantId", status::text AS status, metadata FROM "Invoice" ' +
      'WHERE id = $1 LIMIT 1 FOR UPDATE',
    [invoiceId],
  );
  const invoice = rows[0];
  if (!invoice) return '0.00';
  const meta = invoice.metadata ?? {};
  const amountText = metadataMoneyText(meta.trustedDepositAmount);
  if (bn(amountText).isLessThanOrEqualTo(0) || meta.trustedDepositAppliedAt) {
    return '0.00';
  }
  if (invoice.status !== 'PAID') return '0.00';
  await query(
    tx,
    'UPDATE "Invoice" SET metadata = metadata || ' +
      'jsonb_build_object(\'trustedDepositAppliedAt\', $1::text), ' +
      '"updatedAt" = $2::timestamp WHERE id = $3 RETURNING id',
    [new Date().toISOString(), wallTime(new Date()), invoiceId],
  );
  const grants = await query(
    tx,
    'UPDATE "PostpaidGrant" SET "depositHeldAmount" = ' +
      '"depositHeldAmount" + $1::numeric, "updatedAt" = $2::timestamp ' +
      'WHERE "tenantId" = $3 AND metric = $4 RETURNING id',
    [amountText, wallTime(new Date()), invoice.tenantId, '*'],
  );
  if (grants.length === 0) {
    // Prisma flags applied + logs, never rolls back the payment;
    // the service logs after commit from this list.
    missing.push({ invoiceId, tenantId: invoice.tenantId, amountText });
  }
  return amountText;
}

/** Self-heal sweep, inlined into the caller's tx (was per-invoice txs). */
async function applyUnappliedPaidDepositsSql(
  tx: PlatformTx,
  tenantId: string,
  missing: MissingGrantApply[],
): Promise<string> {
  const paid = await query<{ id: string; metadata: Record<string, unknown> | null }>(
    tx,
    'SELECT id, metadata FROM "Invoice" WHERE "tenantId" = $1 ' +
      'AND status = $2::"InvoiceStatus" AND metadata->>\'trustedDepositKind\' ' +
      'IN ($3, $4) ORDER BY "createdAt" ASC, id ASC',
    [tenantId, 'PAID', 'initial', 'topup'],
  );
  let applied = bn('0');
  for (const row of paid) {
    if ((row.metadata ?? {}).trustedDepositAppliedAt) continue;
    applied = applied.plus(await applyPaidDepositSql(tx, row.id, missing));
  }
  return text2(applied);
}

/** OPEN deposit invoices not yet applied (never charged twice). */
async function unpaidDepositDueSql(
  tx: PlatformTx,
  tenantId: string,
): Promise<string> {
  const open = await query<{ metadata: Record<string, unknown> | null }>(
    tx,
    'SELECT metadata FROM "Invoice" WHERE "tenantId" = $1 ' +
      'AND status = $2::"InvoiceStatus" AND metadata->>\'trustedDepositKind\' ' +
      'IN ($3, $4)',
    [tenantId, 'OPEN', 'initial', 'topup'],
  );
  let sum = bn('0');
  for (const row of open) {
    const meta = row.metadata ?? {};
    if (meta.trustedDepositAppliedAt) continue;
    sum = sum.plus(metadataMoneyText(meta.trustedDepositAmount));
  }
  return text2(sum);
}

async function trustedGrantRow(
  tx: PlatformTx,
  tenantId: string,
): Promise<BillingRow | null> {
  const rows = await query(
    tx,
    `SELECT ${returning(POSTPAID_GRANT_COLS)} FROM "PostpaidGrant" ` +
      'WHERE "tenantId" = $1 AND metric = $2 LIMIT 1',
    [tenantId, '*'],
  );
  return rows.length === 0 ? null : mapRow(POSTPAID_GRANT_COLS, rows[0]);
}

async function lockTrustedTenant(
  tx: PlatformTx,
  tenantId: string,
): Promise<void> {
  await query(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [
    `billing-trusted:${tenantId}`,
  ]);
}

export interface TrustedStatusShape {
  enabled: boolean;
  depositHeld: number;
  peakMonthly: number;
  requiredDeposit: number;
  unpaidDepositDue: number;
  currency: 'BDT';
  reason: string | null;
  grantedAt: Date | null;
}

async function trustedStatusSql(
  tx: PlatformTx,
  tenantId: string,
): Promise<TrustedStatusShape> {
  const grant = await trustedGrantRow(tx, tenantId);
  const peakText = grant
    ? text2(bn(String(grant.peakMonthlyAmount)))
    : '0.00';
  return {
    enabled: !!grant && !grant.revokedAt,
    depositHeld: grant ? Number(text2(bn(String(grant.depositHeldAmount)))) : 0,
    peakMonthly: Number(peakText),
    requiredDeposit: Number(peakText),
    unpaidDepositDue: grant
      ? Number(await unpaidDepositDueSql(tx, tenantId))
      : 0,
    currency: 'BDT',
    reason: grant?.reason ?? null,
    grantedAt: grant?.createdAt ?? null,
  };
}

export interface EnableTrustedResult {
  grantId: string;
  status: TrustedStatusShape;
  depositDue: number;
  invoice: {
    id: string;
    number: string;
    total: number;
    status: string;
  } | null;
  missingGrantApplies: MissingGrantApply[];
}

export async function enableTrustedRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    initialDeposit: number;
    actorId?: string;
    reason?: string;
  },
): Promise<EnableTrustedResult> {
  const estimateText = moneyText(input.initialDeposit);
  const tenants = await query(
    tx,
    'SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1',
    [input.tenantId],
  );
  if (tenants.length === 0) throw new NotFoundException('Tenant not found');
  await lockTrustedTenant(tx, input.tenantId);
  const missing: MissingGrantApply[] = [];
  await applyUnappliedPaidDepositsSql(tx, input.tenantId, missing);

  const existing = await trustedGrantRow(tx, input.tenantId);
  const peakText = text2(
    BigNumber.maximum(
      existing ? bn(String(existing.peakMonthlyAmount)) : bn('0'),
      bn(estimateText),
    ),
  );
  const now = wallTime(new Date());
  let grant: BillingRow;
  if (existing) {
    const rows = await query(
      tx,
      'UPDATE "PostpaidGrant" SET "revokedAt" = NULL, "revokedById" = NULL, ' +
        '"grantedById" = $1, reason = $2, "peakMonthlyAmount" = $3::numeric, ' +
        `"updatedAt" = $4::timestamp WHERE id = $5 ` +
        `RETURNING ${returning(POSTPAID_GRANT_COLS)}`,
      [
        input.actorId ?? existing.grantedById,
        input.reason ?? existing.reason,
        peakText,
        now,
        existing.id,
      ],
    );
    grant = mapRow(POSTPAID_GRANT_COLS, rows[0]);
  } else {
    const rows = await query(
      tx,
      'INSERT INTO "PostpaidGrant" ("id", "tenantId", "metric", ' +
        '"grantedById", "reason", "revokedAt", "revokedById", ' +
        '"depositHeldAmount", "peakMonthlyAmount", "createdAt", ' +
        '"updatedAt") VALUES ($1, $2, $3, $4, $5, NULL, NULL, 0, ' +
        `$6::numeric, $7::timestamp, $7::timestamp) ` +
        `RETURNING ${returning(POSTPAID_GRANT_COLS)}`,
      [
        randomUUID(),
        input.tenantId,
        '*',
        input.actorId ?? null,
        input.reason ?? null,
        peakText,
        now,
      ],
    );
    grant = mapRow(POSTPAID_GRANT_COLS, rows[0]);
  }

  const heldText = text2(bn(String(grant.depositHeldAmount)));
  const unpaidText = await unpaidDepositDueSql(tx, input.tenantId);
  const dueText = max0Text(
    bn(estimateText).minus(heldText).minus(unpaidText),
  );
  let invoice: EnableTrustedResult['invoice'] = null;
  if (bn(dueText).isGreaterThan(0)) {
    const created = await createDepositInvoiceSql(tx, {
      tenantId: input.tenantId,
      dueText,
      metadata: {
        trustedDepositAmount: Number(dueText),
        trustedDepositKind: 'initial',
        requiredDeposit: Number(estimateText),
      },
      notes:
        'Security deposit for trusted postpaid billing. Held, not revenue: it always equals your highest monthly bill and is refundable on closure after all dues are settled.',
      now: new Date(),
    });
    if (created.status === 'PAID') {
      await applyPaidDepositSql(tx, created.id, missing);
    }
    invoice = {
      id: created.id,
      number: created.number,
      total: Number(created.total),
      status: created.status,
    };
  }
  return {
    grantId: grant.id,
    status: await trustedStatusSql(tx, input.tenantId),
    depositDue: Number(dueText),
    invoice,
    missingGrantApplies: missing,
  };
}

/** Sentinel: no active trusted grant — rollback, service returns null. */
export class TrustedNotEnabledError extends Error {
  constructor() {
    super('Tenant does not have trusted postpaid enabled');
    this.name = 'TrustedNotEnabledError';
  }
}

export interface MonthEndTopUpResult {
  grantId: string;
  requiredDeposit: number;
  depositTopUpDue: number;
  totalDue: number;
  newPeak: number;
  depositHeld: number;
  unpaidDepositDue: number;
  missingGrantApplies: MissingGrantApply[];
}

export async function monthEndTopUpRow(
  tx: PlatformTx,
  tenantId: string,
  monthBill: number,
): Promise<MonthEndTopUpResult> {
  if (typeof monthBill !== 'number' || !Number.isFinite(monthBill)) {
    throw new BadRequestException('Amount must be a finite number');
  }
  await lockTrustedTenant(tx, tenantId);
  const grant = await trustedGrantRow(tx, tenantId);
  if (!grant || grant.revokedAt) throw new TrustedNotEnabledError();
  const missing: MissingGrantApply[] = [];
  await applyUnappliedPaidDepositsSql(tx, tenantId, missing);
  const fresh = await trustedGrantRow(tx, tenantId);
  const heldText = max0Text(bn(String(fresh?.depositHeldAmount ?? '0')));
  const peakText = max0Text(bn(String(fresh?.peakMonthlyAmount ?? '0')));
  const unpaidText = await unpaidDepositDueSql(tx, tenantId);

  // computeTrustedMonthEnd, exact: clamp inputs at 0, round once.
  const billText = max0Text(bn(String(monthBill)));
  const requiredText = text2(BigNumber.maximum(bn(peakText), bn(billText)));
  const topUpText = max0Text(
    bn(requiredText).minus(heldText).minus(unpaidText),
  );
  if (bn(requiredText).isGreaterThan(peakText)) {
    await query(
      tx,
      'UPDATE "PostpaidGrant" SET "peakMonthlyAmount" = $1::numeric, ' +
        '"updatedAt" = $2::timestamp WHERE id = $3 ' +
        'AND "peakMonthlyAmount" < $1::numeric RETURNING id',
      [requiredText, wallTime(new Date()), grant.id],
    );
  }
  return {
    grantId: grant.id,
    requiredDeposit: Number(requiredText),
    depositTopUpDue: Number(topUpText),
    totalDue: Number(text2(bn(billText).plus(topUpText))),
    newPeak: Number(requiredText),
    depositHeld: Number(heldText),
    unpaidDepositDue: Number(unpaidText),
    missingGrantApplies: missing,
  };
}
