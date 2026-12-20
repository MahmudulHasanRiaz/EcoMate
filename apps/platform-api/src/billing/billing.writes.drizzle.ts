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
import { validatePricingDocument } from '../pricing/pricing-document';
import {
  COUPON_COLS,
  PAYMENT_METHOD_COLS,
  PAYMENT_PROOF_COLS,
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
import type { CreateQuoteInput } from './quotes.service';

/**
 * Drizzle/SQL-first SAFE write path for platform billing (closure
 * `billing.writes`, purpose `billing.write`, platform P5-A; follows
 * the blog.writes P4 pattern). Pure functions on a PlatformTx minted
 * via withPlatform; parameterized pure SQL only ($1 placeholders,
 * Rust/SQLx-shareable), whole logical operation per tx (pre-reads,
 * conditional claim, mutation, response re-read on the same handle),
 * D1 audit descriptor inserted by the facade in the same tx
 * fail-closed. The Prisma path keeps its post-commit
 * AuditService.record() byte-identical; the SQL path never calls it.
 *
 * COORDINATOR INTEGRATION (shared files, not edited here): register
 * closure 'billing.writes' + env pass-throughs OFF
 * (PLATFORM_DRIZZLE_CLOSURE_BILLING_WRITES + key in
 * PLATFORM_DRIZZLE_CLOSURES in compose/.env.example/platform
 * .env.example/portainer), purpose 'billing.write' (operator roles
 * SUPERADMIN/BILLING/SUPPORT — union of the billing console write
 * guards; rejectProof is the SUPPORT one, the rest are
 * SUPERADMIN/BILLING; default + allowlisted operationClass 'write'
 * ONLY, money stays pinned), and add exact `bignumber.js@11.1.5` to
 * apps/platform-api/package.json dependencies (DEC-13; present in
 * the workspace root tree today, not yet a platform-api dep). The
 * casts below compile pre-registration; pre-registration the flag
 * check fails to Prisma (snapshot guard) and the purpose mint throws.
 *
 * CONVERTED (no money posting, no exactly-once entitlement effect):
 * payment-method create/update/delete, coupon + offer create,
 * coupon update, proof reject (conditional PENDING claim) + tenant
 * proof submit (PENDING insert, partial-unique backstop), deposit /
 * refund REQUEST inserts + review REJECT branches, quote
 * create/send/decline/expire, postpaid grant/revoke, trusted
 * disable. State transitions are conditional updates with
 * affected-count assertion (stronger than the Prisma read-then-
 * unconditional-update where that was the old shape; same errors).
 *
 * PINNED PRISMA (money-posting / exactly-once / payment-state, not
 * provably safe in this batch): approveProof + applyPaidInvoice
 * Effects + applyOneTimePurchaseEffect (payment posting, settle,
 * subscription extension/reactivation, top-up credit, purchase
 * claim), BillingService.createInvoice + InvoiceService.create
 * Invoice/settleInvoice/applyOpenCredit/applyDiscount/nextInvoice
 * Number (numbering, credit split/spend, PAID transition),
 * createCreditNote (open-credit mint + settle/effects), offers
 * applyToInvoice/recordRedemption (discount + redemption + settle
 * + effects), deposit/refund review APPROVED branches (credit-note
 * mint), billing-mode enableTrusted/applyPaidDeposit/apply
 * UnappliedPaidDeposits/monthEndTopUp (held-deposit money, peak
 * persist, multi-tx invoice creation), quotes accept (pricing
 * overrides + plan change + mark, multi-service non-atomic).
 *
 * Money: DTO amounts arrive as JS numbers (controller-validated
 * maxDecimalPlaces 2). They enter exact arithmetic via their
 * shortest round-trip decimal text into bignumber.js and are
 * rounded ONCE, HALF_UP 2dp, at the persist boundary, then bound
 * as text ::numeric — never float arithmetic, never Number() on a
 * DB decimal (DB text is compared with bignumber, returned via
 * BigNumber exactly like billing.reads). Non-finite input
 * throws BadRequest (Prisma path would fail at the DB/DTO layer;
 * invalid-input-only divergence).
 *
 * Identity: operator writes require {id, role} threaded from the
 * guard-authenticated user; a bare actorId string fails closed
 * when the flag is on (domains.writes precedent) — callers outside
 * this module (plan-change-requests quotes controller) must thread
 * the user object before flip. Tenant/job surfaces (proof submit,
 * deposit/refund request, quote expire) mint a system context
 * naming the surface, never a fake operator (D2); their audit rows
 * therefore carry actorType SYSTEM where the Prisma path wrote
 * PLATFORM with actorId NULL (D1 divergence, noted for flip).
 *
 * Parity: same validation order/messages/exceptions as the Prisma
 * path; SQLSTATE 23505/23503 rethrown P2002/P2003-shaped; ids are
 * randomUUID() inside the closure (Prisma @default(uuid()) is
 * client-side; whole-tx retry must not reuse a rolled-back id);
 * createdAt/updatedAt bound as one JS `now` wall-time text into
 * timestamp(3) (blog.writes convention); RETURNING lists reuse the
 * billing.reads column specs so row shapes are identical.
 */

export const BILLING_WRITES_CLOSURE = 'billing.writes' as const;
export const BILLING_WRITE_PURPOSE = 'billing.write' as const;

export type BillingWriteDeps = BillingReadDeps;

/** Flag check, fail-to-Prisma (billing.reads snapshot-guard shape). */
export function billingWritesEnabled(deps: BillingWriteDeps): boolean {
  return !!deps.platformDb;
}

export type BillingWriteIdentity =
  | { actor: BillingActor | undefined }
  | { systemJob: string };

/**
 * Run one billing write closure with its D1 audit descriptor.
 * Only call when billingWritesEnabled(deps).
 */
export function runBillingWrite<T>(
  deps: BillingWriteDeps,
  identity: BillingWriteIdentity,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  audit: PlatformAuditDescriptor | ((result: any) => PlatformAuditDescriptor),
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  const ctx =
    'systemJob' in identity
      ? mintSystemContext({
          job: identity.systemJob,
          purpose: BILLING_WRITE_PURPOSE as PlatformPurpose,
          operationClass: 'write',
        })
      : mintOperatorWriteContext(identity.actor);
  return deps.platformDb!.withPlatform(ctx, fn, { audit });
}

function mintOperatorWriteContext(actor: BillingActor | undefined) {
  if (!actor?.id || !actor?.role) {
    throw new BadRequestException(
      'Operator identity with role is required for this write',
    );
  }
  return mintOperatorContext({
    operatorId: actor.id,
    role: actor.role as PlatformRole,
    purpose: BILLING_WRITE_PURPOSE as PlatformPurpose,
    operationClass: 'write',
  });
}

/**
 * Exact money text for a numeric(12,2) bind: bignumber from the
 * number's decimal text, rounded once HALF_UP 2dp (DEC-13).
 */
export function moneyText(value: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BadRequestException('Amount must be a finite number');
  }
  return new BigNumber(String(value))
    .decimalPlaces(2, BigNumber.ROUND_HALF_UP)
    .toFixed(2);
}

/** Wall-time text for timestamp(3) binds (blog.writes convention). */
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

function returning(
  specs: Parameters<typeof selectCols>[1],
): string {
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

async function assertTenantExists(
  tx: PlatformTx,
  tenantId: string,
): Promise<void> {
  const rows = await query(tx, 'SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1', [
    tenantId,
  ]);
  if (rows.length === 0) throw new NotFoundException('Tenant not found');
}

// ── payment methods ─────────────────────────────────────────────────

export interface PaymentMethodWriteData {
  type: string;
  name: string;
  accountName: string | null;
  accountNumber: string | null;
  instructions: string | null;
  qrMediaUrl: string | null;
  isActive: boolean;
  visibility: string;
  sortOrder: number;
}

export async function createPaymentMethod(
  tx: PlatformTx,
  data: PaymentMethodWriteData,
): Promise<BillingRow> {
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'INSERT INTO "PaymentMethod" ("id", "type", "name", "accountName", ' +
      '"accountNumber", "instructions", "qrMediaUrl", "isActive", ' +
      '"visibility", "sortOrder", "createdAt", "updatedAt") VALUES ' +
      '($1, $2::"PaymentMethodType", $3, $4, $5, $6, $7, $8, ' +
      `$9::"PaymentMethodVisibility", $10, $11::timestamp, $12::timestamp) ` +
      `RETURNING ${returning(PAYMENT_METHOD_COLS)}`,
    [
      randomUUID(),
      data.type,
      data.name,
      data.accountName,
      data.accountNumber,
      data.instructions,
      data.qrMediaUrl,
      data.isActive,
      data.visibility,
      data.sortOrder,
      now,
      now,
    ],
  );
  return mapRow(PAYMENT_METHOD_COLS, rows[0]);
}

