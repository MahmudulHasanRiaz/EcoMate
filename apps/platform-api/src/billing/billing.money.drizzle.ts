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
  COUPON_COLS,
  CREDIT_NOTE_COLS,
  INVOICE_COLS,
  INVOICE_LINE_COLS,
  POSTPAID_GRANT_COLS,
  PREPAID_DEPOSIT_COLS,
  QUOTE_COLS,
  REFUND_REQUEST_COLS,
  mapRow,
  selectCols,
  type BillingActor,
  type BillingReadDeps,
  type BillingRow,
} from './billing.drizzle';
import { moneyText } from './billing.writes.drizzle';
import type { ChangePlanRowFn } from './change-plan-row';
import { isOverrideKey } from '../pricing/pricing-document';
import {
  pricingOverrideByKey,
  tenantSlugById,
  upsertPricingOverride,
} from '../pricing/pricing.writes.drizzle';
import { addInterval, type BillingIntervalValue } from './billing-dates';
import { creditTopUpRow as creditEmailTopUpRow } from '../email-balance/email-balance.money.drizzle';
import type { SaasSmtpSettings } from '../email-balance/email-balance.utils';
import { creditTopUpRow as creditSmsTopUpRow } from '../sms-balance/sms-balance.money.drizzle';
import type { SaasSmsSettings } from '../sms-balance/sms-balance.utils';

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
 * closure/purpose 'billing.money' already registered (P6,
 * SUPERADMIN/BILLING, money-only). P8-A flip gates: add SUPPORT
 * to the purpose roles (approveProof guard is SUPERADMIN/
 * BILLING/SUPPORT) and thread the guard actor ({id, role})
 * through billing.controller approve + createInvoice (today
 * they pass only user?.id; the service methods accept the actor
 * as a new trailing param). Until then flag-ON approve/create
 * fails closed on identity (no silent Prisma fallback, no
 * SYSTEM attribution on operator money). No new closure, no
 * env/compose/portainer change: same billing.money flag OFF.
 *
 * CONVERTED (whole-op, no external-service logic inside the tx):
 * - DepositService.review APPROVED: PENDING claim + open-credit
 *   mint + creditNoteId link (amount/currency copied DB-text ->
 *   DB, no JS arithmetic at all; Packet61-E deepens it into a
 *   FOR UPDATE whole-op with exact amountText row=credit-note=
 *   audit before/after, mirror of Packet57-E rejectDeposit).
 * - RefundService.review APPROVED: PENDING claim + open-credit
 *   mint (Packet62-E deepens it into a FOR UPDATE whole-op with
 *   exact amountText row=credit-note=audit before/after, mirror
 *   of Packet61-E approveDeposit / Packet58-E rejectRefund).
 * - BillingService.createCreditNote OPEN branch (no
 *   appliedInvoiceId): tenant check + open-credit mint
 *   (Packet63-E deepens it into a tenant FOR UPDATE whole-op
 *   with exact amountText row=audit, mirror of Packet61/62-E).
 * - BillingService.createCreditNote APPLIED branch:
 *   Packet64-E deepens it into an invoice FOR UPDATE whole-op
 *   with exact amountText row=audit + currency (tenant read
 *   stays unlocked: locking tenant before invoice would invert
 *   approveProof's invoice->tenant lock order).
 * - BillingModeService.enableTrusted whole-op (P6;
 *   Packet65-E deepens it into a grant FOR UPDATE whole-op
 *   with exact initialDeposit/depositDue texts row=audit,
 *   mirror of Packet63/64-E) / monthEndTopUp whole-op (P6;
 *   Packet66-E deepens it likewise: grant FOR UPDATE narrowed
 *   after the paid-deposit sweep, exact monthBill/required/
 *   top-up/held/unpaid texts row=audit).
 * - P8-A paid-effects (33 of the census 40 billing sites):
 *   BillingService.approveProof (6), createInvoice operator
 *   whole-op (1 + numbering 2 + open-credit 4 + settle 2),
 *   createCreditNote APPLIED branch (4), and inside all three
 *   applyPaidInvoiceEffects (3) = applyOneTimePurchaseEffect
 *   (8: claim, LIMIT_INCREASE/RATE_TIER/FEATURE_UNLOCK),
 *   email+SMS creditTopUpRow (P7 PlatformTx forms, settings
 *   snapshots passed in — expiry fields only, no secrets),
 *   applyPaidDeposit (3, exactly-once metadata flag),
 *   subscription extension (METERED anchor) + tenant
 *   reactivation. Validation pre-reads moved in-tx (same
 *   messages/order); mail/refresh/log legs post-commit in the
 *   service. Tenant status re-read in-tx for reactivation
 *   (Prisma used caller pre-read — stronger, divergence).
 *
 * - P9-D: OffersService.applyToInvoice whole-op (discount
 *   recompute + redemption claim + settle + paid effects; operator
 *   actor threaded, tenant self-service SYSTEM job with in-tx
 *   expected-tenant scope) + BillingModeService standalone
 *   applyUnappliedPaidDeposits sweep (gated audit).
 *
 * - P11: ProvisioningService.ensurePurchaseInvoice whole-op
 *   (ensurePurchaseInvoiceRow at the bottom: advisory-locked
 *   exactly-once by signup metadata, in-tx coupon validation,
 *   create+settle -> redemption -> paid effects, SYSTEM job
 *   identity by the caller) + recordRedemptionRow exported as a
 *   caller-tx primitive.
 *
 * PINNED PRISMA (remaining census sites):
 * - OffersService.recordRedemption remaining caller-tx sites
 *   (tenants Prisma tx; provisioning converted P11, jobs
 *   standalone renewal redemption Packet34-D inline dual-path
 *   promoted to the OffersService standalone whole-op
 *   Packet45-E below, jobs delegates).
 * - QuotesService.accept: CONVERTED P9-C (acceptQuoteRow
 *   below, same billing.money closure — pricing override legs
 *   run on this tx via pricing.writes forms, plan change via
 *   the locally-declared changePlanRow(tx) interface; flag ON
 *   without batch B fails closed pre-tx).
 * - BillingModeService trustedGrant/unpaidDepositDue helper
 *   singles (2): fallback + applyPaidDeposit caller-tx legs; SQL
 *   forms run inside enableTrusted/monthEndTopUp, and Packet49-E
 *   deepens disableTrusted into a billing.writes whole-op
 *   (conditional revoke + exact status/audit in one tx, no
 *   split getTrustedStatus re-read).
 * - Standalone InvoiceService.createInvoice/applyDiscount
 *   (Packet32-D), settleInvoice (Packet42-E whole-op below),
 *   applyOpenCredit (Packet43-E whole-op below),
 *   BillingModeService.applyPaidDeposit (Packet44-E whole-op
 *   below), OffersService.recordRedemption (Packet45-E
 *   whole-op below), BillingService.applyOneTimePurchaseEffect
 *   (Packet46-E whole-op below) and
 *   BillingService.applyPaidInvoiceEffects (Packet47-E whole-op
 *   below; settings snapshots + transitioned semantics kept)
 *   dual-path when identity threaded.
 *   Remaining caller-tx primitive nextInvoiceNumber
 *   (pricing/provisioning/tenants/offers txs): SQL form
 *   exists here only as an in-closure step, never split-tx;
 *   Packet48-E serialises it per month (advisory xact lock)
 *   inside every SQL whole-op that numbers an invoice.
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
 * shape and unique-constraint backstop, Packet48-E adds a
 * per-month advisory xact lock so concurrent SQL creators get
 * consecutive numbers instead of one P2002 collision (no
 * silent renumber; Prisma caller-tx legs unchanged).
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

export interface ApproveDepositWholeOpResult {
  deposit: BillingRow;
  creditNote: BillingRow;
  /** Exact 2dp text of the locked row amount; audit reuses it. */
  amountText: string;
  currency: string;
}

/**
 * Packet61-E: DepositService.review APPROVED branch whole-op
 * deepen (mirror of Packet57-E rejectDeposit, its counterpart).
 * The deposit row is read FOR UPDATE inside the billing.money
 * tx with narrowed columns only (never transactionId/methodId/
 * creditNoteId/rejectionReason), so a concurrent rejectDeposit
 * whole-op (billing.writes, same row) blocks on the lock and
 * then re-evaluates PENDING to the already-decided 409 instead
 * of racing this approve — and vice versa — previously an
 * unlocked pre-read then conditional claim. The stored amount
 * (numeric(12,2)) is taken as exact bignumber text rounded
 * ONCE HALF_UP 2dp; that same text is bound into the minted
 * credit note (identical to the DB-text copy for a 12,2 column)
 * and returned for the caller's D1 audit descriptor in-tx
 * fail-closed (row amount = credit-note amount = audit amount,
 * before/after status + currency) — previously the audit
 * carried Number(deposit.amount) float, no before/status/
 * currency. The PENDING conditional claim is kept as defence
 * in depth; RETURNING keeps the existing response row shapes.
 * Existing billing.money closure/purpose only, flag OFF.
 * Prisma leg byte-identical. Validation order/messages kept:
 * 404, already-decided 409.
 */
export async function approveDepositWholeOpRow(
  tx: PlatformTx,
  id: string,
  reviewerId: string | undefined,
): Promise<ApproveDepositWholeOpResult> {
  const existing = await query<{
    tenantId: string;
    amount: string;
    currency: string;
    status: string;
  }>(
    tx,
    'SELECT "tenantId", amount::text AS amount, currency, status ' +
      'FROM "PrepaidDeposit" WHERE id = $1 LIMIT 1 FOR UPDATE',
    [id],
  );
  const deposit = existing[0];
  if (!deposit) throw new NotFoundException('Deposit not found');
  if (deposit.status !== 'PENDING') {
    throw new ConflictException('This deposit has already been decided');
  }
  const amountText = text2(bn(deposit.amount));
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
  // Exact amountText (above) bound DB-text -> DB: no float.
  const creditNote = await insertCreditNote(tx, {
    tenantId: deposit.tenantId,
    amountText,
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
    amountText,
    currency: deposit.currency,
  };
}

/** Row-only shape kept for existing golden callers (P6-A). */
export async function approveDepositRow(
  tx: PlatformTx,
  id: string,
  reviewerId: string | undefined,
): Promise<{ deposit: BillingRow; creditNote: BillingRow }> {
  const { deposit, creditNote } = await approveDepositWholeOpRow(
    tx,
    id,
    reviewerId,
  );
  return { deposit, creditNote };
}

export interface ApproveRefundWholeOpResult {
  request: BillingRow;
  creditNote: BillingRow;
  /** Exact 2dp text of the locked row amount; audit reuses it. */
  amountText: string;
  currency: string;
}

/**
 * Packet62-E: RefundService.review APPROVED branch whole-op
 * deepen (mirror of Packet61-E approveDeposit, its deposit
 * counterpart, and Packet58-E rejectRefund). The refund row is
 * read FOR UPDATE inside the billing.money tx with narrowed
 * columns only (never reason/subscriptionId/invoiceId/
 * rejectionReason), so a concurrent rejectRefund whole-op
 * (billing.writes, same row) blocks on the lock and then
 * re-evaluates PENDING to the already-decided 409 instead of
 * racing this approve — and vice versa — previously an
 * unlocked pre-read then conditional claim. The stored amount
 * (numeric(12,2)) is taken as exact bignumber text rounded
 * ONCE HALF_UP 2dp; that same text is bound into the minted
 * credit note (identical to the DB-text copy for a 12,2 column)
 * and returned for the caller's D1 audit descriptor in-tx
 * fail-closed (row amount = credit-note amount = audit amount,
 * before/after status + currency) — previously the audit
 * carried Number(request.amount) float, no before/status/
 * currency. The PENDING conditional claim is kept as defence
 * in depth; RETURNING keeps the existing response row shapes.
 * Existing billing.money closure/purpose only, flag OFF.
 * Prisma leg byte-identical. Validation order/messages kept:
 * 404, already-decided 409.
 */
export async function approveRefundWholeOpRow(
  tx: PlatformTx,
  id: string,
  reviewerId: string | undefined,
): Promise<ApproveRefundWholeOpResult> {
  const existing = await query<{
    tenantId: string;
    amount: string;
    currency: string;
    status: string;
  }>(
    tx,
    'SELECT "tenantId", amount::text AS amount, currency, status ' +
      'FROM "RefundRequest" WHERE id = $1 LIMIT 1 FOR UPDATE',
    [id],
  );
  const request = existing[0];
  if (!request) throw new NotFoundException('Refund request not found');
  if (request.status !== 'PENDING') {
    throw new ConflictException(
      'This refund request has already been decided',
    );
  }
  const amountText = text2(bn(request.amount));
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
  // Exact amountText (above) bound DB-text -> DB: no float.
  const creditNote = await insertCreditNote(tx, {
    tenantId: request.tenantId,
    amountText,
    currency: request.currency,
    reason: `Refund approved (request ${id})`,
    appliedInvoiceId: null,
  });
  return {
    request: mapRow(REFUND_REQUEST_COLS, claimed[0]),
    creditNote,
    amountText,
    currency: request.currency,
  };
}

/** Row-only shape kept for existing golden callers (P6-A). */
export async function approveRefundRow(
  tx: PlatformTx,
  id: string,
  reviewerId: string | undefined,
): Promise<{ request: BillingRow; creditNote: BillingRow }> {
  const { request, creditNote } = await approveRefundWholeOpRow(
    tx,
    id,
    reviewerId,
  );
  return { request, creditNote };
}

// ── open credit note mint (applied branch: paid effects below) ──────

export interface CreateOpenCreditNoteWholeOpResult {
  note: BillingRow;
  /** Exact 2dp text bound into the note row; audit reuses it. */
  amountText: string;
  currency: string;
}

/**
 * Packet63-E: BillingService.createCreditNote OPEN branch
 * (no appliedInvoiceId) whole-op deepen (mirror of
 * Packet61-E approveDeposit / Packet62-E approveRefund, the
 * other open-credit mints). The tenant row is read FOR UPDATE
 * inside the billing.money tx with narrowed columns only
 * (id/name/slug, the Prisma include shape; never status or
 * any other tenant column), so a concurrent tenant lifecycle
 * whole-op on the same row serialises against this mint
 * instead of racing an unlocked existence check — previously
 * an unlocked pre-read then insert. The DTO amount enters
 * exact bignumber via moneyText, rounded ONCE HALF_UP 2dp;
 * that same text is bound into the minted credit note and
 * returned for the caller's D1 audit descriptor in-tx
 * fail-closed (note row amount = audit amount, currency
 * normalised once) — previously the audit carried
 * String(dto.amount) (e.g. '10.5' for a '10.50' row, and the
 * unrounded text for invalid >2dp input) with no currency.
 * No idempotency is invented: two concurrent open mints both
 * land, serialised by the tenant lock, exactly as Prisma
 * minted both. Existing billing.money closure/purpose only,
 * flag OFF. Prisma leg byte-identical. Validation
 * order/messages kept: tenant 404 before insert.
 */
export async function createOpenCreditNoteWholeOpRow(
  tx: PlatformTx,
  dto: {
    tenantId: string;
    amount: number;
    currency?: string;
    reason: string;
  },
): Promise<CreateOpenCreditNoteWholeOpResult> {
  const tenants = await query<{ id: string; name: string; slug: string }>(
    tx,
    'SELECT id, name, slug FROM "Tenant" WHERE id = $1 LIMIT 1 FOR UPDATE',
    [dto.tenantId],
  );
  const tenant = tenants[0];
  if (!tenant) throw new NotFoundException('Tenant not found');
  const amountText = moneyText(dto.amount);
  const currency = (dto.currency || 'BDT').toUpperCase();
  const note = await insertCreditNote(tx, {
    tenantId: dto.tenantId,
    amountText,
    currency,
    reason: dto.reason.trim(),
    appliedInvoiceId: null,
  });
  // Prisma include shape: tenant + appliedInvoice relations last.
  note.tenant = tenant;
  note.appliedInvoice = null;
  return { note, amountText, currency };
}

/** Row-only shape kept for existing golden callers (P6-A). */
export async function createOpenCreditNoteRow(
  tx: PlatformTx,
  dto: {
    tenantId: string;
    amount: number;
    currency?: string;
    reason: string;
  },
): Promise<BillingRow> {
  const { note } = await createOpenCreditNoteWholeOpRow(tx, dto);
  return note;
}

// ── invoice primitives (in-closure steps only, see header) ──────────

/**
 * InvoiceService.nextInvoiceNumber shape: count + candidate probe.
 * Packet48-E deepening (last caller-tx primitive in the census):
 * a per-month pg_advisory_xact_lock serialises numbering across
 * concurrent whole-ops (standalone createInvoice/applyDiscount
 * companions, billing createInvoice, deposit, ensurePurchase) —
 * the lock is held to COMMIT, so the count below always includes
 * every previously numbered invoice and two concurrent creators
 * get consecutive numbers instead of colliding on the unique
 * constraint (Prisma raced count+probe into a P2002 for one of
 * them; stronger, same numbers otherwise, unique constraint stays
 * the backstop). Lock order: numbering is always the last lock
 * taken (after tenant/signup advisory locks, row FOR UPDATEs), so
 * no lock-order inversion. Caller-tx Prisma legs keep the Prisma
 * primitive byte-identical — never split across pools.
 */
async function nextInvoiceNumberSql(
  tx: PlatformTx,
  now: Date,
): Promise<string> {
  const prefix = `INV-${String(now.getFullYear()).slice(2)}${String(
    now.getMonth() + 1,
  ).padStart(2, '0')}-`;
  await query(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [
    `billing-invoice-number:${prefix}`,
  ]);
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
): Promise<
  BalanceText & { status: string; number: string; tenantId: string }
> {
  const rows = await query<{
    total: string;
    status: string;
    number: string;
    tenantId: string;
    paid: string;
    credit: string;
  }>(
    tx,
    'SELECT i.total::text AS total, i.status::text AS status, i.number, ' +
      'i."tenantId", ' +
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
    tenantId: row.tenantId,
  };
}

/** InvoiceService.applyOpenCredit shape: oldest-first claim + split. */
async function applyOpenCreditSql(
  tx: PlatformTx,
  tenantId: string,
  invoiceId: string,
): Promise<{
  appliedText: string;
  tenantId: string;
  number: string;
  remainingBeforeText: string;
}> {
  const balance = await invoiceBalanceSql(tx, invoiceId);
  let remaining = bn(balance.remainingText);
  const head = {
    tenantId: balance.tenantId,
    number: balance.number,
    remainingBeforeText: balance.remainingText,
  };
  if (remaining.isLessThanOrEqualTo(0)) {
    return { appliedText: '0.00', ...head };
  }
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
  return { appliedText: text2(applied), ...head };
}

/** InvoiceService.settleInvoice shape: OPEN + remaining 0 -> PAID. */
async function settleInvoiceSql(
  tx: PlatformTx,
  invoiceId: string,
  now: Date,
): Promise<
  BalanceText & {
    status: string;
    statusBefore: string;
    tenantId: string;
    transitioned: boolean;
  }
> {
  const balance = await invoiceBalanceSql(tx, invoiceId);
  let status = balance.status;
  let transitioned = false;
  if (status === 'OPEN' && bn(balance.remainingText).isLessThanOrEqualTo(0)) {
    const rows = await query(
      tx,
      'UPDATE "Invoice" SET status = $1::"InvoiceStatus", ' +
        '"paidAt" = $2::timestamp, "updatedAt" = $3::timestamp ' +
        'WHERE id = $4 AND status = $5::"InvoiceStatus" RETURNING id',
      ['PAID', wallTime(now), wallTime(now), invoiceId, 'OPEN'],
    );
    if (rows.length > 0) {
      status = 'PAID';
      transitioned = true;
    } else {
      // Concurrent settler won; report the row's real status.
      const fresh = await invoiceBalanceSql(tx, invoiceId);
      status = fresh.status;
    }
  }
  return { ...balance, status, statusBefore: balance.status, transitioned };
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

export interface EnableTrustedWholeOpResult extends EnableTrustedResult {
  /** Exact 2dp estimate bound as peak floor; audit reuses it. */
  initialDepositText: string;
  /** Exact 2dp due bound into the deposit invoice; audit reuses it. */
  depositDueText: string;
  /** Exact 2dp peak persisted on the grant row. */
  peakMonthlyText: string;
}

/**
 * Packet65-E: BillingModeService.enableTrusted whole-op deepen
 * (mirror of Packet63-E open / Packet64-E applied credit-note
 * mints). The existing '*' grant row is read FOR UPDATE inside
 * the billing.money tx with narrowed columns only (id/held/peak
 * as ::text — never grantedById/reason/revokedById; the Prisma
 * leg's grantedById/reason fallbacks on reactivation are
 * COALESCE in the UPDATE, so the pre-read never needs them),
 * after the per-tenant advisory lock + paid-deposit self-heal
 * sweep, so a concurrent revoke/disableTrusted/grant on the
 * same row blocks on the lock and then re-evaluates instead of
 * racing an unlocked read-modify-write — previously the grant
 * was read unlocked full-width and only the advisory lock
 * serialised enable-vs-enable/month-end. The tenant existence
 * read stays unlocked narrowed (id only; locking tenant first
 * would invert approveProof's invoice->tenant lock order).
 * Exact bignumber texts rounded ONCE HALF_UP 2dp: the estimate
 * text is the peak floor bound into the grant row, the due
 * text (estimate - held - unpaid, clamped 0) is bound into
 * the deposit invoice total/line, and both are returned for
 * the caller's D1 audit descriptor in-tx fail-closed (row =
 * audit) — previously the audit recomputed
 * Number(moneyText(initialDeposit)) in the service and carried
 * depositDue as a JS number. Return shape keeps Prisma's
 * numbers (depositDue/invoice.total/status) after exact
 * arithmetic. No idempotency invented: re-enable with the
 * same estimate still invoices nothing (held/unpaid cover
 * it), a higher estimate invoices only the difference.
 * Existing billing.money closure/purpose only, flag OFF.
 * Prisma leg byte-identical. Validation order/messages kept:
 * estimate guard, then tenant 404 before lock/sweep.
 */
export async function enableTrustedWholeOpRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    initialDeposit: number;
    actorId?: string;
    reason?: string;
  },
): Promise<EnableTrustedWholeOpResult> {
  if (!Number.isFinite(input.initialDeposit) || input.initialDeposit < 0) {
    throw new BadRequestException(
      'Initial deposit must be a number of 0 or more',
    );
  }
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

  const existingRows = await query<{
    id: string;
    depositHeldAmount: string;
    peakMonthlyAmount: string;
  }>(
    tx,
    'SELECT id, "depositHeldAmount"::text AS "depositHeldAmount", ' +
      '"peakMonthlyAmount"::text AS "peakMonthlyAmount" ' +
      'FROM "PostpaidGrant" WHERE "tenantId" = $1 AND metric = $2 ' +
      'LIMIT 1 FOR UPDATE',
    [input.tenantId, '*'],
  );
  const existing = existingRows[0];
  const peakText = text2(
    BigNumber.maximum(
      existing ? bn(existing.peakMonthlyAmount) : bn('0'),
      bn(estimateText),
    ),
  );
  const now = wallTime(new Date());
  let grant: { id: string; depositHeldAmount: string };
  if (existing) {
    const rows = await query<{ id: string; depositHeldAmount: string }>(
      tx,
      'UPDATE "PostpaidGrant" SET "revokedAt" = NULL, "revokedById" = NULL, ' +
        '"grantedById" = COALESCE($1, "grantedById"), ' +
        'reason = COALESCE($2, reason), "peakMonthlyAmount" = $3::numeric, ' +
        '"updatedAt" = $4::timestamp WHERE id = $5 ' +
        'RETURNING id, "depositHeldAmount"::text AS "depositHeldAmount"',
      [input.actorId ?? null, input.reason ?? null, peakText, now, existing.id],
    );
    grant = rows[0];
  } else {
    const rows = await query<{ id: string; depositHeldAmount: string }>(
      tx,
      'INSERT INTO "PostpaidGrant" ("id", "tenantId", "metric", ' +
        '"grantedById", "reason", "revokedAt", "revokedById", ' +
        '"depositHeldAmount", "peakMonthlyAmount", "createdAt", ' +
        '"updatedAt") VALUES ($1, $2, $3, $4, $5, NULL, NULL, 0, ' +
        '$6::numeric, $7::timestamp, $7::timestamp) ' +
        'RETURNING id, "depositHeldAmount"::text AS "depositHeldAmount"',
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
    grant = rows[0];
  }

  const heldText = text2(bn(grant.depositHeldAmount));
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
    initialDepositText: estimateText,
    depositDueText: dueText,
    peakMonthlyText: peakText,
  };
}

/** Legacy shape kept for existing golden/unit callers (P6-A). */
export async function enableTrustedRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    initialDeposit: number;
    actorId?: string;
    reason?: string;
  },
): Promise<EnableTrustedResult> {
  const {
    initialDepositText: _initialDepositText,
    depositDueText: _depositDueText,
    peakMonthlyText: _peakMonthlyText,
    ...result
  } = await enableTrustedWholeOpRow(tx, input);
  return result;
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

export interface MonthEndTopUpWholeOpResult extends MonthEndTopUpResult {
  /** Exact 2dp texts bound into the peak row; audit reuses them. */
  monthBillText: string;
  requiredDepositText: string;
  depositTopUpDueText: string;
  totalDueText: string;
  depositHeldText: string;
  unpaidDepositDueText: string;
}

/**
 * Packet66-E: BillingModeService.monthEndTopUp whole-op deepen
 * (mirror of Packet65-E enableTrusted, its pair). Previously
 * the '*' grant was read unlocked full-width twice
 * (grantedById/reason/revokedById selected, never used) and
 * the D1 audit carried raw monthBill + JS-number amounts.
 * Now: narrowed existence probe (id/revokedAt only) so the
 * not-enabled sentinel still fires before any sweep side
 * effect, paid-deposit self-heal sweep next (invoice FOR
 * UPDATE -> grant held increment: locking the grant first
 * would invert approveProof's invoice->grant lock order),
 * then the grant row FOR UPDATE narrowed (id/held/peak
 * ::text + revokedAt) with revoked re-checked under the lock
 * — a concurrent disableTrusted committing during the sweep
 * rolls the whole op back via the sentinel instead of
 * raising the peak on a revoked grant. Exact bignumber
 * texts rounded ONCE HALF_UP 2dp (computeTrustedMonthEnd
 * clamp-at-0 parity): requiredText is bound into the peak
 * row (conditional peak < required claim kept, 0 rows under
 * the lock fails closed) and every audit amount reuses the
 * same texts (row = audit) in-tx fail-closed. Return shape
 * keeps Prisma's numbers after exact arithmetic. No
 * idempotency invented: a recomputed month-end returns the
 * same top-up (caller's invoice-existence guard owns
 * exactly-once invoicing, as Prisma). Existing billing.money
 * closure/purpose only, flag OFF. Prisma leg byte-identical.
 */
export async function monthEndTopUpWholeOpRow(
  tx: PlatformTx,
  tenantId: string,
  monthBill: number,
): Promise<MonthEndTopUpWholeOpResult> {
  if (typeof monthBill !== 'number' || !Number.isFinite(monthBill)) {
    throw new BadRequestException('Amount must be a finite number');
  }
  await lockTrustedTenant(tx, tenantId);
  const probe = await query<{ id: string; revokedAt: string | null }>(
    tx,
    'SELECT id, "revokedAt" FROM "PostpaidGrant" ' +
      'WHERE "tenantId" = $1 AND metric = $2 LIMIT 1',
    [tenantId, '*'],
  );
  if (probe.length === 0 || probe[0].revokedAt) {
    throw new TrustedNotEnabledError();
  }
  const missing: MissingGrantApply[] = [];
  await applyUnappliedPaidDepositsSql(tx, tenantId, missing);
  const locked = await query<{
    id: string;
    revokedAt: string | null;
    depositHeldAmount: string;
    peakMonthlyAmount: string;
  }>(
    tx,
    'SELECT id, "revokedAt", ' +
      '"depositHeldAmount"::text AS "depositHeldAmount", ' +
      '"peakMonthlyAmount"::text AS "peakMonthlyAmount" ' +
      'FROM "PostpaidGrant" WHERE "tenantId" = $1 AND metric = $2 ' +
      'LIMIT 1 FOR UPDATE',
    [tenantId, '*'],
  );
  const grant = locked[0];
  if (!grant || grant.revokedAt) throw new TrustedNotEnabledError();
  const heldText = max0Text(bn(grant.depositHeldAmount));
  const peakText = max0Text(bn(grant.peakMonthlyAmount));
  const unpaidText = await unpaidDepositDueSql(tx, tenantId);

  // computeTrustedMonthEnd, exact: clamp inputs at 0, round once.
  const billText = max0Text(bn(String(monthBill)));
  const requiredText = text2(BigNumber.maximum(bn(peakText), bn(billText)));
  const topUpText = max0Text(
    bn(requiredText).minus(heldText).minus(unpaidText),
  );
  const totalDueText = text2(bn(billText).plus(topUpText));
  if (bn(requiredText).isGreaterThan(peakText)) {
    const updated = await query(
      tx,
      'UPDATE "PostpaidGrant" SET "peakMonthlyAmount" = $1::numeric, ' +
        '"updatedAt" = $2::timestamp WHERE id = $3 ' +
        'AND "peakMonthlyAmount" < $1::numeric RETURNING id',
      [requiredText, wallTime(new Date()), grant.id],
    );
    if (updated.length === 0) {
      throw new ConflictException(
        'Trusted postpaid peak changed during month-end top-up',
      );
    }
  }
  return {
    grantId: grant.id,
    requiredDeposit: Number(requiredText),
    depositTopUpDue: Number(topUpText),
    totalDue: Number(totalDueText),
    newPeak: Number(requiredText),
    depositHeld: Number(heldText),
    unpaidDepositDue: Number(unpaidText),
    missingGrantApplies: missing,
    monthBillText: billText,
    requiredDepositText: requiredText,
    depositTopUpDueText: topUpText,
    totalDueText,
    depositHeldText: heldText,
    unpaidDepositDueText: unpaidText,
  };
}

/** Legacy shape kept for existing golden/unit callers (P6-A). */
export async function monthEndTopUpRow(
  tx: PlatformTx,
  tenantId: string,
  monthBill: number,
): Promise<MonthEndTopUpResult> {
  const {
    monthBillText: _monthBillText,
    requiredDepositText: _requiredDepositText,
    depositTopUpDueText: _depositTopUpDueText,
    totalDueText: _totalDueText,
    depositHeldText: _depositHeldText,
    unpaidDepositDueText: _unpaidDepositDueText,
    ...result
  } = await monthEndTopUpWholeOpRow(tx, tenantId, monthBill);
  return result;
}

// ── paid-invoice effects (P8-A: whole-op entry points below) ────────

/**
 * Settings the email/SMS creditTopUpRow helpers need (expiry
 * computation only — no secret fields exist on either shape).
 * The service passes SettingsService.getSaasSmtp()/getSaasSms()
 * snapshots, exactly what the Prisma creditTopUp reads in-tx.
 */
export interface PaidEffectsSettings {
  email: SaasSmtpSettings;
  sms: SaasSmsSettings;
}

export interface PaidInvoiceEffectsResult {
  purchaseApplied: { id: string; type: string } | null;
  extended: { currentPeriodStart: Date; currentPeriodEnd: Date } | null;
  reactivated: boolean;
  /**
   * Packet47-E additive mutation legs (whole-op audit gating):
   * top-up claims won by this tx, else null. In-closure callers
   * ignore them; the service return shape stays the 3-field
   * Prisma shape.
   */
  emailTopUp: { topUpId: string; emailsGranted: number } | null;
  smsTopUp: { topUpId: string; smsGranted: number } | null;
  /** Exact trusted-deposit text applied by this tx ('0.00' = none). */
  depositAppliedText: string;
  /** applyPaidDeposit no-grant rows; service logs post-commit. */
  missingGrantApplies: MissingGrantApply[];
  /** LIMIT_INCREASE keys skipped as plan-unlimited; service logs. */
  skippedUnlimitedLimits: Array<{ purchaseId: string; key: string; delta: number }>;
}

interface InvoiceEffectRow {
  id: string;
  tenantId: string;
  number: string;
  status: string;
  kind: string;
  subscriptionId: string | null;
  periodStart: Date | null;
  periodEnd: Date | null;
}

async function invoiceEffectRow(
  tx: PlatformTx,
  invoiceId: string,
  forUpdate = false,
): Promise<InvoiceEffectRow | null> {
  const rows = await query<Record<string, unknown>>(
    tx,
    'SELECT id, "tenantId", number, status::text AS status, ' +
      'kind::text AS kind, "subscriptionId", ' +
      '("periodStart" AT TIME ZONE \'UTC\') AS "periodStart", ' +
      '("periodEnd" AT TIME ZONE \'UTC\') AS "periodEnd" ' +
      `FROM "Invoice" WHERE id = $1 LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
    [invoiceId],
  );
  const row = rows[0];
  if (!row) return null;
  const toDateOrNull = (value: unknown): Date | null =>
    value === null || value === undefined
      ? null
      : value instanceof Date
        ? value
        : new Date(`${String(value).replace(' ', 'T')}Z`);
  return {
    id: String(row.id),
    tenantId: String(row.tenantId),
    number: String(row.number),
    status: String(row.status),
    kind: String(row.kind),
    subscriptionId: (row.subscriptionId as string | null) ?? null,
    periodStart: toDateOrNull(row.periodStart),
    periodEnd: toDateOrNull(row.periodEnd),
  };
}

/**
 * RATE_TIER per-order rate exact text: Decimal(12,4), bignumber
 * from the effect JSON number's shortest round-trip text, rounded
 * ONCE HALF_UP at 4dp (DEC-13). Null = Prisma no-op (non-number,
 * non-finite or negative rate leaves the override untouched).
 */
export function perOrderRateText(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return bn(String(value))
    .decimalPlaces(4, BigNumber.ROUND_HALF_UP)
    .toFixed(4);
}

/**
 * BillingService.applyOneTimePurchaseEffect shape: conditional
 * PENDING/PAID claim, then LIMIT_INCREASE (additive override,
 * plan-unlimited keys skipped), RATE_TIER (per_order_rate
 * override, Decimal(12,4) exact text), FEATURE_UNLOCK (snapshot
 * union). Upserts use the (tenantId,key) unique conflict target.
 */
async function applyOneTimePurchaseEffectSql(
  tx: PlatformTx,
  invoiceId: string,
  now: Date,
  skipped: PaidInvoiceEffectsResult['skippedUnlimitedLimits'],
): Promise<{ id: string; type: string } | null> {
  const purchases = await query<{
    id: string;
    tenantId: string;
    subscriptionId: string | null;
    type: string;
    feeKey: string;
    effect: Record<string, unknown> | null;
    status: string;
  }>(
    tx,
    'SELECT id, "tenantId", "subscriptionId", type::text AS type, ' +
      '"feeKey", effect, status::text AS status FROM "TenantPurchase" ' +
      'WHERE "invoiceId" = $1 LIMIT 1',
    [invoiceId],
  );
  const purchase = purchases[0];
  if (!purchase) return null;
  if (purchase.status !== 'PENDING' && purchase.status !== 'PAID') {
    return null;
  }
  const claimed = await query(
    tx,
    'UPDATE "TenantPurchase" SET status = $1::"PurchaseStatus", ' +
      '"appliedAt" = $2::timestamp, "updatedAt" = $2::timestamp ' +
      'WHERE id = $3 AND status IN ($4::"PurchaseStatus", $5::"PurchaseStatus") ' +
      'RETURNING id',
    ['APPLIED', wallTime(now), purchase.id, 'PENDING', 'PAID'],
  );
  if (claimed.length === 0) return null;

  const effect = (purchase.effect ?? {}) as {
    limits?: Record<string, unknown>;
    perOrderRate?: unknown;
    features?: unknown;
  };
  const note = `one-time purchase ${purchase.feeKey}`;

  if (purchase.type === 'LIMIT_INCREASE' && purchase.subscriptionId) {
    const subs = await query<{ limits: Record<string, unknown> | null }>(
      tx,
      'SELECT pv.limits FROM "Subscription" s ' +
        'JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
        'WHERE s.id = $1 LIMIT 1',
      [purchase.subscriptionId],
    );
    const planLimits = subs[0]?.limits ?? {};
    for (const [key, deltaRaw] of Object.entries(effect.limits ?? {})) {
      const delta =
        typeof deltaRaw === 'number' && Number.isInteger(deltaRaw)
          ? deltaRaw
          : 0;
      if (delta <= 0) continue;
      const existing = await query<{ value: number }>(
        tx,
        'SELECT value FROM "TenantLimitOverride" ' +
          'WHERE "tenantId" = $1 AND key = $2 LIMIT 1',
        [purchase.tenantId, key],
      );
      const planValue = planLimits[key];
      const effective =
        existing.length > 0
          ? existing[0].value
          : typeof planValue === 'number' && Number.isFinite(planValue)
            ? Math.floor(planValue)
            : null;
      if (effective === null) {
        skipped.push({ purchaseId: purchase.id, key, delta });
        continue;
      }
      const nowText = wallTime(new Date());
      await query(
        tx,
        'INSERT INTO "TenantLimitOverride" ("id", "tenantId", "key", ' +
          '"value", "note", "createdAt", "updatedAt") VALUES ' +
          '($1, $2, $3, $4, $5, $6::timestamp, $6::timestamp) ' +
          'ON CONFLICT ("tenantId", "key") DO UPDATE SET ' +
          'value = EXCLUDED.value, note = EXCLUDED.note, ' +
          '"updatedAt" = EXCLUDED."updatedAt" RETURNING id',
        [randomUUID(), purchase.tenantId, key, effective + delta, note, nowText],
      );
    }
  }

  if (purchase.type === 'RATE_TIER') {
    const rateText = perOrderRateText(effect.perOrderRate);
    if (rateText !== null) {
      const nowText = wallTime(new Date());
      await query(
        tx,
        'INSERT INTO "TenantPricingOverride" ("id", "tenantId", "key", ' +
          '"value", "note", "createdAt", "updatedAt") VALUES ' +
          '($1, $2, $3, $4::numeric, $5, $6::timestamp, $6::timestamp) ' +
          'ON CONFLICT ("tenantId", "key") DO UPDATE SET ' +
          'value = EXCLUDED.value, note = EXCLUDED.note, ' +
          '"updatedAt" = EXCLUDED."updatedAt" RETURNING id',
        [randomUUID(), purchase.tenantId, 'per_order_rate', rateText, note, nowText],
      );
    }
  }

  if (purchase.type === 'FEATURE_UNLOCK' && purchase.subscriptionId) {
    const features = Array.isArray(effect.features)
      ? effect.features.filter(
          (feature): feature is string => typeof feature === 'string',
        )
      : [];
    if (features.length > 0) {
      const subs = await query<{
        entitlementsSnapshot: Record<string, unknown> | null;
      }>(
        tx,
        'SELECT "entitlementsSnapshot" FROM "Subscription" ' +
          'WHERE id = $1 LIMIT 1 FOR UPDATE',
        [purchase.subscriptionId],
      );
      if (subs.length > 0) {
        const snapshot = subs[0].entitlementsSnapshot ?? {};
        const current = Array.isArray(snapshot.features)
          ? snapshot.features.filter(
              (feature): feature is string => typeof feature === 'string',
            )
          : [];
        const merged = [...new Set([...current, ...features])];
        await query(
          tx,
          'UPDATE "Subscription" SET "entitlementsSnapshot" = $1::jsonb, ' +
            '"updatedAt" = $2::timestamp WHERE id = $3 RETURNING id',
          [
            JSON.stringify({
              ...snapshot,
              features: merged,
              changedAt: now.toISOString(),
            }),
            wallTime(new Date()),
            purchase.subscriptionId,
          ],
        );
      }
    }
  }

  return { id: purchase.id, type: purchase.type };
}

/**
 * BillingService.applyPaidInvoiceEffects shape, in this tx:
 * purchase effect, email/SMS top-up credit (PlatformTx forms from
 * P7), trusted-deposit apply on transition, subscription
 * extension (METERED anchor rule), tenant reactivation mirror.
 * Tenant status is re-read in-tx (Prisma used the caller's
 * pre-read; in-tx is the same-or-fresher value under READ
 * COMMITTED and cannot reactivate a tenant suspended after the
 * pre-read — stronger guard, noted as divergence).
 */
export async function applyPaidInvoiceEffectsRow(
  tx: PlatformTx,
  invoice: InvoiceEffectRow,
  now: Date,
  transitioned: boolean,
  settings: PaidEffectsSettings,
): Promise<PaidInvoiceEffectsResult> {
  const skipped: PaidInvoiceEffectsResult['skippedUnlimitedLimits'] = [];
  const purchaseApplied = await applyOneTimePurchaseEffectSql(
    tx,
    invoice.id,
    now,
    skipped,
  );
  const emailTopUp = await creditEmailTopUpRow(tx, {
    invoice: { id: invoice.id, status: 'PAID', number: invoice.number },
    settings: settings.email,
    now,
  });
  const smsTopUp = await creditSmsTopUpRow(
    tx,
    { id: invoice.id, status: 'PAID', number: invoice.number },
    settings.sms,
  );
  const missing: MissingGrantApply[] = [];
  let depositAppliedText = '0.00';
  if (transitioned) {
    depositAppliedText = await applyPaidDepositSql(tx, invoice.id, missing);
  }

  let extended: PaidInvoiceEffectsResult['extended'] = null;
  if (
    transitioned &&
    invoice.subscriptionId &&
    invoice.kind !== 'ONE_TIME' &&
    invoice.kind !== 'TOPUP'
  ) {
    const subs = await query<Record<string, unknown>>(
      tx,
      'SELECT s.id, ("currentPeriodEnd" AT TIME ZONE \'UTC\') AS "currentPeriodEnd", ' +
        'pv.interval::text AS interval, pv."intervalDays", pv.features, pv.limits ' +
        'FROM "Subscription" s ' +
        'JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
        'WHERE s.id = $1 LIMIT 1 FOR UPDATE OF s',
      [invoice.subscriptionId],
    );
    const subscription = subs[0];
    if (subscription) {
      const currentPeriodEnd =
        subscription.currentPeriodEnd instanceof Date
          ? subscription.currentPeriodEnd
          : new Date(
              `${String(subscription.currentPeriodEnd).replace(' ', 'T')}Z`,
            );
      let periodStart: Date;
      let periodEnd: Date;
      if (invoice.kind === 'METERED') {
        const anchor = invoice.periodEnd ?? currentPeriodEnd;
        periodStart = anchor > currentPeriodEnd ? anchor : currentPeriodEnd;
        periodEnd = addInterval(
          periodStart,
          subscription.interval as BillingIntervalValue,
          (subscription.intervalDays as number | null) ?? null,
        );
      } else {
        periodStart =
          invoice.periodStart ??
          (currentPeriodEnd > now ? currentPeriodEnd : now);
        periodEnd =
          invoice.periodEnd ??
          addInterval(
            periodStart,
            subscription.interval as BillingIntervalValue,
            (subscription.intervalDays as number | null) ?? null,
          );
      }
      await query(
        tx,
        'UPDATE "Subscription" SET status = $1::"SubscriptionStatus", ' +
          '"currentPeriodStart" = $2::timestamp, ' +
          '"currentPeriodEnd" = $3::timestamp, "trialEndsAt" = NULL, ' +
          '"cancelAtPeriodEnd" = false, "canceledAt" = NULL, ' +
          '"endedAt" = NULL, "entitlementsSnapshot" = $4::jsonb, ' +
          '"updatedAt" = $5::timestamp WHERE id = $6 RETURNING id',
        [
          'ACTIVE',
          wallTime(periodStart),
          wallTime(periodEnd),
          JSON.stringify({
            features: subscription.features,
            limits: subscription.limits,
            changedAt: now.toISOString(),
          }),
          wallTime(new Date()),
          invoice.subscriptionId,
        ],
      );
      extended = { currentPeriodStart: periodStart, currentPeriodEnd: periodEnd };
    }
  }

  let reactivated = false;
  if (extended) {
    const tenants = await query<{ status: string }>(
      tx,
      'SELECT status::text AS status FROM "Tenant" WHERE id = $1 LIMIT 1',
      [invoice.tenantId],
    );
    const status = tenants[0]?.status;
    if (
      status === 'PAST_DUE' ||
      status === 'PAYMENT_PENDING' ||
      status === 'SUSPENDED' ||
      status === 'TRIAL'
    ) {
      await query(
        tx,
        'UPDATE "Tenant" SET status = $1::"TenantStatus", ' +
          '"graceEndsAt" = NULL, "suspendedAt" = NULL, ' +
          '"trialEndsAt" = NULL, "currentPeriodStart" = $2::timestamp, ' +
          '"currentPeriodEnd" = $3::timestamp, ' +
          '"updatedAt" = $4::timestamp WHERE id = $5 RETURNING id',
        [
          'ACTIVE',
          wallTime(extended.currentPeriodStart),
          wallTime(extended.currentPeriodEnd),
          wallTime(new Date()),
          invoice.tenantId,
        ],
      );
      reactivated = true;
    }
  }
  return {
    purchaseApplied,
    extended,
    reactivated,
    emailTopUp,
    smsTopUp,
    depositAppliedText,
    missingGrantApplies: missing,
    skippedUnlimitedLimits: skipped,
  };
}

// ── approveProof whole-op ───────────────────────────────────────────

export interface ApproveProofResult {
  proofId: string;
  invoiceId: string;
  tenantId: string;
  tenantSlug: string;
  ownerEmail: string;
  tenantName: string;
  invoiceNumber: string;
  invoiceCurrency: string;
  proofAmountText: string;
  paymentId: string;
  paidAmount: number;
  appliedAmount: number;
  invoiceTotal: number;
  invoiceStatus: string;
  overpaymentCredit: number;
  reactivated: boolean;
  currentPeriodEnd: Date | null;
  purchaseApplied: { id: string; type: string } | null;
  missingGrantApplies: MissingGrantApply[];
  skippedUnlimitedLimits: PaidInvoiceEffectsResult['skippedUnlimitedLimits'];
}

/**
 * BillingService.approveProof whole-op: proof/tenant/invoice
 * validation + duplicate-transaction probe (Prisma pre-reads,
 * moved in-tx), PENDING claim, invoice row lock, exact
 * due/applied/excess in bignumber (Prisma: integer poisha via
 * float Math.round(Number*100) — identical for Decimal(12,2)
 * values, exact here), payment insert, settle, paid effects on
 * PAID, overpayment open credit. Mail/refresh stay post-commit
 * in the service (external).
 */
export async function approveProofRow(
  tx: PlatformTx,
  id: string,
  actorId: string | undefined,
  settings: PaidEffectsSettings,
): Promise<ApproveProofResult> {
  const proofs = await query<Record<string, unknown>>(
    tx,
    'SELECT p.id, p."invoiceId", p."tenantId", p."methodId", ' +
      'p.amount::text AS amount, p."transactionId", p.status::text AS status, ' +
      't.name AS "tenantName", t.slug AS "tenantSlug", ' +
      't."ownerEmail" AS "ownerEmail" ' +
      'FROM "PaymentProof" p JOIN "Tenant" t ON t.id = p."tenantId" ' +
      'WHERE p.id = $1 LIMIT 1',
    [id],
  );
  const proof = proofs[0];
  if (!proof) throw new NotFoundException('Payment proof not found');
  if (proof.status !== 'PENDING') {
    throw new ConflictException('This payment proof was already reviewed');
  }
  const duplicates = await query(
    tx,
    'SELECT id FROM "PaymentProof" WHERE id <> $1 AND "methodId" = $2 ' +
      'AND "transactionId" = $3 AND status = $4::"PaymentProofStatus" LIMIT 1',
    [id, proof.methodId, proof.transactionId, 'APPROVED'],
  );
  if (duplicates.length > 0) {
    throw new ConflictException(
      'This transaction id was already used for another approved payment',
    );
  }

  const now = new Date();
  const claimed = await query(
    tx,
    'UPDATE "PaymentProof" SET status = $1::"PaymentProofStatus", ' +
      '"reviewedBy" = $2, "reviewedAt" = $3::timestamp, ' +
      '"rejectionReason" = NULL, "updatedAt" = $3::timestamp ' +
      'WHERE id = $4 AND status = $5::"PaymentProofStatus" RETURNING id',
    ['APPROVED', actorId ?? null, wallTime(now), id, 'PENDING'],
  );
  if (claimed.length === 0) {
    throw new ConflictException('This payment proof was already reviewed');
  }

  const invoiceId = String(proof.invoiceId);
  const invoice = await invoiceEffectRow(tx, invoiceId, true);
  if (!invoice) throw new NotFoundException('Invoice not found');
  const invoiceWasPaid = invoice.status === 'PAID';
  const balance = await invoiceBalanceSql(tx, invoiceId);
  const proofText = text2(bn(String(proof.amount)));
  const dueText = balance.remainingText;
  const appliedText = text2(BigNumber.minimum(bn(proofText), bn(dueText)));
  const excessText = text2(bn(proofText).minus(appliedText));

  const currencies = await query<{ currency: string }>(
    tx,
    'SELECT currency FROM "Invoice" WHERE id = $1 LIMIT 1',
    [invoiceId],
  );
  const currency = currencies[0]?.currency ?? 'BDT';
  const paymentId = randomUUID();
  const nowText = wallTime(now);
  await query(
    tx,
    'INSERT INTO "Payment" ("id", "invoiceId", "tenantId", "methodId", ' +
      '"proofId", "amount", "currency", "reference", "receivedAt", ' +
      '"recordedBy", "createdAt") VALUES ($1, $2, $3, $4, $5, ' +
      '$6::numeric, $7, $8, $9::timestamp, $10, $9::timestamp) RETURNING id',
    [
      paymentId,
      invoiceId,
      proof.tenantId,
      proof.methodId,
      id,
      appliedText,
      currency,
      proof.transactionId,
      nowText,
      actorId ?? null,
    ],
  );

  const settled = await settleInvoiceSql(tx, invoiceId, now);
  const effects =
    settled.status === 'PAID'
      ? await applyPaidInvoiceEffectsRow(
          tx,
          invoice,
          now,
          !invoiceWasPaid,
          settings,
        )
      : null;

  if (bn(excessText).isGreaterThan(0)) {
    await insertCreditNote(tx, {
      tenantId: String(proof.tenantId),
      amountText: excessText,
      currency,
      reason: `Overpayment on invoice ${invoice.number}`,
      appliedInvoiceId: null,
    });
  }

  return {
    proofId: id,
    invoiceId,
    tenantId: String(proof.tenantId),
    tenantSlug: String(proof.tenantSlug),
    ownerEmail: String(proof.ownerEmail),
    tenantName: String(proof.tenantName),
    invoiceNumber: invoice.number,
    invoiceCurrency: currency,
    proofAmountText: String(proof.amount),
    paymentId,
    paidAmount: Number(settled.paidText),
    appliedAmount: Number(appliedText),
    invoiceTotal: Number(settled.totalText),
    invoiceStatus: settled.status,
    overpaymentCredit: Number(excessText),
    reactivated: effects?.reactivated ?? false,
    currentPeriodEnd: effects?.extended?.currentPeriodEnd ?? null,
    purchaseApplied: effects?.purchaseApplied ?? null,
    missingGrantApplies: effects?.missingGrantApplies ?? [],
    skippedUnlimitedLimits: effects?.skippedUnlimitedLimits ?? [],
  };
}

// ── operator createInvoice whole-op (general InvoiceService shape) ──

export interface CreateInvoiceRowInput {
  tenantId: string;
  subscriptionId?: string;
  lines: Array<{ description: string; quantity?: number; unitPrice: number }>;
  discount?: number;
  taxRatePercent?: number;
  dueAt?: Date;
  periodStart?: Date;
  periodEnd?: Date;
  notes?: string;
  /** SettingsService.getTax() snapshot (Prisma read it in-op). */
  tax: { ratePercent: number; inclusive: boolean };
  settings: PaidEffectsSettings;
}

export interface CreateInvoiceRowResult {
  invoice: BillingRow;
  effects: PaidInvoiceEffectsResult | null;
  tenantSlug: string;
}

/**
 * BillingService.createInvoice whole-op: tenant check (in-tx),
 * exact line/subtotal/discount/tax/total (rounding once per
 * named boundary, HALF_UP — Prisma float round2 chain; exact
 * here, >2dp-input-only divergence), numbering, invoice+lines,
 * open-credit spend/split, settle, paid effects when PAID at
 * creation. Kind MANUAL / currency BDT / metadata {} — the
 * operator DTO shape. Standalone InvoiceService.createInvoice
 * (jobs/pricing/provisioning callers, own kinds/metadata/
 * nonTaxable) stays pinned: caller-tx + identity threading.
 */
export async function createInvoiceRow(
  tx: PlatformTx,
  input: CreateInvoiceRowInput,
): Promise<CreateInvoiceRowResult> {
  if (!input.lines?.length) {
    throw new BadRequestException('An invoice needs at least one line');
  }
  const tenants = await query<{ id: string; slug: string; status: string }>(
    tx,
    'SELECT id, slug, status::text AS status FROM "Tenant" WHERE id = $1 LIMIT 1',
    [input.tenantId],
  );
  const tenant = tenants[0];
  if (!tenant) throw new NotFoundException('Tenant not found');

  const lines = input.lines.map((line) => {
    const quantity = Math.max(1, Math.floor(line.quantity ?? 1));
    const unitPriceText = moneyText(line.unitPrice);
    if (bn(unitPriceText).isLessThan(0)) {
      throw new BadRequestException('Line prices cannot be negative');
    }
    return {
      description: line.description.trim(),
      quantity,
      unitPriceText,
      amountText: text2(bn(unitPriceText).times(quantity)),
    };
  });
  const subtotalText = text2(
    lines.reduce((sum, line) => sum.plus(line.amountText), bn('0')),
  );
  const discountText = max0Text(bn(moneyText(input.discount ?? 0)));
  if (bn(discountText).isGreaterThan(subtotalText)) {
    throw new BadRequestException('Discount cannot exceed the subtotal');
  }
  const taxableText = max0Text(bn(subtotalText).minus(discountText));
  const rate = input.taxRatePercent ?? input.tax.ratePercent;
  if (typeof rate !== 'number' || !Number.isFinite(rate)) {
    throw new BadRequestException('Tax rate must be a finite number');
  }
  const taxText = input.tax.inclusive
    ? '0.00'
    : text2(bn(taxableText).times(bn(String(rate))).dividedBy(100));
  const totalText = text2(bn(subtotalText).minus(discountText).plus(taxText));
  if (bn(totalText).isLessThan(0)) {
    throw new BadRequestException('Invoice total cannot be negative');
  }

  const now = new Date();
  const dueAt = input.dueAt ?? new Date(now.getTime() + 7 * 86_400_000);
  const number = await nextInvoiceNumberSql(tx, now);
  const invoiceId = randomUUID();
  const rows = await query(
    tx,
    'INSERT INTO "Invoice" ("id", "tenantId", "subscriptionId", "number", ' +
      '"status", "subtotal", "discount", "tax", "total", "currency", ' +
      '"dueAt", "paidAt", "periodStart", "periodEnd", "notes", "kind", ' +
      '"metadata", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, ' +
      '$5::"InvoiceStatus", $6::numeric, $7::numeric, $8::numeric, ' +
      '$9::numeric, $10, $11::timestamp, NULL, $12::timestamp, ' +
      '$13::timestamp, $14, $15::"InvoiceKind", $16::jsonb, ' +
      `$17::timestamp, $17::timestamp) RETURNING ${returning(INVOICE_COLS)}`,
    [
      invoiceId,
      input.tenantId,
      input.subscriptionId ?? null,
      number,
      'OPEN',
      subtotalText,
      discountText,
      taxText,
      totalText,
      'BDT',
      wallTime(dueAt),
      input.periodStart ? wallTime(input.periodStart) : null,
      input.periodEnd ? wallTime(input.periodEnd) : null,
      input.notes ?? null,
      'MANUAL',
      JSON.stringify({}),
      wallTime(now),
    ],
  );
  const invoice = mapRow(INVOICE_COLS, rows[0]);
  const lineRows: BillingRow[] = [];
  for (const line of lines) {
    const inserted = await query(
      tx,
      'INSERT INTO "InvoiceLine" ("id", "invoiceId", "description", ' +
        '"quantity", "unitPrice", "amount") VALUES ' +
        `($1, $2, $3, $4, $5::numeric, $6::numeric) ` +
        `RETURNING ${returning(INVOICE_LINE_COLS)}`,
      [
        randomUUID(),
        invoiceId,
        line.description,
        line.quantity,
        line.unitPriceText,
        line.amountText,
      ],
    );
    lineRows.push(mapRow(INVOICE_LINE_COLS, inserted[0]));
  }
  invoice.lines = lineRows;
  if (bn(totalText).isGreaterThan(0)) {
    await applyOpenCreditSql(tx, input.tenantId, invoiceId);
  }
  const settled = await settleInvoiceSql(tx, invoiceId, now);
  // Prisma createInvoice merge: {...created, ...settled}.
  const merged: BillingRow = {
    ...invoice,
    paidAmount: Number(settled.paidText),
    creditAmount: Number(settled.creditText),
    remaining: Number(settled.remainingText),
    status: settled.status,
    total: Number(settled.totalText),
  };
  let effects: PaidInvoiceEffectsResult | null = null;
  if (settled.status === 'PAID') {
    const effectInvoice = await invoiceEffectRow(tx, invoiceId);
    if (effectInvoice) {
      effects = await applyPaidInvoiceEffectsRow(
        tx,
        effectInvoice,
        now,
        true,
        input.settings,
      );
    }
  }
  return { invoice: merged, effects, tenantSlug: tenant.slug };
}

// ── createCreditNote APPLIED branch whole-op ────────────────────────

export interface AppliedCreditNoteResult {
  note: BillingRow;
  purchaseApplied: { id: string; type: string } | null;
  extended: boolean;
  reactivated: boolean;
  tenantSlug: string;
  missingGrantApplies: MissingGrantApply[];
  skippedUnlimitedLimits: PaidInvoiceEffectsResult['skippedUnlimitedLimits'];
}

export interface CreateAppliedCreditNoteWholeOpResult
  extends AppliedCreditNoteResult {
  /** Exact 2dp text bound into the note row; audit reuses it. */
  amountText: string;
  currency: string;
  /** Invoice status under the lock, before mint/settle. */
  invoiceStatusBefore: string;
}

/**
 * Packet64-E: BillingService.createCreditNote APPLIED branch
 * whole-op deepen (mirror of Packet63-E OPEN branch). The
 * invoice row is read FOR UPDATE inside the billing.money tx
 * (invoiceEffectRow narrowed cols only, never total/metadata/
 * notes), so concurrent applied mints — and approveProof,
 * which locks the same invoice row — serialise: the second
 * mint re-reads the settled status under the lock, so wasOpen
 * (the paid-effects transitioned guard) is truthful and
 * effects cannot run twice for one OPEN->PAID transition —
 * previously an unlocked invoice pre-read, then mint + settle
 * (conditional claim only). The tenant read stays unlocked
 * narrowed (id/name/slug/status): locking tenant before
 * invoice would invert approveProof's invoice->subscription->
 * tenant lock order and invite deadlock. The DTO amount
 * enters exact bignumber via moneyText, rounded ONCE HALF_UP
 * 2dp; that same text is bound into the minted credit note
 * and returned for the caller's D1 audit descriptor in-tx
 * fail-closed (note row amount = audit amount, currency
 * normalised once) — previously the audit carried
 * String(dto.amount) ('10.5' for a '10.50' row) with no
 * currency. No idempotency invented: two concurrent applied
 * mints both land, serialised by the invoice lock, exactly
 * as Prisma minted both. Existing billing.money
 * closure/purpose only, flag OFF. Prisma leg byte-identical.
 * Validation order/messages kept: tenant 404, invoice 404,
 * tenant-mismatch 400, before mint/settle/effects.
 */
export async function createAppliedCreditNoteWholeOpRow(
  tx: PlatformTx,
  dto: {
    tenantId: string;
    amount: number;
    currency?: string;
    reason: string;
    appliedInvoiceId: string;
  },
  settings: PaidEffectsSettings,
): Promise<CreateAppliedCreditNoteWholeOpResult> {
  const tenants = await query<{
    id: string;
    name: string;
    slug: string;
    status: string;
  }>(
    tx,
    'SELECT id, name, slug, status::text AS status FROM "Tenant" ' +
      'WHERE id = $1 LIMIT 1',
    [dto.tenantId],
  );
  const tenant = tenants[0];
  if (!tenant) throw new NotFoundException('Tenant not found');
  // Packet64-E: invoice FOR UPDATE (see header lock-order note).
  const invoice = await invoiceEffectRow(tx, dto.appliedInvoiceId, true);
  if (!invoice) throw new NotFoundException('Invoice not found');
  if (invoice.tenantId !== dto.tenantId) {
    throw new BadRequestException(
      'The invoice does not belong to this tenant',
    );
  }
  const wasOpen = invoice.status === 'OPEN';
  const amountText = moneyText(dto.amount);
  const currency = (dto.currency || 'BDT').toUpperCase();
  const note = await insertCreditNote(tx, {
    tenantId: dto.tenantId,
    amountText,
    currency,
    reason: dto.reason.trim(),
    appliedInvoiceId: dto.appliedInvoiceId,
  });
  note.tenant = { id: tenant.id, name: tenant.name, slug: tenant.slug };
  note.appliedInvoice = { id: invoice.id, number: invoice.number };

  const now = new Date();
  const settled = await settleInvoiceSql(tx, dto.appliedInvoiceId, now);
  const effects =
    settled.status === 'PAID'
      ? await applyPaidInvoiceEffectsRow(tx, invoice, now, wasOpen, settings)
      : null;
  return {
    note,
    purchaseApplied: effects?.purchaseApplied ?? null,
    extended: !!effects?.extended,
    reactivated: effects?.reactivated ?? false,
    tenantSlug: tenant.slug,
    missingGrantApplies: effects?.missingGrantApplies ?? [],
    skippedUnlimitedLimits: effects?.skippedUnlimitedLimits ?? [],
    amountText,
    currency,
    invoiceStatusBefore: invoice.status,
  };
}

/** Row-only shape kept for existing golden callers (P8-A). */
export async function createAppliedCreditNoteRow(
  tx: PlatformTx,
  dto: {
    tenantId: string;
    amount: number;
    currency?: string;
    reason: string;
    appliedInvoiceId: string;
  },
  settings: PaidEffectsSettings,
): Promise<AppliedCreditNoteResult> {
  const {
    amountText: _amountText,
    currency: _currency,
    invoiceStatusBefore: _invoiceStatusBefore,
    ...result
  } = await createAppliedCreditNoteWholeOpRow(tx, dto, settings);
  return result;
}

// ── offers apply/redemption + standalone deposit sweep (P9-D) ──────
//
// OffersService.applyToInvoice whole-op: invoice row lock +
// expected-tenant scope + coupon validation (validateCoupon order/
// messages, before the OPEN check) + exact discount + applyDiscount
// recompute (payments/credit refusal, non-taxable deposit leg, tax
// snapshot passed in) + redemption claim (unique backstop + cap-
// conditional counter) + settle + paid effects on zero-total PAID,
// one tx, D1 audit descriptor by the caller. Identity: operator
// path mints the guard actor; tenant self-service (internal proxy,
// tenant id from backend context, never the browser) mints SYSTEM
// job 'billing.offer-tenant-redeem' — same precedent as tenant
// deposit/proof-submit system jobs; expectedTenantId is enforced
// in-tx either way. Prisma wrote TWO audit rows (discount inside
// the tx via a separate connection — survives rollback — plus
// redeemed post-commit); SQL writes ONE in-tx redeemed descriptor
// carrying discount before/after (divergence, noted at flip).

export interface ApplyOfferResult {
  invoice: BillingRow;
  coupon: BillingRow;
  discount: number;
  invoiceStatus: string;
  activated: boolean;
  tenantId: string;
  reactivated: boolean;
  discountBefore: number;
  totalBefore: number;
  totalAfter: number;
  missingGrantApplies: MissingGrantApply[];
  skippedUnlimitedLimits: PaidInvoiceEffectsResult['skippedUnlimitedLimits'];
}

export async function applyOfferToInvoiceRow(
  tx: PlatformTx,
  input: {
    invoiceId: string;
    code: string;
    expectedTenantId?: string;
    tax: { ratePercent: number; inclusive: boolean };
    settings: PaidEffectsSettings;
    now?: Date;
  },
): Promise<ApplyOfferResult> {
  const now = input.now ?? new Date();
  const invoices = await query<Record<string, unknown>>(
    tx,
    `SELECT ${selectCols('i.', INVOICE_COLS)}, pv."planId" AS "planId" ` +
      'FROM "Invoice" i ' +
      'LEFT JOIN "Subscription" s ON s.id = i."subscriptionId" ' +
      'LEFT JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'WHERE i.id = $1 LIMIT 1 FOR UPDATE OF i',
    [input.invoiceId],
  );
  if (invoices.length === 0) throw new NotFoundException('Invoice not found');
  const invoice = mapRow(INVOICE_COLS, invoices[0]) as BillingRow;
  const planId = (invoices[0].planId as string | null) ?? null;
  if (input.expectedTenantId && invoice.tenantId !== input.expectedTenantId) {
    throw new NotFoundException('Invoice not found');
  }
  // validateCoupon parity: same order, same errors, before OPEN.
  const coupons = await query<Record<string, unknown>>(
    tx,
    `SELECT ${returning(COUPON_COLS)} FROM "Coupon" WHERE code = $1 LIMIT 1 FOR UPDATE`,
    [input.code],
  );
  if (coupons.length === 0) throw new NotFoundException('Coupon code not found');
  const coupon = mapRow(COUPON_COLS, coupons[0]) as BillingRow;
  if (!coupon.isActive) {
    throw new BadRequestException('This coupon is not active');
  }
  if (coupon.expiresAt && coupon.expiresAt <= now) {
    throw new BadRequestException('This coupon has expired');
  }
  if (
    coupon.maxRedemptions !== null &&
    coupon.redeemedCount >= coupon.maxRedemptions
  ) {
    throw new BadRequestException(
      'This coupon has reached its redemption limit',
    );
  }
  const planIds: string[] = Array.isArray(coupon.planIds) ? coupon.planIds : [];
  if (planIds.length > 0 && (planId == null || !planIds.includes(planId))) {
    throw new BadRequestException('This coupon does not apply to this plan');
  }
  const redeemed = await query(
    tx,
    'SELECT id FROM "CouponRedemption" WHERE "couponId" = $1 ' +
      'AND "tenantId" = $2 LIMIT 1',
    [coupon.id, invoice.tenantId],
  );
  if (redeemed.length > 0) {
    throw new ConflictException('This tenant has already redeemed this coupon');
  }
  if (invoice.status !== 'OPEN') {
    throw new BadRequestException('Coupons apply only to OPEN invoices');
  }
  // discountFor exact: PERCENT round2(subtotal*value/100) capped at
  // subtotal; FIXED min(value, subtotal). DB decimals as text.
  const subtotalText = text2(bn(String(invoice.subtotal)));
  const valueText = text2(bn(String(coupon.value)));
  const discountText =
    coupon.type === 'PERCENT'
      ? text2(
          BigNumber.minimum(
            bn(subtotalText),
            bn(subtotalText).times(valueText).dividedBy(100),
          ),
        )
      : text2(BigNumber.minimum(bn(valueText), bn(subtotalText)));
  // applyDiscount parity.
  const legs = await query<{ payments: string; credits: string }>(
    tx,
    'SELECT (SELECT COUNT(*)::text FROM "Payment" WHERE "invoiceId" = $1) ' +
      'AS payments, (SELECT COUNT(*)::text FROM "CreditNote" ' +
      'WHERE "appliedInvoiceId" = $1) AS credits',
    [input.invoiceId],
  );
  if (Number(legs[0].payments) > 0 || Number(legs[0].credits) > 0) {
    throw new BadRequestException(
      'Invoice already has payments or applied credit — the discount cannot be changed',
    );
  }
  if (
    bn(discountText).isLessThan(0) ||
    bn(discountText).isGreaterThan(subtotalText)
  ) {
    throw new BadRequestException(
      'Discount must be between 0 and the invoice subtotal',
    );
  }
  const meta = (invoice.metadata ?? {}) as Record<string, unknown>;
  const nonTaxableText = metadataMoneyText(meta.trustedDepositAmount);
  const taxableText = max0Text(
    bn(subtotalText).minus(discountText).minus(nonTaxableText),
  );
  const taxText = input.tax.inclusive
    ? '0.00'
    : text2(bn(taxableText).times(String(input.tax.ratePercent)).dividedBy(100));
  const totalText = text2(bn(subtotalText).minus(discountText).plus(taxText));
  const updatedRows = await query<Record<string, unknown>>(
    tx,
    'UPDATE "Invoice" SET discount = $1::numeric, tax = $2::numeric, ' +
      'total = $3::numeric, "updatedAt" = $4::timestamp ' +
      'WHERE id = $5 AND status = $6::"InvoiceStatus" ' +
      `RETURNING ${returning(INVOICE_COLS)}`,
    [discountText, taxText, totalText, wallTime(now), input.invoiceId, 'OPEN'],
  );
  if (updatedRows.length === 0) {
    throw new BadRequestException('Discounts apply only to OPEN invoices');
  }
  const updated = mapRow(INVOICE_COLS, updatedRows[0]) as BillingRow;
  // recordRedemption: unique (couponId, tenantId) backstop (P2002
  // shape via mapPgError) + cap-conditional counter (stronger than
  // Prisma's unconditional increment under concurrent tenants).
  await query(
    tx,
    'INSERT INTO "CouponRedemption" ("id", "couponId", "tenantId", ' +
      '"invoiceId", "createdAt") VALUES ($1, $2, $3, $4, $5::timestamp) ' +
      'RETURNING id',
    [randomUUID(), coupon.id, invoice.tenantId, input.invoiceId, wallTime(now)],
  );
  const counted = await query<Record<string, unknown>>(
    tx,
    'UPDATE "Coupon" SET "redeemedCount" = "redeemedCount" + 1, ' +
      '"updatedAt" = $1::timestamp WHERE id = $2 AND ' +
      '("maxRedemptions" IS NULL OR "redeemedCount" < "maxRedemptions") ' +
      `RETURNING ${returning(COUPON_COLS)}`,
    [wallTime(now), coupon.id],
  );
  if (counted.length === 0) {
    throw new BadRequestException(
      'This coupon has reached its redemption limit',
    );
  }
  const settled = await settleInvoiceSql(tx, input.invoiceId, now);
  const effects =
    settled.status === 'PAID'
      ? await applyPaidInvoiceEffectsRow(
          tx,
          {
            id: invoice.id,
            tenantId: invoice.tenantId,
            number: invoice.number,
            status: settled.status,
            kind: invoice.kind,
            subscriptionId: invoice.subscriptionId ?? null,
            periodStart: invoice.periodStart ?? null,
            periodEnd: invoice.periodEnd ?? null,
          },
          now,
          true,
          input.settings,
        )
      : null;
  return {
    invoice: { ...updated, status: settled.status },
    coupon: mapRow(COUPON_COLS, counted[0]) as BillingRow,
    discount: Number(discountText),
    invoiceStatus: settled.status,
    activated: !!effects?.extended,
    tenantId: invoice.tenantId,
    reactivated: effects?.reactivated ?? false,
    discountBefore: Number(invoice.discount),
    totalBefore: Number(invoice.total),
    totalAfter: Number(totalText),
    missingGrantApplies: effects?.missingGrantApplies ?? [],
    skippedUnlimitedLimits: effects?.skippedUnlimitedLimits ?? [],
  };
}

export interface ApplyPaidDepositWholeOpResult {
  applied: number;
  tenantId: string | null;
  missingGrantApplies: MissingGrantApply[];
}

/** Sentinel: standalone deposit apply/sweep applied nothing — roll back, no audit. */
export class NoDepositApplyError extends Error {
  constructor(readonly result?: ApplyPaidDepositWholeOpResult) {
    super('applyPaidDeposit applied nothing (rollback, no audit)');
  }
}

/**
 * Packet44-E: BillingModeService.applyPaidDeposit standalone
 * whole-op (caller-tx leaf promoted, applyOpenCredit Packet43-E
 * pattern). Same FOR UPDATE exactly-once metadata flag + held
 * increment as the in-closure step; gated audit: only a deposit
 * actually applied by THIS tx commits with the caller's D1
 * descriptor (billing.trusted_postpaid.deposit_applied).
 * Missing / OPEN / already-applied / zero-amount rolls back via
 * sentinel carrying the exact Prisma { applied: 0 } shape — no
 * AuditLog spam, no mutation by this tx. Missing grant keeps
 * Prisma semantics (flag applied, caller logs post-commit from
 * missingGrantApplies, never roll back a payment). Existing
 * billing.money closure/purpose only (flag OFF, money class,
 * operator or registered system job identity by the caller);
 * no secret columns selected (invoice tenantId/status/metadata
 * deposit fields + grant held amount only). Caller-tx legs keep
 * the Prisma primitive; converted SQL callers compose
 * applyPaidDepositRow.
 */
export async function applyPaidDepositWholeOpRow(
  tx: PlatformTx,
  invoiceId: string,
): Promise<ApplyPaidDepositWholeOpResult> {
  const rows = await query<{ tenantId: string }>(
    tx,
    'SELECT "tenantId" FROM "Invoice" WHERE id = $1 LIMIT 1',
    [invoiceId],
  );
  const missing: MissingGrantApply[] = [];
  const appliedText = rows.length
    ? await applyPaidDepositSql(tx, invoiceId, missing)
    : '0.00';
  const result: ApplyPaidDepositWholeOpResult = {
    applied: Number(appliedText),
    tenantId: rows[0]?.tenantId ?? null,
    missingGrantApplies: missing,
  };
  if (bn(appliedText).isLessThanOrEqualTo(0)) {
    throw new NoDepositApplyError(result);
  }
  return result;
}

/**
 * BillingModeService.applyUnappliedPaidDeposits standalone entry:
 * one tx for the tenant sweep (Prisma: per-invoice txs), SYSTEM
 * identity by the caller, gated audit (empty = sentinel rollback,
 * no audit row, return 0 — Prisma wrote no audit at all; applied>0
 * gains one in-tx descriptor, noted at flip).
 */
export async function applyUnappliedPaidDepositsRow(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ applied: number; missingGrantApplies: MissingGrantApply[] }> {
  const missing: MissingGrantApply[] = [];
  const appliedText = await applyUnappliedPaidDepositsSql(tx, tenantId, missing);
  if (bn(appliedText).isLessThanOrEqualTo(0)) throw new NoDepositApplyError();
  return { applied: Number(appliedText), missingGrantApplies: missing };
}

// ── quotes accept whole-op (platform P9-C) ───────────────────────

export interface AcceptQuoteResult {
  quote: BillingRow;
  tenantId: string;
  planVersionId: string | null;
  /** Tenant slug when overrides applied (refresh push target). */
  slug: string | null;
  overrideCount: number;
  /** changePlanRow post-commit intents, run by the caller. */
  afterCommit?: () => Promise<void>;
}

/**
 * QuotesService.accept whole-op on ONE tx: quote guard FOR
 * UPDATE + pricing overrides (pricing.writes tx forms:
 * tenantSlugById / pricingOverrideByKey / upsertPricingOverride,
 * exact 4dp bignumber at the persist boundary) + changePlanRow
 * (tenants tx form, locally-declared interface in
 * ./change-plan-row) + conditional ACCEPTED mark. The Prisma
 * path ran each override, the plan change and the mark in
 * separate commits — a failed changePlan left overrides applied
 * on the old plan, and two concurrent accepts could both apply.
 * Here any throw rolls everything back and the FOR UPDATE guard
 * serialises accepts (loser re-reads ACCEPTED, 409). Atomicity
 * gain, pinned in the golden.
 *
 * Guard order/messages mirror Prisma accept + setOverride:
 * 404 'Quote not found', not-SENT 409, expired 409, then per
 * override tenant 404 / unknown-key 400. Override audit rows
 * (tenant.pricing.override.set) insert in-tx per override —
 * count/content preserved (email-balance extra-audit precedent);
 * the facade D1 descriptor covers billing.quote.accepted.
 * Refresh push + changePlanRow afterCommit run post-commit in
 * the service. `prepared` is the opaque prepareChangePlanRow
 * result computed pre-tx by the caller.
 */
export async function acceptQuoteRow(
  tx: PlatformTx,
  id: string,
  actorId: string | undefined,
  changePlanRow: ChangePlanRowFn,
  prepared?: unknown,
  now: Date = new Date(),
): Promise<AcceptQuoteResult> {
  const rows = await query(
    tx,
    `SELECT ${returning(QUOTE_COLS)} FROM "Quote" WHERE id = $1 FOR UPDATE`,
    [id],
  );
  if (rows.length === 0) throw new NotFoundException('Quote not found');
  const quote = mapRow(QUOTE_COLS, rows[0]) as BillingRow;
  if (quote.status !== 'SENT') {
    throw new ConflictException('Only a sent quote can be accepted');
  }
  if (quote.validUntil && quote.validUntil <= now) {
    throw new ConflictException('This quote has expired');
  }
  const pricing = (quote.pricing ?? {}) as {
    overrides?: Array<{ key: string; value: number }>;
  };
  let slug: string | null = null;
  let overrideCount = 0;
  for (const override of pricing.overrides ?? []) {
    const tenant = await tenantSlugById(tx, quote.tenantId as string);
    if (!tenant) throw new NotFoundException('Tenant not found');
    slug = tenant.slug;
    if (!isOverrideKey(override.key)) {
      throw new BadRequestException(
        `Unknown override key "${override.key}"`,
      );
    }
    const before = await pricingOverrideByKey(tx, quote.tenantId as string, override.key);
    const applied = await upsertPricingOverride(tx, {
      tenantId: quote.tenantId as string,
      key: override.key,
      value: override.value,
      note: `Quote ${quote.id}`,
      actorId: actorId ?? null,
    });
    await query(
      tx,
      'INSERT INTO "AuditLog" ("id", "actorType", "actorId", ' +
        '"tenantId", "action", "entity", "entityId", "before", ' +
        '"after", "ip", "userAgent") VALUES ($1, ' +
        '$2::"AuditActorType", $3, $4, $5, $6, $7, $8::jsonb, ' +
        '$9::jsonb, NULL, NULL)',
      [
        randomUUID(),
        'PLATFORM',
        actorId ?? null,
        quote.tenantId,
        'tenant.pricing.override.set',
        'TenantPricingOverride',
        applied.id,
        before
          ? JSON.stringify({ key: override.key, value: String(before.value) })
          : null,
        JSON.stringify({ key: override.key, value: String(override.value) }),
      ],
    );
    overrideCount += 1;
  }

  const planChange = await changePlanRow(
    tx,
    quote.tenantId as string,
    { planVersionId: quote.planVersionId, effectiveAt: 'immediate' },
    actorId,
    prepared,
  );

  const wall = wallTime(now);
  const accepted = await query(
    tx,
    'UPDATE "Quote" SET status = $1, "decidedAt" = $2::timestamp, ' +
      `"updatedAt" = $3::timestamp WHERE id = $4 AND status = $5 ` +
      `RETURNING ${returning(QUOTE_COLS)}`,
    ['ACCEPTED', wall, wall, id, 'SENT'],
  );
  if (accepted.length === 0) {
    throw new ConflictException('Only a sent quote can be accepted');
  }
  return {
    quote: mapRow(QUOTE_COLS, accepted[0]) as BillingRow,
    tenantId: quote.tenantId as string,
    planVersionId: quote.planVersionId ?? null,
    slug,
    overrideCount,
    afterCommit: planChange?.afterCommit,
  };
}

// ── direct-purchase invoice ensure (provisioning, platform P11) ─────

/**
 * OffersService.recordRedemption PlatformTx form, exported P11:
 * redemption row + counter increment in the caller's tx. The
 * (couponId, tenantId) unique is the double-redemption backstop
 * (P2002 shape via mapPgError); the counter update is
 * cap-conditional (stronger than Prisma's unconditional increment
 * under concurrent tenants — applyOfferToInvoiceRow precedent).
 * Safe as a primitive: pure DB, no identity/flag logic, caller
 * owns the tx and the audit descriptor.
 */
export async function recordRedemptionRow(
  tx: PlatformTx,
  input: {
    couponId: string;
    tenantId: string;
    invoiceId: string | null;
    now: Date;
  },
): Promise<void> {
  await query(
    tx,
    'INSERT INTO "CouponRedemption" ("id", "couponId", "tenantId", ' +
      '"invoiceId", "createdAt") VALUES ($1, $2, $3, $4, $5::timestamp) ' +
      'RETURNING id',
    [
      randomUUID(),
      input.couponId,
      input.tenantId,
      input.invoiceId,
      wallTime(input.now),
    ],
  );
  const counted = await query(
    tx,
    'UPDATE "Coupon" SET "redeemedCount" = "redeemedCount" + 1, ' +
      '"updatedAt" = $1::timestamp WHERE id = $2 AND ' +
      '("maxRedemptions" IS NULL OR "redeemedCount" < "maxRedemptions") ' +
      'RETURNING id',
    [wallTime(input.now), input.couponId],
  );
  if (counted.length === 0) {
    throw new BadRequestException(
      'This coupon has reached its redemption limit',
    );
  }
}

export interface RecordRedemptionWholeOpResult {
  couponId: string;
  tenantId: string;
  invoiceId: string | null;
  /** Coupon code read in-tx (audit descriptor source of truth). */
  code: string;
}

/**
 * Packet45-E: OffersService.recordRedemption standalone whole-op
 * (caller-tx leaf promoted, applyPaidDeposit Packet44-E pattern;
 * jobs' Packet34-D inline dual-path delegates here). Coupon row
 * FOR UPDATE serialises same-coupon redemptions so the cap check
 * in recordRedemptionRow is exact under concurrency (Prisma
 * standalone leg incremented unconditionally); redemption row +
 * cap-conditional counter + caller's D1 audit descriptor
 * (billing.offer.redeemed) commit or roll back together —
 * duplicate (couponId, tenantId) unique violation and cap
 * refusal both roll back with no audit row and no counter move
 * (audit in-tx fail-closed, exactly-once). Missing coupon 404s
 * pre-insert (Prisma leg FK/P2025-failed; stronger, pinned).
 * Existing billing.money closure/purpose only (flag OFF, money
 * class, operator or registered system job identity by the
 * caller); only the coupon code column is selected — no secret
 * columns. Caller-tx legs keep the Prisma primitive; converted
 * SQL callers compose recordRedemptionRow.
 */
export async function recordRedemptionWholeOpRow(
  tx: PlatformTx,
  input: {
    couponId: string;
    tenantId: string;
    invoiceId: string | null;
    now: Date;
  },
): Promise<RecordRedemptionWholeOpResult> {
  const rows = await query<{ code: string }>(
    tx,
    'SELECT code FROM "Coupon" WHERE id = $1 LIMIT 1 FOR UPDATE',
    [input.couponId],
  );
  if (rows.length === 0) throw new NotFoundException('Coupon not found');
  await recordRedemptionRow(tx, input);
  return {
    couponId: input.couponId,
    tenantId: input.tenantId,
    invoiceId: input.invoiceId,
    code: rows[0].code,
  };
}

export interface EnsurePurchaseInvoiceInput {
  tenantId: string;
  /** Idempotency key (Invoice.metadata.directPurchaseSignupId). */
  signupId: string;
  /** Plan id for the coupon plan-scope check. */
  planId: string;
  couponCode: string | null;
  lines: Array<{ description: string; quantity: number; unitPrice: number }>;
  /** Advance-payment discount (JS number from buildPurchaseInvoice). */
  advanceDiscount: number;
  subtotal: number;
  billingMonths: number;
  modules: Array<{ id: string; slug: string; quantity: number }>;
  planName: string;
  /** SettingsService.getTax() snapshot (Prisma read it in-op). */
  tax: { ratePercent: number; inclusive: boolean };
  settings: PaidEffectsSettings;
  now?: Date;
}

export interface EnsurePurchaseInvoiceResult {
  /** false = the signup's invoice already existed (no write). */
  created: boolean;
  invoiceId: string;
  number: string | null;
  status: string | null;
  total: number | null;
  discount: number | null;
  couponDiscount: number;
  effects: PaidInvoiceEffectsResult | null;
}

/**
 * ProvisioningService.ensurePurchaseInvoice whole-op (P11, same
 * billing.money closure; caller mints SYSTEM job
 * 'provisioning.purchase-invoice' — offers tenant-redeem
 * precedent). Composes the EXISTING internal primitives
 * (nextInvoiceNumberSql / applyOpenCreditSql / settleInvoiceSql /
 * recordRedemptionRow / applyPaidInvoiceEffectsRow) — no forked
 * invoice minting. createInvoiceRow was NOT reused as-is: it
 * hardcodes kind MANUAL + metadata {} (the metadata signup id is
 * this op's idempotency key) and runs paid effects before a
 * redemption could land; Prisma order here is create+settle ->
 * redemption -> effects, preserved exactly.
 *
 * Exactly-once: a tx-scoped advisory lock on the signup id
 * serialises concurrent ensures, and the existing-invoice check
 * runs inside the same tx (Prisma: pre-read outside the tx, so
 * two concurrent retries could both mint). created=false is a
 * no-write result — the caller gates the audit with the
 * sentinel-rollback pattern. Coupon validation (validateCoupon
 * order/messages, incl. already-redeemed Conflict) also moves
 * in-tx under FOR UPDATE (Prisma validated outside the tx).
 * Money exact (DEC-13): lines/discount/tax/total via bignumber
 * text, rounded once HALF_UP per named boundary; the coupon
 * discount is couponDiscountFor's formula in exact arithmetic
 * (PERCENT capped at the after-advance amount; FIXED capped) —
 * divergence from float round2 only on >2dp inputs, which
 * buildPurchaseInvoice never produces.
 */
export async function ensurePurchaseInvoiceRow(
  tx: PlatformTx,
  input: EnsurePurchaseInvoiceInput,
): Promise<EnsurePurchaseInvoiceResult> {
  const now = input.now ?? new Date();
  await query(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [
    `direct-purchase-invoice:${input.signupId}`,
  ]);
  const existing = await query<{ id: string }>(
    tx,
    'SELECT id FROM "Invoice" WHERE "tenantId" = $1 ' +
      "AND metadata->>'directPurchaseSignupId' = $2 LIMIT 1",
    [input.tenantId, input.signupId],
  );
  if (existing.length > 0) {
    return {
      created: false,
      invoiceId: existing[0].id,
      number: null,
      status: null,
      total: null,
      discount: null,
      couponDiscount: 0,
      effects: null,
    };
  }
  const subs = await query<{ id: string }>(
    tx,
    'SELECT id FROM "Subscription" WHERE "tenantId" = $1 LIMIT 1',
    [input.tenantId],
  );
  if (subs.length === 0) {
    throw new Error('Purchase tenant has no subscription to invoice');
  }
  const subscriptionId = subs[0].id;

  // Coupon: full validateCoupon parity, in-tx (see header).
  let coupon: BillingRow | null = null;
  let couponDiscountText = '0.00';
  if (input.couponCode) {
    const coupons = await query<Record<string, unknown>>(
      tx,
      `SELECT ${returning(COUPON_COLS)} FROM "Coupon" WHERE code = $1 LIMIT 1 FOR UPDATE`,
      [input.couponCode],
    );
    if (coupons.length === 0) {
      throw new NotFoundException('Coupon code not found');
    }
    coupon = mapRow(COUPON_COLS, coupons[0]) as BillingRow;
    if (!coupon.isActive) {
      throw new BadRequestException('This coupon is not active');
    }
    if (coupon.expiresAt && coupon.expiresAt <= now) {
      throw new BadRequestException('This coupon has expired');
    }
    if (
      coupon.maxRedemptions !== null &&
      coupon.redeemedCount >= coupon.maxRedemptions
    ) {
      throw new BadRequestException(
        'This coupon has reached its redemption limit',
      );
    }
    const planIds: string[] = Array.isArray(coupon.planIds)
      ? coupon.planIds
      : [];
    if (planIds.length > 0 && !planIds.includes(input.planId)) {
      throw new BadRequestException('This coupon does not apply to this plan');
    }
    const redeemed = await query(
      tx,
      'SELECT id FROM "CouponRedemption" WHERE "couponId" = $1 ' +
        'AND "tenantId" = $2 LIMIT 1',
      [coupon.id, input.tenantId],
    );
    if (redeemed.length > 0) {
      throw new ConflictException(
        'This tenant has already redeemed this coupon',
      );
    }
    const afterAdvanceText = max0Text(
      bn(moneyText(input.subtotal)).minus(moneyText(input.advanceDiscount)),
    );
    const valueText = text2(bn(String(coupon.value)));
    couponDiscountText =
      coupon.type === 'PERCENT'
        ? text2(
            BigNumber.minimum(
              bn(afterAdvanceText),
              bn(afterAdvanceText).times(valueText).dividedBy(100),
            ),
          )
        : text2(BigNumber.minimum(bn(valueText), bn(afterAdvanceText)));
  }
  const discountText = text2(
    bn(moneyText(input.advanceDiscount)).plus(couponDiscountText),
  );

  // InvoiceService.createInvoice shape (kind SUBSCRIPTION, signup
  // metadata, dueAt=now, no period, nonTaxable 0), exact money.
  if (!input.lines?.length) {
    throw new BadRequestException('An invoice needs at least one line');
  }
  const lines = input.lines.map((line) => {
    const quantity = Math.max(1, Math.floor(line.quantity ?? 1));
    const unitPriceText = moneyText(line.unitPrice);
    if (bn(unitPriceText).isLessThan(0)) {
      throw new BadRequestException('Line prices cannot be negative');
    }
    return {
      description: line.description.trim(),
      quantity,
      unitPriceText,
      amountText: text2(bn(unitPriceText).times(quantity)),
    };
  });
  const subtotalText = text2(
    lines.reduce((sum, line) => sum.plus(line.amountText), bn('0')),
  );
  if (bn(discountText).isGreaterThan(subtotalText)) {
    throw new BadRequestException('Discount cannot exceed the subtotal');
  }
  const taxableText = max0Text(bn(subtotalText).minus(discountText));
  const rate = input.tax.ratePercent;
  if (typeof rate !== 'number' || !Number.isFinite(rate)) {
    throw new BadRequestException('Tax rate must be a finite number');
  }
  const taxText = input.tax.inclusive
    ? '0.00'
    : text2(bn(taxableText).times(bn(String(rate))).dividedBy(100));
  const totalText = text2(bn(subtotalText).minus(discountText).plus(taxText));
  if (bn(totalText).isLessThan(0)) {
    throw new BadRequestException('Invoice total cannot be negative');
  }

  const number = await nextInvoiceNumberSql(tx, now);
  const invoiceId = randomUUID();
  const metadata = {
    directPurchaseSignupId: input.signupId,
    directPurchaseBillingMonths: input.billingMonths,
    advanceDiscount: input.advanceDiscount,
    couponCode: input.couponCode,
    couponDiscount: Number(couponDiscountText),
    modules: input.modules,
  };
  const rows = await query(
    tx,
    'INSERT INTO "Invoice" ("id", "tenantId", "subscriptionId", "number", ' +
      '"status", "subtotal", "discount", "tax", "total", "currency", ' +
      '"dueAt", "paidAt", "periodStart", "periodEnd", "notes", "kind", ' +
      '"metadata", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, ' +
      '$5::"InvoiceStatus", $6::numeric, $7::numeric, $8::numeric, ' +
      '$9::numeric, $10, $11::timestamp, NULL, NULL, NULL, $12, ' +
      '$13::"InvoiceKind", $14::jsonb, $15::timestamp, $15::timestamp) ' +
      `RETURNING ${returning(INVOICE_COLS)}`,
    [
      invoiceId,
      input.tenantId,
      subscriptionId,
      number,
      'OPEN',
      subtotalText,
      discountText,
      taxText,
      totalText,
      'BDT',
      wallTime(now),
      `Direct purchase at signup — ${input.planName}, ${input.billingMonths} month(s)`,
      'SUBSCRIPTION',
      JSON.stringify(metadata),
      wallTime(now),
    ],
  );
  const invoice = mapRow(INVOICE_COLS, rows[0]) as BillingRow;
  for (const line of lines) {
    await query(
      tx,
      'INSERT INTO "InvoiceLine" ("id", "invoiceId", "description", ' +
        '"quantity", "unitPrice", "amount") VALUES ' +
        '($1, $2, $3, $4, $5::numeric, $6::numeric) RETURNING id',
      [
        randomUUID(),
        invoiceId,
        line.description,
        line.quantity,
        line.unitPriceText,
        line.amountText,
      ],
    );
  }
  if (bn(totalText).isGreaterThan(0)) {
    await applyOpenCreditSql(tx, input.tenantId, invoiceId);
  }
  const settled = await settleInvoiceSql(tx, invoiceId, now);
  if (coupon) {
    await recordRedemptionRow(tx, {
      couponId: coupon.id as string,
      tenantId: input.tenantId,
      invoiceId,
      now,
    });
  }
  let effects: PaidInvoiceEffectsResult | null = null;
  if (settled.status === 'PAID') {
    effects = await applyPaidInvoiceEffectsRow(
      tx,
      {
        id: invoiceId,
        tenantId: input.tenantId,
        number: invoice.number as string,
        status: settled.status,
        kind: 'SUBSCRIPTION',
        subscriptionId,
        periodStart: null,
        periodEnd: null,
      },
      now,
      true,
      input.settings,
    );
  }
  return {
    created: true,
    invoiceId,
    number: invoice.number as string,
    status: settled.status,
    total: Number(totalText),
    discount: Number(discountText),
    couponDiscount: Number(couponDiscountText),
    effects,
  };
}

// ── Packet32-D: caller-tx primitives as PlatformTx leaves ──────────
/**
 * The recount-pinned billing primitives (settleInvoice 2,
 * applyOpenCredit 4, nextInvoiceNumber 2, applyDiscount 2,
 * createInvoice 1, recordRedemption 2, trustedGrant 1,
 * unpaidDepositDue 1, applyPaidDeposit 3, applyPaidInvoiceEffects
 * 3, applyOneTimePurchaseEffect 8) already had SQL forms inside
 * converted whole-ops. Exporting them as PlatformTx leaves makes
 * them composable in a CALLER's SQL tx (never split across Prisma
 * + Drizzle): a converted caller composes the leaf; a Prisma
 * caller-tx keeps the Prisma primitive byte-identical. Standalone
 * (no caller tx) InvoiceService.createInvoice/applyDiscount wire
 * dual-path below via createInvoiceGeneralRow/applyDiscountRow
 * when the caller threads an identity (operator or a registered
 * billing.money system job; registration-guarded, flag OFF).
 * Leaves open no pool, hold no flag/identity logic, and never
 * fall back to Prisma; the caller owns the D1 audit descriptor.
 * Money exact (DEC-13 bignumber text, HALF_UP once per boundary).
 */

export const nextInvoiceNumberRow = nextInvoiceNumberSql;

export async function applyOpenCreditRow(
  tx: PlatformTx,
  tenantId: string,
  invoiceId: string,
): Promise<{ applied: number }> {
  const { appliedText } = await applyOpenCreditSql(tx, tenantId, invoiceId);
  return { applied: Number(appliedText) };
}

export async function settleInvoiceRow(
  tx: PlatformTx,
  invoiceId: string,
  now: Date,
): Promise<{
  paidAmount: number;
  creditAmount: number;
  remaining: number;
  status: string;
  total: number;
}> {
  const settled = await settleInvoiceSql(tx, invoiceId, now);
  return {
    paidAmount: Number(settled.paidText),
    creditAmount: Number(settled.creditText),
    remaining: Number(settled.remainingText),
    status: settled.status,
    total: Number(settled.totalText),
  };
}

export interface SettleInvoiceWholeOpResult {
  paidAmount: number;
  creditAmount: number;
  remaining: number;
  status: string;
  statusBefore: string;
  total: number;
  tenantId: string;
}

/** Sentinel: settle made no OPEN->PAID transition — roll back, no audit. */
export class NoSettleTransitionError extends Error {
  constructor(readonly result: SettleInvoiceWholeOpResult) {
    super('settleInvoice no transition (rollback, no audit)');
  }
}

/**
 * Packet42-E: InvoiceService.settleInvoice standalone whole-op
 * (caller-tx leaf promoted, applyDiscount Packet32-D pattern).
 * Same conditional OPEN->PAID claim as the in-closure step;
 * gated audit: only an actual transition by THIS tx commits
 * with the caller's D1 descriptor (billing.invoice.settled).
 * Already-PAID / still-owing / concurrent-settler-won rolls
 * back via sentinel carrying the exact Prisma balance shape —
 * no AuditLog spam, no mutation. Existing billing.money
 * closure/purpose only (flag OFF, money class, operator or
 * registered system job identity by the caller); no secret
 * columns selected (total/status/tenantId + payment/credit
 * sums only). Caller-tx legs keep the Prisma primitive.
 */
export async function settleInvoiceWholeOpRow(
  tx: PlatformTx,
  invoiceId: string,
  now: Date,
): Promise<SettleInvoiceWholeOpResult> {
  const settled = await settleInvoiceSql(tx, invoiceId, now);
  const result: SettleInvoiceWholeOpResult = {
    paidAmount: Number(settled.paidText),
    creditAmount: Number(settled.creditText),
    remaining: Number(settled.remainingText),
    status: settled.status,
    statusBefore: settled.statusBefore,
    total: Number(settled.totalText),
    tenantId: settled.tenantId,
  };
  if (!settled.transitioned) {
    throw new NoSettleTransitionError(result);
  }
  return result;
}

export interface ApplyOpenCreditWholeOpResult {
  applied: number;
  tenantId: string;
  invoiceNumber: string;
  remainingBefore: number;
}

/** Sentinel: no credit applied by this tx — roll back, no audit. */
export class NoCreditAppliedError extends Error {
  constructor(readonly result: ApplyOpenCreditWholeOpResult) {
    super('applyOpenCredit applied nothing (rollback, no audit)');
  }
}

/**
 * Packet43-E: InvoiceService.applyOpenCredit standalone whole-op
 * (caller-tx leaf promoted, settleInvoice Packet42-E pattern).
 * Same oldest-first conditional claim + split-excess as the
 * in-closure step; gated audit: only credit actually applied by
 * THIS tx commits with the caller's D1 descriptor
 * (billing.invoice.credit-applied). Already-covered / no open
 * notes / every claim lost to a concurrent spender rolls back
 * via sentinel carrying the exact Prisma { applied: 0 } shape —
 * no AuditLog spam, no mutation by this tx. Existing
 * billing.money closure/purpose only (flag OFF, money class,
 * operator or registered system job identity by the caller);
 * no secret columns selected (invoice tenantId/number + credit
 * note id/amount/currency only). Caller-tx legs keep the Prisma
 * primitive; converted SQL callers compose applyOpenCreditRow.
 */
export async function applyOpenCreditWholeOpRow(
  tx: PlatformTx,
  tenantId: string,
  invoiceId: string,
): Promise<ApplyOpenCreditWholeOpResult> {
  const applied = await applyOpenCreditSql(tx, tenantId, invoiceId);
  const result: ApplyOpenCreditWholeOpResult = {
    applied: Number(applied.appliedText),
    tenantId: applied.tenantId,
    invoiceNumber: applied.number,
    remainingBefore: Number(applied.remainingBeforeText),
  };
  if (bn(applied.appliedText).isLessThanOrEqualTo(0)) {
    throw new NoCreditAppliedError(result);
  }
  return result;
}

/** trustedGrant PlatformTx leaf (alias of the internal row read). */
export const trustedGrantLeaf = trustedGrantRow;

export async function unpaidDepositDueRow(
  tx: PlatformTx,
  tenantId: string,
): Promise<number> {
  return Number(await unpaidDepositDueSql(tx, tenantId));
}

export async function applyPaidDepositRow(
  tx: PlatformTx,
  invoiceId: string,
  missing: MissingGrantApply[] = [],
): Promise<number> {
  return Number(await applyPaidDepositSql(tx, invoiceId, missing));
}

export const applyOneTimePurchaseEffectRow = applyOneTimePurchaseEffectSql;

export interface ApplyOneTimePurchaseEffectWholeOpResult {
  id: string;
  type: string;
  tenantId: string;
  feeKey: string;
  invoiceId: string;
  /** Exact RATE_TIER rate after 4dp HALF_UP rounding-once, else null. */
  perOrderRate: number | null;
  skippedUnlimitedLimits: PaidInvoiceEffectsResult['skippedUnlimitedLimits'];
}

/** Sentinel: no purchase effect applied by this tx — roll back, no audit. */
export class NoPurchaseEffectError extends Error {
  constructor() {
    super('applyOneTimePurchaseEffect applied nothing (rollback, no audit)');
  }
}

/**
 * Packet46-E: BillingService.applyOneTimePurchaseEffect standalone
 * whole-op (caller-tx leaf promoted, recordRedemption Packet45-E
 * pattern). Same conditional PENDING/PAID claim + LIMIT_INCREASE /
 * RATE_TIER / FEATURE_UNLOCK effects as the in-closure step;
 * gated audit: only a claim won by THIS tx commits with the
 * caller's D1 descriptor (billing.purchase.applied). No purchase /
 * already APPLIED/CANCELLED / concurrent claim winner rolls back
 * via sentinel — no AuditLog spam, no override move (exactly-once;
 * audit in-tx fail-closed). Purchase tenant/fee/type/effect are
 * read in-tx for the descriptor (immutable snapshot fields; the
 * conditional claim is the guard). RATE_TIER money exact:
 * perOrderRateText bignumber HALF_UP 4dp once, stored Decimal(12,4)
 * and audited as the same exact value. Existing billing.money
 * closure/purpose only (flag OFF, money class, operator or
 * registered system job identity by the caller); no secret columns
 * selected. Caller-tx legs keep the Prisma primitive; converted
 * SQL callers compose applyOneTimePurchaseEffectRow.
 */
export async function applyOneTimePurchaseEffectWholeOpRow(
  tx: PlatformTx,
  invoiceId: string,
  now: Date,
): Promise<ApplyOneTimePurchaseEffectWholeOpResult> {
  const purchases = await query<{
    id: string;
    tenantId: string;
    type: string;
    feeKey: string;
    effect: Record<string, unknown> | null;
    status: string;
  }>(
    tx,
    'SELECT id, "tenantId", type::text AS type, "feeKey", effect, ' +
      'status::text AS status FROM "TenantPurchase" ' +
      'WHERE "invoiceId" = $1 LIMIT 1',
    [invoiceId],
  );
  const purchase = purchases[0];
  if (
    !purchase ||
    (purchase.status !== 'PENDING' && purchase.status !== 'PAID')
  ) {
    throw new NoPurchaseEffectError();
  }
  const skipped: PaidInvoiceEffectsResult['skippedUnlimitedLimits'] = [];
  const applied = await applyOneTimePurchaseEffectSql(
    tx,
    invoiceId,
    now,
    skipped,
  );
  if (!applied) throw new NoPurchaseEffectError();
  const rateText =
    purchase.type === 'RATE_TIER'
      ? perOrderRateText(
          ((purchase.effect ?? {}) as Record<string, unknown>).perOrderRate,
        )
      : null;
  return {
    id: applied.id,
    type: applied.type,
    tenantId: purchase.tenantId,
    feeKey: purchase.feeKey,
    invoiceId,
    perOrderRate: rateText === null ? null : Number(rateText),
    skippedUnlimitedLimits: skipped,
  };
}

export interface ApplyPaidInvoiceEffectsWholeOpResult {
  purchaseApplied: { id: string; type: string } | null;
  extended: { currentPeriodStart: Date; currentPeriodEnd: Date } | null;
  reactivated: boolean;
  emailTopUp: { topUpId: string; emailsGranted: number } | null;
  smsTopUp: { topUpId: string; smsGranted: number } | null;
  /** Exact deposit applied (bignumber HALF_UP 2dp once), 0 = none. */
  depositApplied: number;
  invoiceId: string;
  invoiceNumber: string;
  kind: string;
  tenantId: string;
  transitioned: boolean;
  missingGrantApplies: MissingGrantApply[];
  skippedUnlimitedLimits: PaidInvoiceEffectsResult['skippedUnlimitedLimits'];
}

/** Sentinel: no paid-effect leg mutated in this tx — roll back, no audit. */
export class NoPaidInvoiceEffectsError extends Error {
  constructor() {
    super('applyPaidInvoiceEffects applied nothing (rollback, no audit)');
  }
}

/**
 * Packet47-E: BillingService.applyPaidInvoiceEffects standalone
 * whole-op (caller-tx leaf promoted, applyOneTimePurchaseEffect
 * Packet46-E pattern). Invoice row re-read FOR UPDATE in-tx and
 * must be PAID (caller snapshots ignored except the id; missing /
 * not-PAID = no-op sentinel, never extend on unpaid money — the
 * caller-tx primitive keeps Prisma's snapshot semantics
 * byte-identical). Legs are the in-closure
 * applyPaidInvoiceEffectsRow unchanged: purchase claim,
 * email/SMS top-up claims, trusted-deposit apply on transition
 * (exact metadataMoneyText bignumber HALF_UP 2dp once; RATE_TIER
 * perOrderRateText 4dp once inside the purchase leg), METERED /
 * fixed subscription extension, tenant reactivation mirror
 * (tenant status re-read in-tx, P8-A divergence kept).
 * Gated audit: only a leg actually mutated by THIS tx commits
 * with the caller's D1 descriptor (billing.invoice.paid_effects,
 * in-tx fail-closed); a replay with transitioned=false whose
 * claims are all already won rolls back via sentinel — no
 * AuditLog spam, no double credit/hold. `transitioned` keeps
 * caller-tx semantics: true only when the caller performed the
 * PAID transition (extension/deposit legs are not replay-safe
 * under transitioned=true, same as Prisma). Existing
 * billing.money closure/purpose only (flag OFF, money class,
 * operator or registered system job identity by the caller); no
 * secret columns selected. Converted SQL callers keep composing
 * applyPaidInvoiceEffectsRow in their own tx.
 */
export async function applyPaidInvoiceEffectsWholeOpRow(
  tx: PlatformTx,
  invoiceId: string,
  now: Date,
  transitioned: boolean,
  settings: PaidEffectsSettings,
): Promise<ApplyPaidInvoiceEffectsWholeOpResult> {
  const invoice = await invoiceEffectRow(tx, invoiceId, true);
  if (!invoice || invoice.status !== 'PAID') {
    throw new NoPaidInvoiceEffectsError();
  }
  const effects = await applyPaidInvoiceEffectsRow(
    tx,
    invoice,
    now,
    transitioned,
    settings,
  );
  const mutated =
    effects.purchaseApplied !== null ||
    effects.extended !== null ||
    effects.reactivated ||
    effects.emailTopUp !== null ||
    effects.smsTopUp !== null ||
    bn(effects.depositAppliedText).isGreaterThan(0);
  if (!mutated) throw new NoPaidInvoiceEffectsError();
  return {
    purchaseApplied: effects.purchaseApplied,
    extended: effects.extended,
    reactivated: effects.reactivated,
    emailTopUp: effects.emailTopUp,
    smsTopUp: effects.smsTopUp,
    depositApplied: Number(effects.depositAppliedText),
    invoiceId: invoice.id,
    invoiceNumber: invoice.number,
    kind: invoice.kind,
    tenantId: invoice.tenantId,
    transitioned,
    missingGrantApplies: effects.missingGrantApplies,
    skippedUnlimitedLimits: effects.skippedUnlimitedLimits,
  };
}

export interface ApplyDiscountRowResult {
  invoice: BillingRow;
  tenantId: string;
  discountBefore: number;
  totalBefore: number;
  discountAfter: number;
  totalAfter: number;
}

/**
 * InvoiceService.applyDiscount PlatformTx form: OPEN-only,
 * no payments/applied credit, discount within subtotal,
 * non-taxable trusted-deposit portion kept out of the tax base.
 * Row locked FOR UPDATE (Prisma read-then-update unlocked;
 * stronger, same outcomes). Audit is the caller's descriptor
 * (billing.invoice.discount; before/after from this result).
 */
export async function applyDiscountRow(
  tx: PlatformTx,
  input: {
    invoiceId: string;
    discount: number;
    tax: { ratePercent: number; inclusive: boolean };
    now?: Date;
  },
): Promise<ApplyDiscountRowResult> {
  const now = input.now ?? new Date();
  const rows = await query<Record<string, unknown>>(
    tx,
    `SELECT ${returning(INVOICE_COLS)} FROM "Invoice" ` +
      'WHERE id = $1 LIMIT 1 FOR UPDATE',
    [input.invoiceId],
  );
  if (rows.length === 0) throw new NotFoundException('Invoice not found');
  const invoice = mapRow(INVOICE_COLS, rows[0]) as BillingRow;
  if (invoice.status !== 'OPEN') {
    throw new BadRequestException('Discounts apply only to OPEN invoices');
  }
  const legs = await query<{ payments: string; credits: string }>(
    tx,
    'SELECT (SELECT COUNT(*)::text FROM "Payment" WHERE "invoiceId" = $1) ' +
      'AS payments, (SELECT COUNT(*)::text FROM "CreditNote" ' +
      'WHERE "appliedInvoiceId" = $1) AS credits',
    [input.invoiceId],
  );
  if (Number(legs[0].payments) > 0 || Number(legs[0].credits) > 0) {
    throw new BadRequestException(
      'Invoice already has payments or applied credit — the discount cannot be changed',
    );
  }
  const subtotalText = text2(bn(String(invoice.subtotal)));
  const discountText = text2(bn(moneyText(input.discount)));
  if (bn(discountText).isLessThan(0) || bn(discountText).isGreaterThan(subtotalText)) {
    throw new BadRequestException(
      'Discount must be between 0 and the invoice subtotal',
    );
  }
  const meta = (invoice.metadata ?? {}) as Record<string, unknown>;
  const nonTaxableText = metadataMoneyText(meta.trustedDepositAmount);
  const taxableText = max0Text(
    bn(subtotalText).minus(discountText).minus(nonTaxableText),
  );
  const taxText = input.tax.inclusive
    ? '0.00'
    : text2(bn(taxableText).times(String(input.tax.ratePercent)).dividedBy(100));
  const totalText = text2(bn(subtotalText).minus(discountText).plus(taxText));
  const updatedRows = await query<Record<string, unknown>>(
    tx,
    'UPDATE "Invoice" SET discount = $1::numeric, tax = $2::numeric, ' +
      'total = $3::numeric, "updatedAt" = $4::timestamp ' +
      'WHERE id = $5 AND status = $6::"InvoiceStatus" ' +
      `RETURNING ${returning(INVOICE_COLS)}`,
    [discountText, taxText, totalText, wallTime(now), input.invoiceId, 'OPEN'],
  );
  if (updatedRows.length === 0) {
    throw new BadRequestException('Discounts apply only to OPEN invoices');
  }
  return {
    invoice: mapRow(INVOICE_COLS, updatedRows[0]) as BillingRow,
    tenantId: invoice.tenantId as string,
    discountBefore: Number(invoice.discount),
    totalBefore: Number(invoice.total),
    discountAfter: Number(discountText),
    totalAfter: Number(totalText),
  };
}

export interface CreateInvoiceGeneralInput {
  tenantId: string;
  subscriptionId?: string;
  lines: Array<{ description: string; quantity?: number; unitPrice: number }>;
  discount?: number;
  nonTaxableAmount?: number;
  taxRatePercent?: number;
  dueAt?: Date;
  periodStart?: Date;
  periodEnd?: Date;
  notes?: string;
  applyCredit?: boolean;
  kind?: 'SUBSCRIPTION' | 'ONE_TIME' | 'METERED' | 'MANUAL' | 'TOPUP';
  metadata?: Record<string, unknown>;
  /** SettingsService.getTax() snapshot (Prisma read it in-op). */
  tax: { ratePercent: number; inclusive: boolean };
  now?: Date;
}

/**
 * InvoiceService.createInvoice general PlatformTx form (the
 * standalone/no-caller-tx shape createInvoiceRow deliberately
 * did not cover: own kind/metadata/nonTaxable/applyCredit).
 * Parity: tenant check, line validation, exact subtotal/
 * discount/tax/total, numbering, invoice+lines, open-credit
 * spend/split (unless applyCredit=false), settle, Prisma merge
 * {...created, ...settled}. NO paid effects — Prisma
 * createInvoice never ran them; callers compose
 * applyPaidInvoiceEffectsRow in the same tx when PAID.
 */
export async function createInvoiceGeneralRow(
  tx: PlatformTx,
  input: CreateInvoiceGeneralInput,
): Promise<BillingRow> {
  if (!input.lines?.length) {
    throw new BadRequestException('An invoice needs at least one line');
  }
  const tenants = await query<{ id: string }>(
    tx,
    'SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1',
    [input.tenantId],
  );
  if (!tenants[0]) throw new NotFoundException('Tenant not found');
  const lines = input.lines.map((line) => {
    const quantity = Math.max(1, Math.floor(line.quantity ?? 1));
    const unitPriceText = moneyText(line.unitPrice);
    if (bn(unitPriceText).isLessThan(0)) {
      throw new BadRequestException('Line prices cannot be negative');
    }
    return {
      description: line.description.trim(),
      quantity,
      unitPriceText,
      amountText: text2(bn(unitPriceText).times(quantity)),
    };
  });
  const subtotalText = text2(
    lines.reduce((sum, line) => sum.plus(line.amountText), bn('0')),
  );
  const discountText = max0Text(bn(moneyText(input.discount ?? 0)));
  if (bn(discountText).isGreaterThan(subtotalText)) {
    throw new BadRequestException('Discount cannot exceed the subtotal');
  }
  const nonTaxableText = max0Text(bn(moneyText(input.nonTaxableAmount ?? 0)));
  const taxableText = max0Text(
    bn(subtotalText).minus(discountText).minus(nonTaxableText),
  );
  const rate = input.taxRatePercent ?? input.tax.ratePercent;
  if (typeof rate !== 'number' || !Number.isFinite(rate)) {
    throw new BadRequestException('Tax rate must be a finite number');
  }
  const taxText = input.tax.inclusive
    ? '0.00'
    : text2(bn(taxableText).times(bn(String(rate))).dividedBy(100));
  const totalText = text2(bn(subtotalText).minus(discountText).plus(taxText));
  if (bn(totalText).isLessThan(0)) {
    throw new BadRequestException('Invoice total cannot be negative');
  }
  const now = input.now ?? new Date();
  const dueAt = input.dueAt ?? new Date(now.getTime() + 7 * 86_400_000);
  const number = await nextInvoiceNumberSql(tx, now);
  const invoiceId = randomUUID();
  const rows = await query<Record<string, unknown>>(
    tx,
    'INSERT INTO "Invoice" ("id", "tenantId", "subscriptionId", "number", ' +
      '"status", "subtotal", "discount", "tax", "total", "currency", ' +
      '"dueAt", "paidAt", "periodStart", "periodEnd", "notes", "kind", ' +
      '"metadata", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, ' +
      '$5::"InvoiceStatus", $6::numeric, $7::numeric, $8::numeric, ' +
      '$9::numeric, $10, $11::timestamp, NULL, $12::timestamp, ' +
      '$13::timestamp, $14, $15::"InvoiceKind", $16::jsonb, ' +
      `$17::timestamp, $17::timestamp) RETURNING ${returning(INVOICE_COLS)}`,
    [
      invoiceId,
      input.tenantId,
      input.subscriptionId ?? null,
      number,
      'OPEN',
      subtotalText,
      discountText,
      taxText,
      totalText,
      'BDT',
      wallTime(dueAt),
      input.periodStart ? wallTime(input.periodStart) : null,
      input.periodEnd ? wallTime(input.periodEnd) : null,
      input.notes ?? null,
      input.kind ?? 'MANUAL',
      JSON.stringify(input.metadata ?? {}),
      wallTime(now),
    ],
  );
  const invoice = mapRow(INVOICE_COLS, rows[0]) as BillingRow;
  const lineRows: BillingRow[] = [];
  for (const line of lines) {
    const inserted = await query<Record<string, unknown>>(
      tx,
      'INSERT INTO "InvoiceLine" ("id", "invoiceId", "description", ' +
        '"quantity", "unitPrice", "amount") VALUES ' +
        `($1, $2, $3, $4, $5::numeric, $6::numeric) ` +
        `RETURNING ${returning(INVOICE_LINE_COLS)}`,
      [
        randomUUID(),
        invoiceId,
        line.description,
        line.quantity,
        line.unitPriceText,
        line.amountText,
      ],
    );
    lineRows.push(mapRow(INVOICE_LINE_COLS, inserted[0]) as BillingRow);
  }
  invoice.lines = lineRows;
  if (input.applyCredit !== false && bn(totalText).isGreaterThan(0)) {
    await applyOpenCreditSql(tx, input.tenantId, invoiceId);
  }
  const settled = await settleInvoiceSql(tx, invoiceId, now);
  return {
    ...invoice,
    paidAmount: Number(settled.paidText),
    creditAmount: Number(settled.creditText),
    remaining: Number(settled.remainingText),
    status: settled.status,
    total: Number(settled.totalText),
  };
}