const METHOD_UPDATE_COLUMNS: ReadonlySet<string> = new Set([
  'type',
  'name',
  'accountName',
  'accountNumber',
  'instructions',
  'qrMediaUrl',
  'isActive',
  'visibility',
  'sortOrder',
]);

export async function updatePaymentMethod(
  tx: PlatformTx,
  id: string,
  data: Record<string, unknown>,
): Promise<{ row: BillingRow; before: BillingRow }> {
  const before = await rowById(tx, 'PaymentMethod', PAYMENT_METHOD_COLS, id);
  if (!before) throw new NotFoundException('Payment method not found');
  const params: unknown[] = [];
  const sets: string[] = [];
  for (const [column, value] of Object.entries(data)) {
    if (!METHOD_UPDATE_COLUMNS.has(column)) {
      throw new Error(`Unknown PaymentMethod write column: ${column}`);
    }
    params.push(value);
    const cast =
      column === 'type'
        ? '::"PaymentMethodType"'
        : column === 'visibility'
          ? '::"PaymentMethodVisibility"'
          : '';
    sets.push(`"${column}" = $${params.length}${cast}`);
  }
  params.push(wallTime(new Date()));
  sets.push(`"updatedAt" = $${params.length}::timestamp`);
  params.push(id);
  const rows = await query(
    tx,
    `UPDATE "PaymentMethod" SET ${sets.join(', ')} WHERE id = $${params.length} ` +
      `RETURNING ${returning(PAYMENT_METHOD_COLS)}`,
    params,
  );
  if (rows.length === 0) {
    throw new NotFoundException('Payment method not found');
  }
  return { row: mapRow(PAYMENT_METHOD_COLS, rows[0]), before };
}

export interface DeletePaymentMethodWholeOpResult {
  /** Locked snapshot, narrowed: no account/instruction secrets. */
  before: {
    id: string;
    type: string;
    name: string;
    isActive: boolean;
    visibility: string;
    sortOrder: number;
  };
  /** Exact reference counts the delete decision was made on. */
  referenceCounts: { proofs: number; payments: number; deposits: number };
}

/**
 * Packet55-E: BillingService.deleteMethod whole-op deepen. The
 * method row is read FOR UPDATE inside the billing.writes tx
 * (serialising against requestDeposit's method lock, updateMethod
 * and a concurrent delete; an FK KEY SHARE from a concurrent
 * proof/payment/deposit insert likewise conflicts, so the counts
 * below can no longer race a referencing insert into a raw FK
 * failure). The reference counts now include PrepaidDeposit —
 * previously uncounted, so a deposit-only method fell through to
 * the Restrict FK and surfaced P2003-shaped instead of the 409.
 * Only narrowed columns are selected (never accountName/
 * accountNumber/instructions/qrMediaUrl); the locked snapshot +
 * exact counts feed the caller's D1 audit descriptor in-tx
 * fail-closed — previously the audit carried the full unlocked
 * row including accountNumber. Existing billing.writes
 * closure/purpose only, flag OFF. Prisma leg byte-identical
 * (its message/counts unchanged; SQL 409 message now names
 * deposits too).
 */
export async function deletePaymentMethodWholeOpRow(
  tx: PlatformTx,
  id: string,
): Promise<DeletePaymentMethodWholeOpResult> {
  const rows = await query<DeletePaymentMethodWholeOpResult['before']>(
    tx,
    'SELECT id, type::text AS type, name, "isActive", ' +
      'visibility::text AS visibility, "sortOrder" ' +
      'FROM "PaymentMethod" WHERE id = $1 LIMIT 1 FOR UPDATE',
    [id],
  );
  const before = rows[0];
  if (!before) throw new NotFoundException('Payment method not found');
  const counts = await query<{
    proofs: string;
    payments: string;
    deposits: string;
  }>(
    tx,
    'SELECT (SELECT count(*)::text FROM "PaymentProof" WHERE "methodId" = $1) AS proofs, ' +
      '(SELECT count(*)::text FROM "Payment" WHERE "methodId" = $1) AS payments, ' +
      '(SELECT count(*)::text FROM "PrepaidDeposit" WHERE "methodId" = $1) AS deposits',
    [id],
  );
  const referenceCounts = {
    proofs: Number(counts[0].proofs),
    payments: Number(counts[0].payments),
    deposits: Number(counts[0].deposits),
  };
  if (
    referenceCounts.proofs > 0 ||
    referenceCounts.payments > 0 ||
    referenceCounts.deposits > 0
  ) {
    throw new ConflictException(
      'Payment method is referenced by payment proofs, payments or deposits; deactivate it instead of deleting',
    );
  }
  const deleted = await query(
    tx,
    'DELETE FROM "PaymentMethod" WHERE id = $1 RETURNING id',
    [id],
  );
  if (deleted.length === 0) {
    throw new NotFoundException('Payment method not found');
  }
  return { before, referenceCounts };
}

/** Before-only shape kept for existing golden callers (P5-A). */
export async function deletePaymentMethod(
  tx: PlatformTx,
  id: string,
): Promise<{ before: DeletePaymentMethodWholeOpResult['before'] }> {
  const { before } = await deletePaymentMethodWholeOpRow(tx, id);
  return { before };
}

// ── coupons / offers ────────────────────────────────────────────────

export interface CouponWriteData {
  code: string;
  type: string;
  value: number;
  duration: string;
  durationMonths: number | null;
  planIds: string[];
  maxRedemptions: number | null;
  expiresAt: Date | null;
  isActive: boolean;
}

export interface CreateCouponWholeOpResult {
  coupon: BillingRow;
  /** Exact 2dp text bound into the row; audit descriptor reuses it. */
  valueText: string;
}

/**
 * Packet53-E: coupon/offer create whole-op deepen (shared leaf of
 * BillingService.createCoupon + OffersService.createOffer). A
 * per-code advisory xact lock serialises same-code creates across
 * both entry points inside the billing.writes tx, so the offer
 * pre-check can no longer race a concurrent insert into a raw
 * unmapped P2002 (the coupon leg keeps its unique-index backstop,
 * caller-mapped to its 409). The value is rounded ONCE (exact
 * bignumber HALF_UP 2dp, moneyText); that same text is bound into
 * the row AND returned for the caller's D1 audit descriptor in-tx
 * fail-closed — previously both audits carried the raw input
 * value (10.005 audited, 10.01 stored). A raw value that rounds
 * to 0.00 (offer percent/fixed 0.004 passes the raw service
 * checks) fails closed instead of minting a worthless coupon.
 * Existing billing.writes closure/purpose only, flag OFF; no
 * secret columns selected (existing-code probe reads id only).
 * Prisma legs byte-identical.
 */
export async function createCouponWholeOpRow(
  tx: PlatformTx,
  data: CouponWriteData,
  opts: { preCheckExisting?: boolean; conflictMessage?: string } = {},
): Promise<CreateCouponWholeOpResult> {
  await query(tx, 'SELECT pg_advisory_xact_lock(hashtext($1))', [
    `ecomate:coupon-code:${data.code}`,
  ]);
  if (opts.preCheckExisting) {
    const existing = await query(
      tx,
      'SELECT id FROM "Coupon" WHERE code = $1 LIMIT 1',
      [data.code],
    );
    if (existing.length > 0) {
      throw new ConflictException(
        opts.conflictMessage ?? 'A coupon with this code already exists',
      );
    }
  }
  const valueText = moneyText(data.value);
  if (new BigNumber(valueText).isLessThanOrEqualTo(0)) {
    throw new BadRequestException('Coupon value must be at least 0.01');
  }
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'INSERT INTO "Coupon" ("id", "code", "type", "value", "duration", ' +
      '"durationMonths", "planIds", "maxRedemptions", "redeemedCount", ' +
      '"expiresAt", "isActive", "createdAt", "updatedAt") VALUES ' +
      '($1, $2, $3::"CouponType", $4::numeric, $5::"CouponDuration", $6, ' +
      '$7::text[], $8, 0, $9::timestamp, $10, $11::timestamp, ' +
      `$12::timestamp) RETURNING ${returning(COUPON_COLS)}`,
    [
      randomUUID(),
      data.code,
      data.type,
      valueText,
      data.duration,
      data.durationMonths,
      data.planIds,
      data.maxRedemptions,
      data.expiresAt ? wallTime(data.expiresAt) : null,
      data.isActive,
      now,
      now,
    ],
  );
  return { coupon: mapRow(COUPON_COLS, rows[0]), valueText };
}

/** Row-only shape kept for existing golden callers (P5-A). */
export async function createCouponRow(
  tx: PlatformTx,
  data: CouponWriteData,
  opts: { preCheckExisting?: boolean; conflictMessage?: string } = {},
): Promise<BillingRow> {
  const { coupon } = await createCouponWholeOpRow(tx, data, opts);
  return coupon;
}

export interface UpdateCouponWholeOpResult {
  row: BillingRow;
  before: BillingRow;
  /** Exact 2dp text of the stored value; audit descriptor reuses it. */
  valueText: string;
}

/**
 * Packet54-E: BillingService.updateCoupon whole-op deepen (follows
 * Packet53-E coupon/offer create, same entity). The coupon row is
 * read FOR UPDATE inside the billing.writes tx, serialising against
 * recordRedemptionWholeOpRow / the cap-conditional counter update
 * (Packet45-E, same row lock), so the maxRedemptions >=
 * redeemedCount guard can no longer race a concurrent redemption
 * increment into landing a cap below the redeemed count —
 * previously an unlocked read-then-unconditional-update. The UPDATE
 * repeats the cap guard conditionally (defence in depth). The
 * stored value (numeric(12,2), not editable here) is returned as
 * exact bignumber text rounded ONCE HALF_UP 2dp for the caller's
 * D1 audit descriptor in-tx fail-closed, with before/after taken
 * from the locked/stored rows — previously the audit carried only
 * the raw requested `data` and an unlocked before snapshot, with
 * no value/redeemedCount context. Existing billing.writes
 * closure/purpose only, flag OFF; no secret columns selected
 * (COUPON_COLS only). Prisma leg byte-identical. Validation
 * order/messages kept: 404, then cap 400.
 */
export async function updateCouponWholeOpRow(
  tx: PlatformTx,
  id: string,
  data: {
    isActive?: boolean;
    maxRedemptions?: number;
    expiresAt?: Date;
  },
): Promise<UpdateCouponWholeOpResult> {
  const beforeRows = await query(
    tx,
    `SELECT ${returning(COUPON_COLS)} FROM "Coupon" WHERE id = $1 ` +
      'LIMIT 1 FOR UPDATE',
    [id],
  );
  if (beforeRows.length === 0) {
    throw new NotFoundException('Coupon not found');
  }
  const before = mapRow(COUPON_COLS, beforeRows[0]);
  // mapRow values are unknown; redeemedCount is a non-null Int column,
  // so narrow it before comparing (TS18046) and fail closed on drift.
  const redeemedCount = before.redeemedCount;
  if (
    data.maxRedemptions !== undefined &&
    (typeof redeemedCount !== 'number' ||
      !Number.isInteger(redeemedCount) ||
      data.maxRedemptions < redeemedCount)
  ) {
    throw new BadRequestException(
      'maxRedemptions cannot be below the redeemed count',
    );
  }
  const params: unknown[] = [];
  const sets: string[] = [];
  if (data.isActive !== undefined) {
    params.push(data.isActive);
    sets.push(`"isActive" = $${params.length}`);
  }
  if (data.maxRedemptions !== undefined) {
    params.push(data.maxRedemptions);
    sets.push(`"maxRedemptions" = $${params.length}`);
  }
  if (data.expiresAt !== undefined) {
    params.push(wallTime(data.expiresAt));
    sets.push(`"expiresAt" = $${params.length}::timestamp`);
  }
  params.push(wallTime(new Date()));
  sets.push(`"updatedAt" = $${params.length}::timestamp`);
  params.push(id);
  const idParam = params.length;
  let guard = '';
  if (data.maxRedemptions !== undefined) {
    params.push(data.maxRedemptions);
    guard = ` AND "redeemedCount" <= $${params.length}`;
  }
  const rows = await query(
    tx,
    `UPDATE "Coupon" SET ${sets.join(', ')} WHERE id = $${idParam}${guard} ` +
      `RETURNING ${returning(COUPON_COLS)}`,
    params,
  );
  if (rows.length === 0) {
    if (data.maxRedemptions !== undefined) {
      throw new BadRequestException(
        'maxRedemptions cannot be below the redeemed count',
      );
    }
    throw new NotFoundException('Coupon not found');
  }
  const row = mapRow(COUPON_COLS, rows[0]);
  const valueText = new BigNumber(String(row.value))
    .decimalPlaces(2, BigNumber.ROUND_HALF_UP)
    .toFixed(2);
  return { row, before, valueText };
}

/** Row+before shape kept for existing golden callers (P5-A). */
export async function updateCouponRow(
  tx: PlatformTx,
  id: string,
  data: {
    isActive?: boolean;
    maxRedemptions?: number;
    expiresAt?: Date;
  },
): Promise<{ row: BillingRow; before: BillingRow }> {
  const { row, before } = await updateCouponWholeOpRow(tx, id, data);
  return { row, before };
}

// ── payment proofs: reject + tenant submit ──────────────────────────

export interface RejectProofResult {
  proofId: string;
  tenantId: string;
  tenantName: string;
  ownerEmail: string;
  invoiceNumber: string;
}

export interface RejectProofWholeOpResult extends RejectProofResult {
  invoiceId: string;
  /** Exact 2dp text of the locked row amount; audit reuses it. */
  amountText: string;
}

/**
 * Packet56-E: BillingService.rejectProof whole-op deepen. The
 * proof row is read FOR UPDATE inside the billing.writes tx
 * (narrowed columns only — never transactionId/senderNumber/
 * screenshotUrl/note), so a concurrent approveProof conditional
 * claim blocks on the lock and then re-evaluates PENDING to the
 * already-reviewed 409 instead of racing this reject, and the
 * tenant/invoice snapshot for the post-commit mail can no longer
 * be read from a proof that flipped between read and claim —
 * previously an unlocked join read-then-conditional-update. The
 * stored amount (numeric(12,2)) is returned as exact bignumber
 * text rounded ONCE HALF_UP 2dp for the caller's D1 audit
 * descriptor in-tx fail-closed (row amount = audit amount) —
 * previously the audit carried only the reason, no amount,
 * status or invoice context. The PENDING conditional claim is
 * kept as defence in depth. Existing billing.writes
 * closure/purpose only, flag OFF. Prisma leg byte-identical.
 * Validation order/messages kept: 404, then already-reviewed 409.
 */
export async function rejectProofWholeOpRow(
  tx: PlatformTx,
  id: string,
  cleanReason: string,
  actorId: string | undefined,
): Promise<RejectProofWholeOpResult> {
  const proofs = await query<{
    tenantId: string;
    invoiceId: string;
    amount: string;
    status: string;
  }>(
    tx,
    'SELECT "tenantId", "invoiceId", amount::text AS amount, ' +
      'status::text AS status FROM "PaymentProof" WHERE id = $1 ' +
      'LIMIT 1 FOR UPDATE',
    [id],
  );
  const proof = proofs[0];
  if (!proof) {
    throw new NotFoundException('Payment proof not found');
  }
  const rows = await query<{
    tenantName: string;
    ownerEmail: string;
    invoiceNumber: string;
  }>(
    tx,
    'SELECT t.name AS "tenantName", t."ownerEmail" AS "ownerEmail", ' +
      'i.number AS "invoiceNumber" FROM "Tenant" t ' +
      'JOIN "Invoice" i ON i.id = $2 WHERE t.id = $1 LIMIT 1',
    [proof.tenantId, proof.invoiceId],
  );
  if (rows.length === 0) {
    throw new NotFoundException('Payment proof not found');
  }
  const amountText = new BigNumber(proof.amount)
    .decimalPlaces(2, BigNumber.ROUND_HALF_UP)
    .toFixed(2);
  const now = wallTime(new Date());
  const claimed = await query(
    tx,
    'UPDATE "PaymentProof" SET status = $1::"PaymentProofStatus", ' +
      '"reviewedBy" = $2, "reviewedAt" = $3::timestamp, ' +
      '"rejectionReason" = $4, "updatedAt" = $5::timestamp ' +
      'WHERE id = $6 AND status = $7::"PaymentProofStatus" RETURNING id',
    ['REJECTED', actorId ?? null, now, cleanReason, now, id, 'PENDING'],
  );
  if (claimed.length === 0) {
    throw new ConflictException('This payment proof was already reviewed');
  }
  return {
    proofId: id,
    tenantId: proof.tenantId,
    invoiceId: proof.invoiceId,
    amountText,
    ...rows[0],
  };
}

/** Base shape kept for existing golden callers (P5-A). */
export async function rejectProofRow(
  tx: PlatformTx,
  id: string,
  cleanReason: string,
  actorId: string | undefined,
): Promise<RejectProofResult> {
  const { proofId, tenantId, tenantName, ownerEmail, invoiceNumber } =
    await rejectProofWholeOpRow(tx, id, cleanReason, actorId);
  return { proofId, tenantId, tenantName, ownerEmail, invoiceNumber };
}

export interface SubmitProofWriteData {
  invoiceId: string;
  methodId: string;
  amount: number;
  transactionId: string;
  senderNumber?: string | null;
  note?: string | null;
}

export interface SubmitProofWholeOpResult {
  proof: BillingRow;
  invoiceNumber: string;
  /** Exact 2dp text bound into the row; audit descriptor reuses it. */
  amountText: string;
}

/**
 * Packet50-E: BillingService.submitProof whole-op deepen. The
 * invoice row is now read FOR UPDATE inside the billing.writes tx
 * (serialising against settle/approve whole-ops, which lock the
 * same row) so a proof can never land on an invoice that flipped
 * OPEN->PAID between the status check and the insert — previously
 * an unlocked read-then-insert race. The amount is rounded ONCE
 * (exact bignumber HALF_UP 2dp, moneyText) and that same text is
 * bound into the row AND returned for the caller's D1 audit
 * descriptor in-tx fail-closed — previously the audit carried
 * String(dto.amount) raw (250.005 audited, 250.01 stored).
 * Duplicate (methodId, transactionId) still guarded by the
 * in-tx probe + partial-unique backstop. Existing billing.writes
 * closure/purpose only, flag OFF; no secret columns selected
 * (method id/name/type only). Prisma leg byte-identical.
 */
export async function submitProofRow(
  tx: PlatformTx,
  tenantId: string,
  dto: SubmitProofWriteData,
): Promise<SubmitProofWholeOpResult> {
  const invoices = await query<{
    id: string;
    tenantId: string;
    status: string;
    number: string;
  }>(
    tx,
    'SELECT id, "tenantId", status::text AS status, number FROM "Invoice" ' +
      'WHERE id = $1 LIMIT 1 FOR UPDATE',
    [dto.invoiceId],
  );
  const invoice = invoices[0];
  if (!invoice) throw new NotFoundException('Invoice not found');
  if (invoice.tenantId !== tenantId) {
    throw new BadRequestException('The invoice does not belong to this tenant');
  }
  if (invoice.status !== 'OPEN') {
    throw new ConflictException(
      `This invoice is ${invoice.status} and cannot take a payment proof`,
    );
  }
  const methods = await query<{
    id: string;
    isActive: boolean;
    visibility: string;
  }>(
    tx,
    'SELECT id, "isActive", visibility::text AS visibility ' +
      'FROM "PaymentMethod" WHERE id = $1 LIMIT 1',
    [dto.methodId],
  );
  const method = methods[0];
  if (!method) throw new NotFoundException('Payment method not found');
  if (!method.isActive) {
    throw new BadRequestException('This payment method is not active');
  }
  if (method.visibility === 'ADMIN_ONLY') {
    throw new BadRequestException('This payment method is not available');
  }
  const transactionId = dto.transactionId.trim();
  const existing = await query(
    tx,
    'SELECT id FROM "PaymentProof" WHERE "methodId" = $1 ' +
      'AND "transactionId" = $2 AND status IN ' +
      '($3::"PaymentProofStatus", $4::"PaymentProofStatus") LIMIT 1',
    [dto.methodId, transactionId, 'PENDING', 'APPROVED'],
  );
  if (existing.length > 0) {
    throw new ConflictException(
      'This transaction id was already submitted for this payment method',
    );
  }
  const amountText = moneyText(dto.amount);
  const now = wallTime(new Date());
  // Partial unique index (methodId, transactionId) WHERE status IN
  // (PENDING, APPROVED) is the race backstop; a 23505 here surfaces
  // P2002-shaped exactly like the Prisma create race.
  const rows = await query(
    tx,
    'INSERT INTO "PaymentProof" ("id", "invoiceId", "tenantId", "methodId", ' +
      '"amount", "transactionId", "senderNumber", "screenshotUrl", "note", ' +
      '"status", "reviewedBy", "reviewedAt", "rejectionReason", ' +
      '"createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5::numeric, $6, ' +
      '$7, NULL, $8, $9::"PaymentProofStatus", NULL, NULL, NULL, ' +
      `$10::timestamp, $11::timestamp) RETURNING ${returning(PAYMENT_PROOF_COLS)}`,
    [
      randomUUID(),
      invoice.id,
      tenantId,
      dto.methodId,
      amountText,
      transactionId,
      dto.senderNumber ?? null,
      dto.note ?? null,
      'PENDING',
      now,
      now,
    ],
  );
  const proof = mapRow(PAYMENT_PROOF_COLS, rows[0]);
  const methodRows = await query(
    tx,
    'SELECT id, name, type::text AS type FROM "PaymentMethod" WHERE id = $1 LIMIT 1',
    [dto.methodId],
  );
  proof.method = methodRows[0] ?? null;
  return { proof, invoiceNumber: invoice.number, amountText };
}

// ── deposits / refunds: request + reject branch ─────────────────────

export interface RequestDepositWholeOpResult {
  deposit: BillingRow;
  /** Exact 2dp text bound into the row; audit descriptor reuses it. */
  amountText: string;
}

/**
 * Packet52-E: DepositService.requestDeposit whole-op deepen
 * (mirror of Packet51-E requestRefund). The payment-method row
 * is read FOR UPDATE inside the billing.writes tx, so a method
 * deactivated / made ADMIN_ONLY / deleted concurrently
 * serialises against the request instead of the unlocked
 * check-then-insert accepting a just-disabled method. The
 * amount is rounded ONCE (exact bignumber HALF_UP 2dp,
 * moneyText); that same text is exact-compared against the
 * configured minimum (a raw amount passing the service float
 * check can round below a non-integer minimum — fail closed,
 * same message), bound into the row AND returned for the
 * caller's D1 audit descriptor in-tx fail-closed — previously
 * the audit carried input.amount raw (2500.005 audited,
 * 2500.01 stored). Existing billing.writes closure/purpose
 * only, flag OFF; no secret columns selected (method
 * isActive/visibility only, never accountNumber). Prisma leg
 * byte-identical. Validation order/messages kept: tenant 404,
 * method 400, minimum 400 (service raw-minimum check still
 * runs first, before either leg).
 */
export async function requestDepositWholeOpRow(
  tx: PlatformTx,
  tenantId: string,
  input: { amount: number; methodId?: string; transactionId?: string },
  minDepositBdt?: number,
): Promise<RequestDepositWholeOpResult> {
  await assertTenantExists(tx, tenantId);
  if (input.methodId) {
    const methods = await query<{ isActive: boolean; visibility: string }>(
      tx,
      'SELECT "isActive", visibility::text AS visibility ' +
        'FROM "PaymentMethod" WHERE id = $1 LIMIT 1 FOR UPDATE',
      [input.methodId],
    );
    const method = methods[0];
    if (!method || !method.isActive || method.visibility === 'ADMIN_ONLY') {
      throw new BadRequestException('Payment method not found or inactive');
    }
  }
  const amountText = moneyText(input.amount);
  if (
    minDepositBdt !== undefined &&
    new BigNumber(amountText).isLessThan(String(minDepositBdt))
  ) {
    throw new BadRequestException(
      `Deposit amount must be at least ৳${minDepositBdt.toLocaleString('en-US')}`,
    );
  }
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'INSERT INTO "PrepaidDeposit" ("id", "tenantId", "amount", "currency", ' +
      '"methodId", "transactionId", "status", "reviewedById", ' +
      '"rejectionReason", "decidedAt", "creditNoteId", "createdAt", ' +
      '"updatedAt") VALUES ($1, $2, $3::numeric, $4, $5, $6, $7, NULL, ' +
      `NULL, NULL, NULL, $8::timestamp, $9::timestamp) ` +
      `RETURNING ${returning(PREPAID_DEPOSIT_COLS)}`,
    [
      randomUUID(),
      tenantId,
      amountText,
      'BDT',
      input.methodId ?? null,
      input.transactionId ?? null,
      'PENDING',
      now,
      now,
    ],
  );
  return { deposit: mapRow(PREPAID_DEPOSIT_COLS, rows[0]), amountText };
}

/** Row-only shape kept for existing golden callers (P5-A). */
export async function requestDepositRow(
  tx: PlatformTx,
  tenantId: string,
  input: { amount: number; methodId?: string; transactionId?: string },
): Promise<BillingRow> {
  const { deposit } = await requestDepositWholeOpRow(tx, tenantId, input);
  return deposit;
}

export interface RejectDepositWholeOpResult {
  deposit: BillingRow;
  /** Exact 2dp text of the locked row amount; audit reuses it. */
  amountText: string;
  currency: string;
}

/**
 * Packet57-E: DepositService.review REJECTED branch whole-op
 * deepen (mirror of Packet56-E rejectProof). The deposit row is
 * read FOR UPDATE inside the billing.writes tx with narrowed
 * columns only (never transactionId/methodId/creditNoteId), so a
 * concurrent approveDepositWholeOpRow claim (billing.money,
 * same row) blocks on the lock and then re-evaluates PENDING to
 * the already-decided 409 instead of racing this reject — and
 * vice versa — previously an unlocked full-row read (transactionId
 * included) then conditional update. The stored amount
 * (numeric(12,2)) is returned as exact bignumber text rounded
 * ONCE HALF_UP 2dp for the caller's D1 audit descriptor in-tx
 * fail-closed (row amount = audit amount, before/after status +
 * currency) — previously the audit carried only the rejection
 * reason, no amount/status/currency context. The PENDING
 * conditional claim is kept as defence in depth; RETURNING keeps
 * the existing response row shape. Existing billing.writes
 * closure/purpose only, flag OFF. Prisma leg byte-identical.
 * Validation order/messages kept: 404, already-decided 409, then
 * reason 400.
 */
export async function rejectDepositWholeOpRow(
  tx: PlatformTx,
  id: string,
  reviewerId: string | undefined,
  rejectionReason: string | undefined,
): Promise<RejectDepositWholeOpResult> {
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
  if (!rejectionReason?.trim()) {
    throw new BadRequestException('A rejection reason is required');
  }
  const amountText = new BigNumber(deposit.amount)
    .decimalPlaces(2, BigNumber.ROUND_HALF_UP)
    .toFixed(2);
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'UPDATE "PrepaidDeposit" SET status = $1, "reviewedById" = $2, ' +
      '"decidedAt" = $3::timestamp, "rejectionReason" = $4, ' +
      `"updatedAt" = $5::timestamp WHERE id = $6 AND status = $7 ` +
      `RETURNING ${returning(PREPAID_DEPOSIT_COLS)}`,
    ['REJECTED', reviewerId ?? null, now, rejectionReason.trim(), now, id, 'PENDING'],
  );
  if (rows.length === 0) {
    throw new ConflictException('This deposit has already been decided');
  }
  return {
    deposit: mapRow(PREPAID_DEPOSIT_COLS, rows[0]),
    amountText,
    currency: deposit.currency,
  };
}

/** Row-only shape kept for existing golden callers (P5-A). */
export async function rejectDepositRow(
  tx: PlatformTx,
  id: string,
  reviewerId: string | undefined,
  rejectionReason: string | undefined,
): Promise<BillingRow> {
  const { deposit } = await rejectDepositWholeOpRow(
    tx,
    id,
    reviewerId,
    rejectionReason,
  );
  return deposit;
}

export interface RequestRefundWholeOpResult {
  request: BillingRow;
  /** Exact 2dp text bound into the row; audit descriptor reuses it. */
  amountText: string;
}

/**
 * Packet51-E: RefundService.requestRefund whole-op deepen. The
 * subscription row is read FOR UPDATE inside the billing.writes
 * tx before the PENDING probe, so two concurrent requests for
 * one subscription serialise and exactly one PENDING request can
 * land (no partial-unique backstop exists on RefundRequest;
 * previously unlocked probe-then-insert let both through). The
 * invoice row is likewise FOR UPDATE for the total cap check
 * (serialises vs settle/approve whole-ops locking the same row).
 * The amount is rounded ONCE (exact bignumber HALF_UP 2dp,
 * moneyText) and that same text drives the cap compare, is
 * bound into the row AND returned for the caller's D1 audit
 * descriptor in-tx fail-closed — previously the audit carried
 * input.amount raw (250.005 audited, 250.01 stored). A missing
 * subscription row keeps the old shape: probe/cap run, insert
 * fails FK (P2003-shaped). Existing billing.writes
 * closure/purpose only, flag OFF; no secret columns selected
 * (tenant/subscription id only, invoice tenantId/total only).
 * Prisma leg byte-identical. Validation order/messages kept:
 * tenant 404, pending 409, invoice 400/cap 400.
 */
export async function requestRefundWholeOpRow(
  tx: PlatformTx,
  tenantId: string,
  input: {
    subscriptionId?: string;
    invoiceId?: string;
    amount: number;
    reason: string;
  },
): Promise<RequestRefundWholeOpResult> {
  await assertTenantExists(tx, tenantId);
  // Rounded once, lazily so pending/invoice error order is kept.
  let amountText: string | undefined;
  if (input.subscriptionId) {
    const subscriptions = await query<{ tenantId: string }>(
      tx,
      'SELECT id, "tenantId" FROM "Subscription" WHERE id = $1 LIMIT 1 FOR UPDATE',
      [input.subscriptionId],
    );
    if (!subscriptions[0] || subscriptions[0].tenantId !== tenantId) {
      throw new BadRequestException(
        'Subscription not found for this tenant',
      );
    }
    const pending = await query(
      tx,
      'SELECT id FROM "RefundRequest" WHERE "subscriptionId" = $1 ' +
        'AND status = $2 LIMIT 1',
      [input.subscriptionId, 'PENDING'],
    );
    if (pending.length > 0) {
      throw new ConflictException(
        'This subscription already has a pending refund request',
      );
    }
  }
  if (input.invoiceId) {
    const invoices = await query<{
      tenantId: string;
      total: string;
    }>(
      tx,
      'SELECT "tenantId", total::text AS total FROM "Invoice" ' +
        'WHERE id = $1 LIMIT 1 FOR UPDATE',
      [input.invoiceId],
    );
    const invoice = invoices[0];
    if (!invoice || invoice.tenantId !== tenantId) {
      throw new BadRequestException('Invoice not found for this tenant');
    }
    amountText = moneyText(input.amount);
    // Exact decimal compare (bignumber), never Number(total).
    if (new BigNumber(amountText).isGreaterThan(invoice.total)) {
      throw new BadRequestException(
        'Refund amount cannot exceed the invoice total',
      );
    }
    // Cumulative cap: pending + approved refunds against this
    // invoice plus the new amount must not exceed its total.
    const prior = await query<{ total: string }>(
      tx,
      'SELECT COALESCE(sum(amount), 0)::text AS total ' +
        'FROM "RefundRequest" WHERE "invoiceId" = $1 ' +
        "AND status IN ('PENDING', 'APPROVED')",
      [input.invoiceId],
    );
    if (
      new BigNumber(prior[0]?.total ?? '0')
        .plus(amountText)
        .isGreaterThan(invoice.total)
    ) {
      throw new BadRequestException(
        'Refund amount cannot exceed the invoice total',
      );
    }
  }
  amountText ??= moneyText(input.amount);
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'INSERT INTO "RefundRequest" ("id", "tenantId", "subscriptionId", ' +
      '"invoiceId", "amount", "currency", "reason", "status", ' +
      '"reviewedById", "rejectionReason", "decidedAt", "createdAt", ' +
      '"updatedAt") VALUES ($1, $2, $3, $4, $5::numeric, $6, $7, $8, ' +
      `NULL, NULL, NULL, $9::timestamp, $10::timestamp) ` +
      `RETURNING ${returning(REFUND_REQUEST_COLS)}`,
    [
      randomUUID(),
      tenantId,
      input.subscriptionId ?? null,
      input.invoiceId ?? null,
      amountText,
      'BDT',
      input.reason.trim(),
      'PENDING',
      now,
      now,
    ],
  );
  return { request: mapRow(REFUND_REQUEST_COLS, rows[0]), amountText };
}

/** Row-only shape kept for existing golden callers (P5-A). */
export async function requestRefundRow(
  tx: PlatformTx,
  tenantId: string,
  input: {
    subscriptionId?: string;
    invoiceId?: string;
    amount: number;
    reason: string;
  },
): Promise<BillingRow> {
  const { request } = await requestRefundWholeOpRow(tx, tenantId, input);
  return request;
}

export interface RejectRefundWholeOpResult {
  request: BillingRow;
  /** Exact 2dp text of the locked row amount; audit reuses it. */
  amountText: string;
  currency: string;
}

/**
 * Packet58-E: RefundService.review REJECTED branch whole-op
 * deepen (mirror of Packet57-E rejectDeposit). The refund row
 * is read FOR UPDATE inside the billing.writes tx with narrowed
 * columns only (never reason/subscriptionId/invoiceId), so a
 * concurrent approveRefundWholeOpRow claim (billing.money,
 * same row) blocks on the lock and then re-evaluates PENDING to
 * the already-decided 409 instead of racing this reject — and
 * vice versa — previously an unlocked full-row read then
 * conditional update. The stored amount (numeric(12,2)) is
 * returned as exact bignumber text rounded ONCE HALF_UP 2dp for
 * the caller's D1 audit descriptor in-tx fail-closed (row amount
 * = audit amount, before/after status + currency) — previously
 * the audit carried only the rejection reason, no
 * amount/status/currency context. The PENDING conditional claim
 * is kept as defence in depth; RETURNING keeps the existing
 * response row shape. Existing billing.writes closure/purpose
 * only, flag OFF. Prisma leg byte-identical. Validation
 * order/messages kept: 404, already-decided 409, then reason 400.
 */
export async function rejectRefundWholeOpRow(
  tx: PlatformTx,
  id: string,
  reviewerId: string | undefined,
  rejectionReason: string | undefined,
): Promise<RejectRefundWholeOpResult> {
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
    throw new ConflictException('This refund request has already been decided');
  }
  if (!rejectionReason?.trim()) {
    throw new BadRequestException('A rejection reason is required');
  }
  const amountText = new BigNumber(request.amount)
    .decimalPlaces(2, BigNumber.ROUND_HALF_UP)
    .toFixed(2);
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'UPDATE "RefundRequest" SET status = $1, "reviewedById" = $2, ' +
      '"decidedAt" = $3::timestamp, "rejectionReason" = $4, ' +
      `"updatedAt" = $5::timestamp WHERE id = $6 AND status = $7 ` +
      `RETURNING ${returning(REFUND_REQUEST_COLS)}`,
    ['REJECTED', reviewerId ?? null, now, rejectionReason.trim(), now, id, 'PENDING'],
  );
  if (rows.length === 0) {
    throw new ConflictException('This refund request has already been decided');
  }
  return {
    request: mapRow(REFUND_REQUEST_COLS, rows[0]),
    amountText,
    currency: request.currency,
  };
}

/** Row-only shape kept for existing golden callers (P5-A). */
export async function rejectRefundRow(
  tx: PlatformTx,
  id: string,
  reviewerId: string | undefined,
  rejectionReason: string | undefined,
): Promise<BillingRow> {
  const { request } = await rejectRefundWholeOpRow(
    tx,
    id,
    reviewerId,
    rejectionReason,
  );
  return request;
}

// ── quotes: create / send / decline / expire (accept pinned) ────────

export async function createQuoteRow(
  tx: PlatformTx,
  tenantId: string,
  input: CreateQuoteInput,
  createdById: string | undefined,
): Promise<BillingRow> {
  await assertTenantExists(tx, tenantId);
  const plans = await query<{ id: string; isActive: boolean }>(
    tx,
    'SELECT id, "isActive" FROM "Plan" WHERE id = $1 LIMIT 1',
    [input.planId],
  );
  const plan = plans[0];
  if (!plan || !plan.isActive) {
    throw new BadRequestException('Plan not found or inactive');
  }
  let versionId = input.planVersionId ?? null;
  if (versionId) {
    const versions = await query<{
      id: string;
      planId: string;
      archivedAt: unknown;
    }>(
      tx,
      'SELECT id, "planId", ("archivedAt" AT TIME ZONE \'UTC\') AS "archivedAt" ' +
        'FROM "PlanVersion" WHERE id = $1 LIMIT 1',
      [versionId],
    );
    const version = versions[0];
    if (!version || version.planId !== plan.id || version.archivedAt) {
      throw new BadRequestException('Plan version not found or archived');
    }
  } else {
    const versions = await query<{ id: string }>(
      tx,
      'SELECT id FROM "PlanVersion" WHERE "planId" = $1 ' +
        'AND "archivedAt" IS NULL ORDER BY version DESC, id DESC LIMIT 1',
      [plan.id],
    );
    if (versions.length === 0) {
      throw new BadRequestException('This plan has no active version');
    }
    versionId = versions[0].id;
  }
  const pricing = (input.pricing ?? {}) as {
    pricing?: unknown;
    overrides?: unknown;
  };
  if (pricing.pricing !== undefined) {
    const errors = validatePricingDocument(pricing.pricing);
    if (errors.length > 0) {
      throw new BadRequestException(
        `Quoted pricing is invalid: ${errors.join('; ')}`,
      );
    }
  }
  if (pricing.overrides !== undefined && !Array.isArray(pricing.overrides)) {
    throw new BadRequestException('Quoted overrides must be an array');
  }
  const validDays = input.validDays ?? 30;
  if (!Number.isInteger(validDays) || validDays < 1 || validDays > 365) {
    throw new BadRequestException(
      'validDays must be an integer between 1 and 365',
    );
  }
  const now = new Date();
  const rows = await query(
    tx,
    'INSERT INTO "Quote" ("id", "tenantId", "planId", "planVersionId", ' +
      '"pricing", "status", "validUntil", "note", "createdById", "sentAt", ' +
      '"decidedAt", "declineReason", "createdAt", "updatedAt") VALUES ' +
      '($1, $2, $3, $4, $5::jsonb, $6, $7::timestamp, $8, $9, NULL, NULL, ' +
      `NULL, $10::timestamp, $11::timestamp) RETURNING ${returning(QUOTE_COLS)}`,
    [
      randomUUID(),
      tenantId,
      plan.id,
      versionId,
      JSON.stringify(pricing),
      'DRAFT',
      wallTime(new Date(now.getTime() + validDays * 86_400_000)),
      input.note ?? null,
      createdById ?? null,
      wallTime(now),
      wallTime(now),
    ],
  );
  return mapRow(QUOTE_COLS, rows[0]);
}

async function quoteById(tx: PlatformTx, id: string): Promise<BillingRow> {
  const quote = await rowById(tx, 'Quote', QUOTE_COLS, id);
  if (!quote) throw new NotFoundException('Quote not found');
  return quote;
}

export async function sendQuoteRow(
  tx: PlatformTx,
  id: string,
): Promise<BillingRow> {
  const quote = await quoteById(tx, id);
  if (quote.status !== 'DRAFT') {
    throw new ConflictException('Only a draft quote can be sent');
  }
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'UPDATE "Quote" SET status = $1, "sentAt" = $2::timestamp, ' +
      `"updatedAt" = $3::timestamp WHERE id = $4 AND status = $5 ` +
      `RETURNING ${returning(QUOTE_COLS)}`,
    ['SENT', now, now, id, 'DRAFT'],
  );
  if (rows.length === 0) {
    throw new ConflictException('Only a draft quote can be sent');
  }
  return mapRow(QUOTE_COLS, rows[0]);
}

export async function declineQuoteRow(
  tx: PlatformTx,
  id: string,
  reason: string,
): Promise<BillingRow> {
  const quote = await quoteById(tx, id);
  if (quote.status !== 'SENT' && quote.status !== 'DRAFT') {
    throw new ConflictException('This quote has already been decided');
  }
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'UPDATE "Quote" SET status = $1, "declineReason" = $2, ' +
      '"decidedAt" = $3::timestamp, "updatedAt" = $4::timestamp ' +
      `WHERE id = $5 AND status IN ($6, $7) RETURNING ${returning(QUOTE_COLS)}`,
    ['DECLINED', reason.trim(), now, now, id, 'SENT', 'DRAFT'],
  );
  if (rows.length === 0) {
    throw new ConflictException('This quote has already been decided');
  }
  return mapRow(QUOTE_COLS, rows[0]);
}

/** Sentinel: quote stopped being expirable between list and claim. */
export class QuoteNotExpirableError extends Error {
  constructor() {
    super('Quote is no longer expirable');
    this.name = 'QuoteNotExpirableError';
  }
}

export async function listDueQuoteIds(
  tx: PlatformTx,
  now: Date,
): Promise<Array<{ id: string; tenantId: string }>> {
  return query<{ id: string; tenantId: string }>(
    tx,
    'SELECT id, "tenantId" FROM "Quote" WHERE status = $1 ' +
      'AND "validUntil" <= $2::timestamp ORDER BY "validUntil" ASC, id ASC',
    ['SENT', wallTime(now)],
  );
}

export async function expireQuoteRow(
  tx: PlatformTx,
  id: string,
  now: Date,
): Promise<BillingRow> {
  const rows = await query(
    tx,
    'UPDATE "Quote" SET status = $1, "updatedAt" = $2::timestamp ' +
      'WHERE id = $3 AND status = $4 AND "validUntil" <= $5::timestamp ' +
      `RETURNING ${returning(QUOTE_COLS)}`,
    ['EXPIRED', wallTime(now), id, 'SENT', wallTime(now)],
  );
  if (rows.length === 0) throw new QuoteNotExpirableError();
  return mapRow(QUOTE_COLS, rows[0]);
}

// ── postpaid grants: grant / revoke / trusted disable ───────────────

async function grantByPair(
  tx: PlatformTx,
  tenantId: string,
  metric: string,
): Promise<BillingRow | null> {
  const rows = await query(
    tx,
    `SELECT ${returning(POSTPAID_GRANT_COLS)} FROM "PostpaidGrant" ` +
      'WHERE "tenantId" = $1 AND metric = $2 LIMIT 1',
    [tenantId, metric],
  );
  return rows.length === 0 ? null : mapRow(POSTPAID_GRANT_COLS, rows[0]);
}

export interface GrantPostpaidWholeOpResult {
  grant: BillingRow;
  /** Exact 2dp texts for the audit descriptor (row = audit). */
  depositHeldText: string;
  peakMonthlyText: string;
  /** True when a revoked row was reactivated, false on first grant. */
  reactivated: boolean;
}

/**
 * Packet60-E: BillingModeService.grant whole-op deepen (mirror
 * of Packet59-E revoke, its counterpart). The existing grant row
 * is read FOR UPDATE inside the billing.writes tx with narrowed
 * columns only (id/active/held/peak — never reason/grantedById/
 * revokedById; the Prisma leg's grantedById/reason fallbacks on
 * reactivation are COALESCE in the UPDATE, so the pre-read never
 * needs them), so a concurrent revoke/disableTrusted/reactivate
 * on the same row blocks on the lock and then re-evaluates
 * revokedAt instead of racing this grant — previously an
 * unlocked full-row read then conditional update. First grant
 * has no row to lock, so the INSERT claims via ON CONFLICT
 * ("tenantId", metric) DO NOTHING: a concurrent first grant
 * waits, then 0 rows -> the same ConflictException as the
 * sequential already-active case (previously a P2002-shaped
 * unique violation). Held/peak amounts (numeric(12,2), kept
 * across reactivation, 0 on first grant) are returned as exact
 * bignumber text rounded ONCE HALF_UP 2dp for the caller's D1
 * audit descriptor in-tx fail-closed (row amounts = audit
 * amounts, before/after active state) — previously the audit
 * carried only metric/reason. The revokedAt IS NOT NULL
 * conditional claim is kept as defence in depth; RETURNING
 * keeps the existing response row shape. Existing
 * billing.writes closure/purpose only, flag OFF. Prisma leg
 * byte-identical. Missing tenant / already-active keep the
 * same NotFound/Conflict messages.
 */
export async function grantPostpaidWholeOpRow(
  tx: PlatformTx,
  tenantId: string,
  metric: string,
  grantedById: string | undefined,
  reason: string | undefined,
): Promise<GrantPostpaidWholeOpResult> {
  await assertTenantExists(tx, tenantId);
  const existing = await query<{
    id: string;
    active: boolean;
    depositHeldAmount: string;
    peakMonthlyAmount: string;
  }>(
    tx,
    'SELECT id, ("revokedAt" IS NULL) AS active, ' +
      '"depositHeldAmount"::text AS "depositHeldAmount", ' +
      '"peakMonthlyAmount"::text AS "peakMonthlyAmount" ' +
      'FROM "PostpaidGrant" WHERE "tenantId" = $1 AND metric = $2 ' +
      'LIMIT 1 FOR UPDATE',
    [tenantId, metric],
  );
  const prior = existing[0];
  if (prior?.active) {
    throw new ConflictException(
      `Tenant already has an active postpaid grant for "${metric}"`,
    );
  }
  const text2 = (value: string) =>
    new BigNumber(value)
      .decimalPlaces(2, BigNumber.ROUND_HALF_UP)
      .toFixed(2);
  const now = wallTime(new Date());
  if (prior) {
    const rows = await query(
      tx,
      'UPDATE "PostpaidGrant" SET "revokedAt" = NULL, "revokedById" = NULL, ' +
        '"grantedById" = COALESCE($1, "grantedById"), ' +
        'reason = COALESCE($2, reason), "updatedAt" = $3::timestamp ' +
        'WHERE id = $4 AND "revokedAt" IS NOT NULL ' +
        `RETURNING ${returning(POSTPAID_GRANT_COLS)}`,
      [grantedById ?? null, reason ?? null, now, prior.id],
    );
    if (rows.length === 0) {
      throw new ConflictException(
        `Tenant already has an active postpaid grant for "${metric}"`,
      );
    }
    return {
      grant: mapRow(POSTPAID_GRANT_COLS, rows[0]),
      depositHeldText: text2(prior.depositHeldAmount),
      peakMonthlyText: text2(prior.peakMonthlyAmount),
      reactivated: true,
    };
  }
  const rows = await query(
    tx,
    'INSERT INTO "PostpaidGrant" ("id", "tenantId", "metric", "grantedById", ' +
      '"reason", "revokedAt", "revokedById", "depositHeldAmount", ' +
      '"peakMonthlyAmount", "createdAt", "updatedAt") VALUES ' +
      '($1, $2, $3, $4, $5, NULL, NULL, 0, 0, $6::timestamp, ' +
      '$7::timestamp) ON CONFLICT ("tenantId", metric) DO NOTHING ' +
      `RETURNING ${returning(POSTPAID_GRANT_COLS)}`,
    [
      randomUUID(),
      tenantId,
      metric,
      grantedById ?? null,
      reason ?? null,
      now,
      now,
    ],
  );
  if (rows.length === 0) {
    throw new ConflictException(
      `Tenant already has an active postpaid grant for "${metric}"`,
    );
  }
  return {
    grant: mapRow(POSTPAID_GRANT_COLS, rows[0]),
    depositHeldText: '0.00',
    peakMonthlyText: '0.00',
    reactivated: false,
  };
}

/** Row-only shape kept for existing golden callers (P5-A). */
export async function grantPostpaidRow(
  tx: PlatformTx,
  tenantId: string,
  metric: string,
  grantedById: string | undefined,
  reason: string | undefined,
): Promise<BillingRow> {
  const { grant } = await grantPostpaidWholeOpRow(
    tx,
    tenantId,
    metric,
    grantedById,
    reason,
  );
  return grant;
}

export interface RevokePostpaidWholeOpResult {
  grant: BillingRow;
  /** Exact 2dp texts for the audit descriptor (row = audit). */
  depositHeldText: string;
  peakMonthlyText: string;
}

/**
 * Packet59-E: BillingModeService.revoke whole-op deepen (mirror
 * of Packet58-E rejectRefund). The grant row is read FOR UPDATE
 * inside the billing.writes tx with narrowed columns only (never
 * reason/grantedById/revokedById), so a concurrent grant
 * reactivation / disableTrusted conditional claim on the same
 * row blocks on the lock and then re-evaluates revokedAt instead
 * of racing this revoke — previously an unlocked full-row read
 * then conditional update. Held/peak amounts (numeric(12,2))
 * are returned as exact bignumber text rounded ONCE HALF_UP 2dp
 * for the caller's D1 audit descriptor in-tx fail-closed (row
 * amounts = audit amounts, before/after active state) —
 * previously the audit carried only the metric. Held/peak stay
 * recorded (never released here, disableTrusted parity). The
 * revokedAt IS NULL conditional claim is kept as defence in
 * depth; RETURNING keeps the existing response row shape.
 * Existing billing.writes closure/purpose only, flag OFF.
 * Prisma leg byte-identical. Missing/already-revoked keep the
 * same NotFound message.
 */
export async function revokePostpaidWholeOpRow(
  tx: PlatformTx,
  tenantId: string,
  metric: string,
  revokedById: string | undefined,
): Promise<RevokePostpaidWholeOpResult> {
  const existing = await query<{
    id: string;
    active: boolean;
    depositHeldAmount: string;
    peakMonthlyAmount: string;
  }>(
    tx,
    'SELECT id, ("revokedAt" IS NULL) AS active, ' +
      '"depositHeldAmount"::text AS "depositHeldAmount", ' +
      '"peakMonthlyAmount"::text AS "peakMonthlyAmount" ' +
      'FROM "PostpaidGrant" WHERE "tenantId" = $1 AND metric = $2 ' +
      'LIMIT 1 FOR UPDATE',
    [tenantId, metric],
  );
  const grant = existing[0];
  if (!grant || !grant.active) {
    throw new NotFoundException(
      `No active postpaid grant for "${metric}" on this tenant`,
    );
  }
  const text2 = (value: string) =>
    new BigNumber(value)
      .decimalPlaces(2, BigNumber.ROUND_HALF_UP)
      .toFixed(2);
  const depositHeldText = text2(grant.depositHeldAmount);
  const peakMonthlyText = text2(grant.peakMonthlyAmount);
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'UPDATE "PostpaidGrant" SET "revokedAt" = $1::timestamp, ' +
      '"revokedById" = $2, "updatedAt" = $3::timestamp ' +
      'WHERE id = $4 AND "revokedAt" IS NULL ' +
      `RETURNING ${returning(POSTPAID_GRANT_COLS)}`,
    [now, revokedById ?? null, now, grant.id],
  );
  if (rows.length === 0) {
    throw new NotFoundException(
      `No active postpaid grant for "${metric}" on this tenant`,
    );
  }
  return {
    grant: mapRow(POSTPAID_GRANT_COLS, rows[0]),
    depositHeldText,
    peakMonthlyText,
  };
}

/** Row-only shape kept for existing golden callers (P5-A). */
export async function revokePostpaidRow(
  tx: PlatformTx,
  tenantId: string,
  metric: string,
  revokedById: string | undefined,
): Promise<BillingRow> {
  const { grant } = await revokePostpaidWholeOpRow(
    tx,
    tenantId,
    metric,
    revokedById,
  );
  return grant;
}

export async function disableTrustedRow(
  tx: PlatformTx,
  tenantId: string,
  actorId: string | undefined,
): Promise<BillingRow> {
  const existing = await grantByPair(tx, tenantId, '*');
  if (!existing || existing.revokedAt) {
    throw new NotFoundException(
      'Tenant does not have trusted postpaid enabled',
    );
  }
  const now = wallTime(new Date());
  const rows = await query(
    tx,
    'UPDATE "PostpaidGrant" SET "revokedAt" = $1::timestamp, ' +
      '"revokedById" = $2, "updatedAt" = $3::timestamp ' +
      'WHERE id = $4 AND "revokedAt" IS NULL ' +
      `RETURNING ${returning(POSTPAID_GRANT_COLS)}`,
    [now, actorId ?? null, now, existing.id],
  );
  if (rows.length === 0) {
    throw new NotFoundException(
      'Tenant does not have trusted postpaid enabled',
    );
  }
  return mapRow(POSTPAID_GRANT_COLS, rows[0]);
}

export interface DisableTrustedWholeOpResult {
  grant: BillingRow;
  /** Exact 2dp text for the audit descriptor (shape parity: Number(text)). */
  depositHeldText: string;
  peakMonthlyText: string;
  status: {
    enabled: boolean;
    depositHeld: number;
    peakMonthly: number;
    requiredDeposit: number;
    unpaidDepositDue: number;
    currency: 'BDT';
    reason: string | null;
    grantedAt: Date | null;
  };
}

/**
 * Packet49-E: BillingModeService.disableTrusted whole-op deepen
 * (trustedGrant/unpaidDepositDue helper singles, last pinned
 * billing helpers). The conditional revoke (disableTrustedRow,
 * revokedAt IS NULL claim) and the post-disable status snapshot
 * now commit in ONE billing.writes tx with the caller's D1 audit
 * descriptor in-tx fail-closed — previously the SQL leg wrote in
 * one tx then re-read status via getTrustedStatus, which fell to
 * Prisma when billing.reads was OFF (split pools, racy snapshot,
 * float round2 audit amounts). Held/peak stay recorded (never
 * released here); unpaidDepositDue is the exact bignumber sum of
 * OPEN initial/topup deposit metadata (per-invoice HALF_UP 2dp
 * once, applied/invalid/negative -> 0, mirroring
 * billing.money metadataMoneyText — duplicated here only to avoid
 * a writes->money import cycle, money already imports writes).
 * Existing billing.writes closure/purpose only, flag OFF; no
 * secret columns selected. Prisma leg byte-identical.
 */
export async function disableTrustedWholeOpRow(
  tx: PlatformTx,
  tenantId: string,
  actorId: string | undefined,
): Promise<DisableTrustedWholeOpResult> {
  const grant = await disableTrustedRow(tx, tenantId, actorId);
  const open = await query<{ metadata: Record<string, unknown> | null }>(
    tx,
    'SELECT metadata FROM "Invoice" WHERE "tenantId" = $1 ' +
      'AND status = $2::"InvoiceStatus" AND metadata->>\'trustedDepositKind\' ' +
      'IN ($3, $4)',
    [tenantId, 'OPEN', 'initial', 'topup'],
  );
  const text2 = (v: BigNumber) =>
    v.decimalPlaces(2, BigNumber.ROUND_HALF_UP).toFixed(2);
  let due = new BigNumber('0');
  for (const row of open) {
    const meta = row.metadata ?? {};
    if (meta.trustedDepositAppliedAt) continue;
    const amount = meta.trustedDepositAmount;
    if (typeof amount !== 'number' || !Number.isFinite(amount)) continue;
    due = due.plus(
      text2(BigNumber.maximum(0, new BigNumber(String(amount)))),
    );
  }
  const depositHeldText = text2(
    new BigNumber(String(grant.depositHeldAmount ?? '0')),
  );
  const peakMonthlyText = text2(
    new BigNumber(String(grant.peakMonthlyAmount ?? '0')),
  );
  return {
    grant,
    depositHeldText,
    peakMonthlyText,
    status: {
      enabled: false,
      depositHeld: Number(depositHeldText),
      peakMonthly: Number(peakMonthlyText),
      requiredDeposit: Number(peakMonthlyText),
      unpaidDepositDue: Number(text2(due)),
      currency: 'BDT',
      reason: (grant.reason as string | null) ?? null,
      grantedAt: (grant.createdAt as Date | null) ?? null,
    },
  };
}
