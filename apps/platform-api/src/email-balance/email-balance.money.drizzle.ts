import { randomUUID } from "node:crypto";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import BigNumber from "bignumber.js";
import {
  mintOperatorContext,
  mintSystemContext,
  type ClosureFlagsService,
  type PlatformAuditDescriptor,
  type PlatformDatabaseService,
  type PlatformPurpose,
  type PlatformRole,
  type PlatformTx,
} from "../database";
import {
  computeExpiresAt,
  isRateConfigured,
  unitSize,
  type SaasSmtpSettings,
} from "./email-balance.utils";

/**
 * Drizzle/SQL-first money-posting path for the SMTP email balance
 * (closure `email-balance.money`, purpose `email-balance.money`,
 * platform P7-A; follows the billing.money P6 pattern). Pure
 * functions on a PlatformTx minted via withPlatform; parameterized
 * pure SQL only ($1 placeholders, Rust/SQLx-shareable), WHOLE
 * logical operation per tx, D1 audit descriptor inserted by the
 * facade in the same tx fail-closed, operationClass 'money' with
 * NO idempotencyKey (facade therefore never auto-retries — Prisma
 * single-attempt parity; conditional claims + the SEND partial
 * unique index are the exactly-once guards). The Prisma path keeps
 * its post-commit AuditService.record() byte-identical flag OFF;
 * the SQL path never calls it.
 *
 * COORDINATOR INTEGRATION (shared files, not edited here):
 * register closure 'email-balance.money' + env pass-throughs OFF
 * (PLATFORM_DRIZZLE_CLOSURE_EMAIL_BALANCE_MONEY + key in
 * PLATFORM_DRIZZLE_CLOSURES in compose/.env.example/platform
 * .env.example/portainer), and purpose 'email-balance.money' in
 * database.types.ts (PLATFORM_PURPOSES, operator roles
 * SUPERADMIN/BILLING — createTopUp console guard; adjustBalance
 * is SUPERADMIN-only at the guard, BILLING in the purpose union
 * does not widen it) + context.ts allowlist operationClass
 * 'money' ONLY + default 'money'. The casts below compile
 * pre-registration; pre-registration the snapshot guard fails to
 * Prisma and the purpose mint throws. Billing paid-effects
 * integration: approveProof's whole-op closure should call
 * creditTopUpRow(tx, ...) below in ITS tx (same for the SMS twin
 * from its batch) instead of the Prisma-tx creditTopUp.
 *
 * CONVERTED (whole-op, no external call inside the tx):
 * - grantFreeAllowance: ensure-account + freeGrantClaimed
 *   conditional claim + lot/ledger/cache, system identity.
 * - consume/drainLots: idempotency probe, FEFO lot drain
 *   (SELECT ... FOR UPDATE, earliest-expiring first, NULLS LAST),
 *   one ledger row per lot (reference only on the first — partial
 *   unique anchor), cache decrement, low-balance flag claim. The
 *   warning mail stays post-commit in the service (external).
 * - createTopUp WHOLE op in one tx: tenant/status/rate/amount
 *   validation (Prisma order), TOPUP invoice create (numbering +
 *   one untaxed line + open-credit spend/split + settle — the
 *   InvoiceService.createInvoice shape for this one line, as
 *   billing.money did for enableTrusted), EmailTopUp insert,
 *   kind flip, immediate creditTopUpRow when open credit settled
 *   it PAID. Prisma ran invoice and top-up as two transactions —
 *   atomicity GAIN: a top-up failure now rolls the invoice back
 *   (Boss call at flip). Audit count/order/content preserved:
 *   billing.invoice.create is inserted in-tx (features bulkKind
 *   precedent), the facade descriptor is email.topup.create.
 * - creditTopUpRow: PlatformTx form for billing paid-effects —
 *   PENDING conditional claim + lot/ledger/cache + low-balance
 *   flag clear. No audit of its own: the caller's closure audit
 *   covers it (createTopUp descriptor / billing approveProof).
 * - adjustBalance: positive ADJUSTMENT lot / negative FEFO drain,
 *   audit descriptor = the Prisma email.balance.adjust row.
 * - expireLots: one tx for the sweep (scan FOR UPDATE, per-tenant
 *   zero/ledger/cache); per-tenant email.balance.expire audit
 *   rows preserved (all but the last inserted in-tx, facade
 *   descriptor carries the last). Prisma used one tx per tenant —
 *   a failure now rolls the whole sweep back for the next tick
 *   (idempotent; Boss call at flip).
 * - reconcile: accounts locked FOR UPDATE in tenantId order,
 *   Σ lots recomputed in-tx, drift fix + ADJUSTMENT ledger.
 * - ensureAccount leg (incl. getBalance's lazy upsert): INSERT
 *   ... ON CONFLICT DO NOTHING; only an actual creation commits
 *   (with audit), an existing account is a no-op sentinel
 *   rollback — no AuditLog spam per balance view.
 * - Decision reads inside whole ops: spendable aggregate
 *   (duplicate-consume remaining), drain total, countSends row
 *   helper exported for in-tx callers.
 *
 * NO-OP / AUDIT POLICY (D1): money closures must carry an audit
 * descriptor, so a no-op outcome (grant already claimed, consume
 * duplicate or insufficient, expire/reconcile empty sweep,
 * ensure-account already exists) throws EmailMoneyNoOp carrying
 * the Prisma-shaped result; runEmailMoney catches it after the
 * facade rolls the tx back — no audit row, no writes commit
 * (monthEndTopUp sentinel precedent). Divergence: an
 * ensure-account creation inside a no-op consume/grant rolls
 * back with it; the row is created by the next successful op or
 * getBalance leg instead. Successful grant/consume/reconcile/
 * ensure write audit rows Prisma never wrote (audit-count gain,
 * SYSTEM actor; consume = one row per successful send — Boss
 * call at flip). createTopUp/adjust/expire audit rows match
 * Prisma count/content; internal (tenant-proxy) createTopUp has
 * no operator, so its rows carry SYSTEM where Prisma wrote
 * PLATFORM with actorId NULL.
 *
 * P11-B CONVERTED (remaining non-external legs): relaySend
 * decision reads (tenant status + saas_smtp kill-switch
 * EXISTENCE only — the setting value, secret-bearing, is never
 * selected), recordSaasSend UsageDaily meter upsert under money
 * (one audit row per send, same gain class as consume above),
 * standalone spendableBalance/countSendsInWindow + consume
 * duplicate-resolve + low-balance warn tenant read as decision
 * read legs (email-balance.reads SYSTEM, or money sentinel
 * when only money is on). Mail sends stay external, outside
 * any tx. PINNED: ensureAccount Prisma-tx primitive (caller-tx
 * leg of the Prisma fallback; SQL form ensureEmailAccountRow
 * above), creditTopUp Prisma-tx form for billing's Prisma path.
 *
 * Money (DEC-13): exact bignumber.js end-to-end. The top-up
 * amount enters via shortest round-trip decimal text, rounded
 * ONCE HALF_UP 2dp at the persist boundary (emailMoneyText);
 * emails-granted is exact floor(amount × unitSize / price) in
 * bignumber (Prisma used float micro-units). DB decimals travel
 * as ::text. Counts are integers throughout. Exact-vs-float
 * divergences are invalid-input-only under normal DTO amounts:
 * e.g. amount 2.135 -> '2.14' here, float round2 gave 2.13;
 * a price with >6 decimal places no longer micro-rounds.
 *
 * Identity: operator ops require {id, role} threaded from the
 * guard (controller updated); a bare actorId fails closed when
 * the flag is on (billing precedent). Internal tenant-proxy
 * createTopUp (no operator) mints system 'internal-email-topup'.
 *
 * Guards stronger than Prisma where free: cache updates are
 * relative increments/decrements with RETURNING (Prisma set an
 * absolute balanceAfter computed from a pre-read), expire scan
 * locks lots FOR UPDATE (Prisma optimistic re-read), reconcile
 * locks accounts, id tiebreakers on FEFO/sweep ordering. Lock
 * order is lots -> account everywhere (consume/adjust/expire),
 * account-only in grant/credit/reconcile — no cycle.
 */

export const EMAIL_BALANCE_MONEY_CLOSURE = "email-balance.money" as const;
export const EMAIL_BALANCE_MONEY_PURPOSE = "email-balance.money" as const;

export interface EmailMoneyDeps {
  platformDb?: PlatformDatabaseService;
  closureFlags?: ClosureFlagsService;
}

/** Flag check, fail-to-Prisma (billing.money snapshot-guard shape). */
export function emailMoneyEnabled(deps: EmailMoneyDeps): boolean {
  if (!deps.platformDb || !deps.closureFlags) return false;
  const known = deps.closureFlags
    .snapshot()
    .some((state) => state.key === (EMAIL_BALANCE_MONEY_CLOSURE as string));
  return known && deps.closureFlags.isEnabled(EMAIL_BALANCE_MONEY_CLOSURE as never);
}

export interface EmailMoneyActor {
  id: string;
  role: string;
}

export type EmailMoneyIdentity =
  | { actor: EmailMoneyActor | undefined }
  | { systemJob: string };

/**
 * No-op sentinel: thrown inside the closure so the facade rolls
 * back (no audit row, no partial writes); runEmailMoney returns
 * the carried Prisma-shaped result. See header audit policy.
 */
export class EmailMoneyNoOp<T> extends Error {
  constructor(readonly result: T) {
    super("email-balance.money no-op (rollback, no audit)");
    this.name = "EmailMoneyNoOp";
  }
}

/**
 * Run one email money closure with its D1 audit descriptor.
 * Only call when emailMoneyEnabled(deps). No idempotencyKey:
 * money never auto-retries (conditional claims are the guard).
 */
export async function runEmailMoney<T>(
  deps: EmailMoneyDeps,
  identity: EmailMoneyIdentity,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  audit: PlatformAuditDescriptor | ((result: any) => PlatformAuditDescriptor),
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  const ctx =
    "systemJob" in identity
      ? mintSystemContext({
          job: identity.systemJob,
          purpose: EMAIL_BALANCE_MONEY_PURPOSE as PlatformPurpose,
          operationClass: "money",
        })
      : mintOperatorMoneyContext(identity.actor);
  try {
    return await deps.platformDb!.withPlatform(ctx, fn, { audit });
  } catch (err) {
    if (err instanceof EmailMoneyNoOp) return err.result as T;
    throw err;
  }
}

function mintOperatorMoneyContext(actor: EmailMoneyActor | undefined) {
  if (!actor?.id || !actor?.role) {
    throw new BadRequestException(
      "Operator identity with role is required for this write",
    );
  }
  return mintOperatorContext({
    operatorId: actor.id,
    role: actor.role as PlatformRole,
    purpose: EMAIL_BALANCE_MONEY_PURPOSE as PlatformPurpose,
    operationClass: "money",
  });
}

// ── exact-money helpers ─────────────────────────────────────────────

const BN = BigNumber.clone({ DECIMAL_PLACES: 50 });

/** Exact 2dp text, rounded once HALF_UP (DEC-13). */
export function emailMoneyText(value: number): string {
  return new BN(String(value))
    .decimalPlaces(2, BigNumber.ROUND_HALF_UP)
    .toFixed(2);
}

/**
 * Emails an exact amount buys: floor(amount / price × unitSize),
 * exact bignumber (Prisma emailsForAmount micro-rounded floats).
 * 0 when the rate is not configured.
 */
export function emailsForAmountExact(
  amountText: string,
  settings: SaasSmtpSettings,
): number {
  if (!isRateConfigured(settings)) return 0;
  const price = new BN(String(settings.pricePerUnit));
  const emails = new BN(amountText)
    .times(unitSize(settings.unit))
    .dividedBy(price)
    .integerValue(BigNumber.ROUND_FLOOR);
  return emails.toNumber();
}

/** Exact minimum top-up text (price of 1 email), for the error. */
export function minimumTopUpText(settings: SaasSmtpSettings): string {
  if (!isRateConfigured(settings)) return "0";
  return new BN(String(settings.pricePerUnit))
    .dividedBy(unitSize(settings.unit))
    .toString();
}

// ── plumbing ────────────────────────────────────────────────────────

function wallTime(value: Date): string {
  return value.toISOString().replace("Z", "");
}

function toDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  const text = String(value);
  const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);
  return new Date(naive ? `${text.replace(" ", "T")}Z` : text);
}

function mapPgError(err: unknown): unknown {
  if (!err || typeof err !== "object") return err;
  const code = (err as { code?: unknown }).code;
  if (code !== "23505" && code !== "23503") return err;
  const constraint = (err as { constraint?: unknown }).constraint;
  const shaped = new Error(
    code === "23505"
      ? "Unique constraint failed"
      : "Foreign key constraint failed",
  ) as Error & { code: string; meta: { target?: string } };
  shaped.code = code === "23505" ? "P2002" : "P2003";
  shaped.meta = typeof constraint === "string" ? { target: constraint } : {};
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

// ── account / decision reads ────────────────────────────────────────

export interface EmailAccountRow {
  tenantId: string;
  balanceCached: number;
  freeGrantClaimed: boolean;
  lowBalanceNotifiedAt: Date | null;
  updatedAt: Date;
}

const ACCOUNT_COLS =
  '"tenantId", "balanceCached", "freeGrantClaimed", ' +
  '("lowBalanceNotifiedAt" AT TIME ZONE \'UTC\') AS "lowBalanceNotifiedAt", ' +
  '("updatedAt" AT TIME ZONE \'UTC\') AS "updatedAt"';

function mapAccount(row: Record<string, unknown>): EmailAccountRow {
  return {
    tenantId: row.tenantId as string,
    balanceCached: row.balanceCached as number,
    freeGrantClaimed: row.freeGrantClaimed as boolean,
    lowBalanceNotifiedAt: toDateOrNull(row.lowBalanceNotifiedAt),
    updatedAt: toDateOrNull(row.updatedAt) as Date,
  };
}

/**
 * Ensure-account upsert leg: INSERT ... ON CONFLICT DO NOTHING,
 * then read the row on the same handle. `created` distinguishes
 * an actual creation (commits + audits) from the lazy no-op.
 */
export async function ensureEmailAccountRow(
  tx: PlatformTx,
  tenantId: string,
  now: Date,
): Promise<{ account: EmailAccountRow; created: boolean }> {
  const inserted = await query(
    tx,
    'INSERT INTO "TenantEmailAccount" ("tenantId", "balanceCached", ' +
      '"freeGrantClaimed", "lowBalanceNotifiedAt", "updatedAt") ' +
      `VALUES ($1, 0, false, NULL, $2::timestamp) ` +
      `ON CONFLICT ("tenantId") DO NOTHING RETURNING ${ACCOUNT_COLS}`,
    [tenantId, wallTime(now)],
  );
  if (inserted.length > 0) {
    return { account: mapAccount(inserted[0]), created: true };
  }
  const rows = await query(
    tx,
    `SELECT ${ACCOUNT_COLS} FROM "TenantEmailAccount" ` +
      'WHERE "tenantId" = $1 LIMIT 1',
    [tenantId],
  );
  return { account: mapAccount(rows[0]), created: false };
}

/**
 * getBalance lazy upsert leg: existing account -> no-op sentinel
 * (rollback, no audit per balance view); created -> commits with
 * the facade audit descriptor.
 */
export async function ensureEmailAccountForViewRow(
  tx: PlatformTx,
  tenantId: string,
  now: Date,
): Promise<EmailAccountRow> {
  const { account, created } = await ensureEmailAccountRow(tx, tenantId, now);
  if (!created) throw new EmailMoneyNoOp(account);
  return account;
}

/** Spendable decision read inside a whole op: Σ unexpired lots. */
export async function spendableBalanceRow(
  tx: PlatformTx,
  tenantId: string,
  now: Date,
): Promise<number> {
  const rows = await query<{ total: string }>(
    tx,
    'SELECT COALESCE(SUM("emailsRemaining"), 0)::text AS total ' +
      'FROM "EmailBalanceLot" WHERE "tenantId" = $1 ' +
      'AND "emailsRemaining" > 0 ' +
      'AND ("expiresAt" IS NULL OR "expiresAt" > $2::timestamp)',
    [tenantId, wallTime(now)],
  );
  return Number(rows[0]?.total ?? 0);
}

/** Ledger SEND count in [from, to) — in-tx form (see header pin). */
export async function countSendsInWindowRow(
  tx: PlatformTx,
  tenantId: string,
  from: Date,
  to: Date,
): Promise<number> {
  const rows = await query<{ total: string }>(
    tx,
    'SELECT count(*)::text AS total FROM "EmailBalanceLedger" ' +
      'WHERE "tenantId" = $1 AND kind = $2::"EmailLedgerKind" ' +
      'AND "createdAt" >= $3::timestamp AND "createdAt" < $4::timestamp',
    [tenantId, "SEND", wallTime(from), wallTime(to)],
  );
  return Number(rows[0]?.total ?? 0);
}

async function tenantPeriodEnd(
  tx: PlatformTx,
  tenantId: string,
): Promise<Date | null> {
  const rows = await query(
    tx,
    'SELECT ("currentPeriodEnd" AT TIME ZONE \'UTC\') AS "currentPeriodEnd" ' +
      'FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  return rows.length === 0 ? null : toDateOrNull(rows[0].currentPeriodEnd);
}

async function insertLot(
  tx: PlatformTx,
  data: {
    tenantId: string;
    source: "FREE_GRANT" | "TOPUP" | "ADJUSTMENT";
    emails: number;
    expiresAt: Date | null;
    topUpId?: string | null;
    now: Date;
  },
): Promise<string> {
  const id = randomUUID();
  await query(
    tx,
    'INSERT INTO "EmailBalanceLot" ("id", "tenantId", "source", ' +
      '"emailsTotal", "emailsRemaining", "expiresAt", "topUpId", ' +
      '"createdAt") VALUES ($1, $2, $3::"EmailLotSource", $4, $4, ' +
      "$5::timestamp, $6, $7::timestamp) RETURNING id",
    [
      id,
      data.tenantId,
      data.source,
      data.emails,
      data.expiresAt ? wallTime(data.expiresAt) : null,
      data.topUpId ?? null,
      wallTime(data.now),
    ],
  );
  return id;
}

async function insertLedger(
  tx: PlatformTx,
  data: {
    tenantId: string;
    lotId: string | null;
    kind: "GRANT" | "SEND" | "EXPIRE" | "ADJUSTMENT";
    delta: number;
    balanceAfter: number;
    reference?: string | null;
    note?: string | null;
    now: Date;
  },
): Promise<void> {
  await query(
    tx,
    'INSERT INTO "EmailBalanceLedger" ("id", "tenantId", "lotId", ' +
      '"kind", "delta", "balanceAfter", "reference", "note", ' +
      '"createdAt") VALUES ($1, $2, $3, $4::"EmailLedgerKind", $5, ' +
      "$6, $7, $8, $9::timestamp) RETURNING id",
    [
      randomUUID(),
      data.tenantId,
      data.lotId,
      data.kind,
      data.delta,
      data.balanceAfter,
      data.reference ?? null,
      data.note ?? null,
      wallTime(data.now),
    ],
  );
}

/**
 * Relative cache credit with RETURNING: balanceAfter is the real
 * post-increment cache (Prisma set an absolute pre-read value).
 * Optionally clears the low-balance flag when back at/above the
 * threshold (credit/adjust parity).
 */
async function creditCache(
  tx: PlatformTx,
  tenantId: string,
  emails: number,
  now: Date,
  clearLowBalanceAtOrAbove?: number,
): Promise<number> {
  const rows = await query<{ balanceCached: number }>(
    tx,
    'UPDATE "TenantEmailAccount" SET "balanceCached" = ' +
      '"balanceCached" + $1, "updatedAt" = $2::timestamp' +
      (clearLowBalanceAtOrAbove !== undefined
        ? ', "lowBalanceNotifiedAt" = CASE WHEN "balanceCached" + $1 >= $4 ' +
          'THEN NULL ELSE "lowBalanceNotifiedAt" END'
        : "") +
      ' WHERE "tenantId" = $3 RETURNING "balanceCached"',
    clearLowBalanceAtOrAbove !== undefined
      ? [emails, wallTime(now), tenantId, clearLowBalanceAtOrAbove]
      : [emails, wallTime(now), tenantId],
  );
  return rows[0].balanceCached;
}

// ── free grant ──────────────────────────────────────────────────────

export async function grantFreeAllowanceRow(
  tx: PlatformTx,
  input: { tenantId: string; settings: SaasSmtpSettings; now: Date },
): Promise<{ granted: boolean; emails: number }> {
  const emails = input.settings.freeAllowance;
  const { account } = await ensureEmailAccountRow(tx, input.tenantId, input.now);
  if (account.freeGrantClaimed) {
    throw new EmailMoneyNoOp({ granted: false, emails: 0 });
  }
  const claimed = await query(
    tx,
    'UPDATE "TenantEmailAccount" SET "freeGrantClaimed" = true, ' +
      '"updatedAt" = $1::timestamp WHERE "tenantId" = $2 ' +
      'AND "freeGrantClaimed" = false RETURNING "tenantId"',
    [wallTime(input.now), input.tenantId],
  );
  if (claimed.length === 0) {
    throw new EmailMoneyNoOp({ granted: false, emails: 0 });
  }
  if (emails <= 0) return { granted: true, emails: 0 };
  const periodEnd = await tenantPeriodEnd(tx, input.tenantId);
  const expiresAt = computeExpiresAt(input.settings, input.now, periodEnd);
  const lotId = await insertLot(tx, {
    tenantId: input.tenantId,
    source: "FREE_GRANT",
    emails,
    expiresAt,
    now: input.now,
  });
  const balanceAfter = await creditCache(tx, input.tenantId, emails, input.now);
  await insertLedger(tx, {
    tenantId: input.tenantId,
    lotId,
    kind: "GRANT",
    delta: emails,
    balanceAfter,
    reference: "free-grant",
    now: input.now,
  });
  return { granted: true, emails };
}

// ── consume / FEFO drain ────────────────────────────────────────────

interface DrainResult {
  allowed: boolean;
  remaining: number;
  previousBalance: number;
}

/**
 * FEFO drain (drainLots parity): lots locked FOR UPDATE in
 * earliest-expiring-first order, all-or-nothing, one ledger row
 * per lot touched, reference only on the first row, cache
 * decremented relatively. Account row must exist (ensure first).
 */
async function drainLotsRow(
  tx: PlatformTx,
  tenantId: string,
  count: number,
  opts: {
    kind: "SEND" | "ADJUSTMENT";
    reference?: string;
    note?: string;
    now: Date;
  },
): Promise<DrainResult> {
  const lots = await query<{ id: string; emailsRemaining: number }>(
    tx,
    'SELECT id, "emailsRemaining" FROM "EmailBalanceLot" ' +
      'WHERE "tenantId" = $1 AND "emailsRemaining" > 0 ' +
      'AND ("expiresAt" IS NULL OR "expiresAt" > $2::timestamp) ' +
      'ORDER BY "expiresAt" ASC NULLS LAST, "createdAt" ASC, id ASC ' +
      "FOR UPDATE",
    [tenantId, wallTime(opts.now)],
  );
  const total = lots.reduce((sum, lot) => sum + lot.emailsRemaining, 0);
  if (total < count) {
    return { allowed: false, remaining: total, previousBalance: total };
  }
  const accounts = await query<{ balanceCached: number }>(
    tx,
    'SELECT "balanceCached" FROM "TenantEmailAccount" ' +
      'WHERE "tenantId" = $1 LIMIT 1',
    [tenantId],
  );
  let running = accounts[0]?.balanceCached ?? total;
  let toConsume = count;
  let referenceUsed = false;
  for (const lot of lots) {
    if (toConsume <= 0) break;
    const taken = Math.min(lot.emailsRemaining, toConsume);
    await query(
      tx,
      'UPDATE "EmailBalanceLot" SET "emailsRemaining" = ' +
        '"emailsRemaining" - $1 WHERE id = $2 RETURNING id',
      [taken, lot.id],
    );
    running = Math.max(0, running - taken);
    await insertLedger(tx, {
      tenantId,
      lotId: lot.id,
      kind: opts.kind,
      delta: -taken,
      balanceAfter: running,
      reference: referenceUsed ? null : (opts.reference ?? null),
      note: opts.note ?? null,
      now: opts.now,
    });
    referenceUsed = true;
    toConsume -= taken;
  }
  await query(
    tx,
    'UPDATE "TenantEmailAccount" SET "balanceCached" = ' +
      '"balanceCached" - $1, "updatedAt" = $2::timestamp ' +
      'WHERE "tenantId" = $3 RETURNING "tenantId"',
    [count, wallTime(opts.now), tenantId],
  );
  return { allowed: true, remaining: total - count, previousBalance: total };
}

export interface ConsumeResult {
  allowed: boolean;
  remaining: number;
  duplicate?: boolean;
  crossedLowBalance: boolean;
}

export async function consumeEmailRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    count: number;
    reference: string;
    settings: SaasSmtpSettings;
    now: Date;
  },
): Promise<ConsumeResult> {
  await ensureEmailAccountRow(tx, input.tenantId, input.now);
  const existing = await query(
    tx,
    'SELECT id FROM "EmailBalanceLedger" WHERE "tenantId" = $1 ' +
      'AND kind = $2::"EmailLedgerKind" AND reference = $3 LIMIT 1',
    [input.tenantId, "SEND", input.reference],
  );
  if (existing.length > 0) {
    throw new EmailMoneyNoOp<ConsumeResult>({
      allowed: true,
      remaining: await spendableBalanceRow(tx, input.tenantId, input.now),
      duplicate: true,
      crossedLowBalance: false,
    });
  }
  const drained = await drainLotsRow(tx, input.tenantId, input.count, {
    kind: "SEND",
    reference: input.reference,
    now: input.now,
  });
  if (!drained.allowed) {
    throw new EmailMoneyNoOp<ConsumeResult>({
      allowed: false,
      remaining: drained.remaining,
      crossedLowBalance: false,
    });
  }
  let crossedLowBalance = false;
  const threshold = input.settings.lowBalanceThreshold;
  if (drained.previousBalance >= threshold && drained.remaining < threshold) {
    const flagged = await query(
      tx,
      'UPDATE "TenantEmailAccount" SET "lowBalanceNotifiedAt" = ' +
        '$1::timestamp, "updatedAt" = $1::timestamp ' +
        'WHERE "tenantId" = $2 AND "lowBalanceNotifiedAt" IS NULL ' +
        'RETURNING "tenantId"',
      [wallTime(input.now), input.tenantId],
    );
    crossedLowBalance = flagged.length > 0;
  }
  return { allowed: true, remaining: drained.remaining, crossedLowBalance };
}

// ── credit top-up (PlatformTx form for billing paid-effects) ───────

/**
 * Credit a paid top-up invoice in the caller's tx. No-op (null)
 * when not PAID or no PENDING top-up; status-guard claim makes a
 * double approve credit exactly once. Caller owns the audit.
 */
export async function creditTopUpRow(
  tx: PlatformTx,
  input: {
    invoice: { id: string; status: string; number?: string };
    settings: SaasSmtpSettings;
    now: Date;
  },
): Promise<{ topUpId: string; emailsGranted: number } | null> {
  if (input.invoice.status !== "PAID") return null;
  const topUps = await query<{
    id: string;
    tenantId: string;
    emailsGranted: number;
    status: string;
  }>(
    tx,
    'SELECT id, "tenantId", "emailsGranted", status::text AS status ' +
      'FROM "EmailTopUp" WHERE "invoiceId" = $1 LIMIT 1',
    [input.invoice.id],
  );
  const topUp = topUps[0];
  if (!topUp || topUp.status !== "PENDING") return null;
  const claimed = await query(
    tx,
    'UPDATE "EmailTopUp" SET status = $1::"EmailTopUpStatus", ' +
      '"paidAt" = $2::timestamp WHERE id = $3 ' +
      'AND status = $4::"EmailTopUpStatus" RETURNING id',
    ["PAID", wallTime(input.now), topUp.id, "PENDING"],
  );
  if (claimed.length === 0) return null;
  const periodEnd = await tenantPeriodEnd(tx, topUp.tenantId);
  const expiresAt = computeExpiresAt(input.settings, input.now, periodEnd);
  await ensureEmailAccountRow(tx, topUp.tenantId, input.now);
  const lotId = await insertLot(tx, {
    tenantId: topUp.tenantId,
    source: "TOPUP",
    emails: topUp.emailsGranted,
    expiresAt,
    topUpId: topUp.id,
    now: input.now,
  });
  const balanceAfter = await creditCache(
    tx,
    topUp.tenantId,
    topUp.emailsGranted,
    input.now,
    input.settings.lowBalanceThreshold,
  );
  await insertLedger(tx, {
    tenantId: topUp.tenantId,
    lotId,
    kind: "GRANT",
    delta: topUp.emailsGranted,
    balanceAfter,
    reference: input.invoice.number ?? input.invoice.id,
    now: input.now,
  });
  return { topUpId: topUp.id, emailsGranted: topUp.emailsGranted };
}

// ── create top-up (whole op: invoice + top-up + immediate credit) ──

/** InvoiceService.nextInvoiceNumber shape: count + candidate probe. */
async function nextInvoiceNumberRow(tx: PlatformTx, now: Date): Promise<string> {
  const prefix = `INV-${String(now.getFullYear()).slice(2)}${String(
    now.getMonth() + 1,
  ).padStart(2, "0")}-`;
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
    const candidate = `${prefix}${String(count + 1 + attempt).padStart(4, "0")}`;
    const existing = await query(tx, 'SELECT id FROM "Invoice" WHERE number = $1 LIMIT 1', [
      candidate,
    ]);
    if (existing.length === 0) return candidate;
  }
  return `${prefix}${Date.now().toString().slice(-6)}`;
}

async function invoiceRemainingText(tx: PlatformTx, invoiceId: string): Promise<string> {
  const rows = await query<{ total: string; paid: string; credit: string }>(
    tx,
    'SELECT i.total::text AS total, ' +
      'COALESCE((SELECT sum(amount) FROM "Payment" ' +
      'WHERE "invoiceId" = i.id), 0)::text AS paid, ' +
      'COALESCE((SELECT sum(amount) FROM "CreditNote" ' +
      'WHERE "appliedInvoiceId" = i.id), 0)::text AS credit ' +
      'FROM "Invoice" i WHERE i.id = $1 LIMIT 1',
    [invoiceId],
  );
  const row = rows[0];
  const remaining = new BN(row.total).minus(row.paid).minus(row.credit);
  return BN.maximum(0, remaining)
    .decimalPlaces(2, BigNumber.ROUND_HALF_UP)
    .toFixed(2);
}

/** InvoiceService.applyOpenCredit shape: oldest-first claim + split. */
async function applyOpenCreditRow(
  tx: PlatformTx,
  tenantId: string,
  invoiceId: string,
  invoiceNumber: string,
  now: Date,
): Promise<void> {
  let remaining = new BN(await invoiceRemainingText(tx, invoiceId));
  if (remaining.isLessThanOrEqualTo(0)) return;
  const openNotes = await query<{ id: string; amount: string; currency: string }>(
    tx,
    'SELECT id, amount::text AS amount, currency FROM "CreditNote" ' +
      'WHERE "tenantId" = $1 AND "appliedInvoiceId" IS NULL ' +
      'ORDER BY "createdAt" ASC, id ASC',
    [tenantId],
  );
  for (const note of openNotes) {
    if (remaining.isLessThanOrEqualTo(0)) break;
    const claimed = await query(
      tx,
      'UPDATE "CreditNote" SET "appliedInvoiceId" = $1 ' +
        'WHERE id = $2 AND "appliedInvoiceId" IS NULL RETURNING id',
      [invoiceId, note.id],
    );
    if (claimed.length === 0) continue;
    const amount = new BN(note.amount);
    if (amount.isLessThanOrEqualTo(remaining)) {
      remaining = remaining.minus(amount);
    } else {
      const excess = amount.minus(remaining);
      await query(
        tx,
        'INSERT INTO "CreditNote" ("id", "tenantId", "amount", ' +
          '"currency", "reason", "appliedInvoiceId", "createdAt") ' +
          "VALUES ($1, $2, $3::numeric, $4, $5, NULL, $6::timestamp) " +
          "RETURNING id",
        [
          randomUUID(),
          tenantId,
          excess.decimalPlaces(2, BigNumber.ROUND_HALF_UP).toFixed(2),
          note.currency,
          `Credit remainder from invoice ${invoiceNumber}`,
          wallTime(now),
        ],
      );
      remaining = new BN(0);
    }
  }
}

export interface CreateTopUpResult {
  topUpId: string;
  invoiceId: string;
  invoiceNumber: string;
  invoiceStatus: string;
  emailsGranted: number;
  amountText: string;
  expiresAt: Date | null;
}

export async function createTopUpRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    amountBDT: number;
    settings: SaasSmtpSettings;
    actorId?: string;
    actorType: "PLATFORM" | "SYSTEM";
    now: Date;
  },
): Promise<CreateTopUpResult> {
  const tenants = await query<{
    id: string;
    status: string;
    currentPeriodEnd: unknown;
  }>(
    tx,
    'SELECT id, status::text AS status, ' +
      '("currentPeriodEnd" AT TIME ZONE \'UTC\') AS "currentPeriodEnd" ' +
      'FROM "Tenant" WHERE id = $1 LIMIT 1',
    [input.tenantId],
  );
  const tenant = tenants[0];
  if (!tenant) throw new NotFoundException("Tenant not found");
  if (tenant.status === "DELETED" || tenant.status === "CANCELLED") {
    throw new BadRequestException(
      "Cannot create a top-up for a deleted or cancelled tenant",
    );
  }
  const settings = input.settings;
  if (!isRateConfigured(settings)) {
    throw new BadRequestException(
      "SaaS SMTP rate is not configured — set the rate before creating a top-up",
    );
  }
  if (!Number.isFinite(input.amountBDT)) {
    throw new BadRequestException("amountBDT must be a positive number");
  }
  const amountText = emailMoneyText(input.amountBDT);
  if (new BN(amountText).isLessThanOrEqualTo(0)) {
    throw new BadRequestException("amountBDT must be a positive number");
  }
  const emailsGranted = emailsForAmountExact(amountText, settings);
  if (emailsGranted < 1) {
    throw new BadRequestException(
      `Minimum top-up is ৳${minimumTopUpText(settings)} (the price of 1 email)`,
    );
  }
  const periodEnd = toDateOrNull(tenant.currentPeriodEnd);
  const previewExpiresAt = computeExpiresAt(settings, input.now, periodEnd);

  // Invoice create (createInvoice shape for this one untaxed line:
  // kind MANUAL at creation, flipped to TOPUP below, as Prisma).
  const number = await nextInvoiceNumberRow(tx, input.now);
  const invoiceId = randomUUID();
  const dueAt = new Date(input.now.getTime() + 7 * 86_400_000);
  await query(
    tx,
    'INSERT INTO "Invoice" ("id", "tenantId", "subscriptionId", ' +
      '"number", "status", "subtotal", "discount", "tax", "total", ' +
      '"currency", "dueAt", "paidAt", "periodStart", "periodEnd", ' +
      '"notes", "kind", "metadata", "createdAt", "updatedAt") ' +
      "VALUES ($1, $2, NULL, $3, $4::\"InvoiceStatus\", $5::numeric, " +
      "0, 0, $5::numeric, $6, $7::timestamp, NULL, NULL, NULL, $8, " +
      "$9::\"InvoiceKind\", $10::jsonb, $11::timestamp, $11::timestamp) " +
      "RETURNING id",
    [
      invoiceId,
      input.tenantId,
      number,
      "OPEN",
      amountText,
      "BDT",
      wallTime(dueAt),
      "Non-refundable — unused emails are not refunded.",
      "MANUAL",
      JSON.stringify({}),
      wallTime(input.now),
    ],
  );
  await query(
    tx,
    'INSERT INTO "InvoiceLine" ("id", "invoiceId", "description", ' +
      '"quantity", "unitPrice", "amount") VALUES ' +
      "($1, $2, $3, 1, $4::numeric, $4::numeric) RETURNING id",
    [
      randomUUID(),
      invoiceId,
      `Email top-up — ${emailsGranted.toLocaleString("en-US")} emails`,
      amountText,
    ],
  );
  await applyOpenCreditRow(tx, input.tenantId, invoiceId, number, input.now);
  // Settle: OPEN + remaining 0 -> PAID (conditional, exactly once).
  let invoiceStatus = "OPEN";
  const remainingText = await invoiceRemainingText(tx, invoiceId);
  if (new BN(remainingText).isLessThanOrEqualTo(0)) {
    const settled = await query(
      tx,
      'UPDATE "Invoice" SET status = $1::"InvoiceStatus", ' +
        '"paidAt" = $2::timestamp, "updatedAt" = $2::timestamp ' +
        'WHERE id = $3 AND status = $4::"InvoiceStatus" RETURNING id',
      ["PAID", wallTime(input.now), invoiceId, "OPEN"],
    );
    if (settled.length > 0) invoiceStatus = "PAID";
  }
  // billing.invoice.create audit row, in-tx (facade descriptor is
  // email.topup.create — count/order/content preserved, see header).
  await query(
    tx,
    'INSERT INTO "AuditLog" ("id", "actorType", "actorId", ' +
      '"tenantId", "action", "entity", "entityId", "before", ' +
      '"after", "ip", "userAgent") VALUES ($1, ' +
      '$2::"AuditActorType", $3, $4, $5, $6, $7, NULL, $8::jsonb, ' +
      "NULL, NULL)",
    [
      randomUUID(),
      input.actorType,
      input.actorType === "PLATFORM" ? (input.actorId ?? null) : null,
      input.tenantId,
      "billing.invoice.create",
      "Invoice",
      invoiceId,
      JSON.stringify({
        number,
        total: Number(amountText),
        status: invoiceStatus,
        kind: "MANUAL",
      }),
    ],
  );

  const topUpId = randomUUID();
  await query(
    tx,
    'INSERT INTO "EmailTopUp" ("id", "tenantId", "invoiceId", ' +
      '"amountBDT", "emailsGranted", "rateSnapshot", "status", ' +
      '"createdAt", "paidAt") VALUES ($1, $2, $3, $4::numeric, $5, ' +
      "$6::jsonb, $7::\"EmailTopUpStatus\", $8::timestamp, NULL) " +
      "RETURNING id",
    [
      topUpId,
      input.tenantId,
      invoiceId,
      amountText,
      emailsGranted,
      JSON.stringify({
        unit: settings.unit,
        pricePerUnit: settings.pricePerUnit,
      }),
      "PENDING",
      wallTime(input.now),
    ],
  );
  await query(
    tx,
    'UPDATE "Invoice" SET kind = $1::"InvoiceKind", ' +
      '"updatedAt" = $2::timestamp WHERE id = $3 RETURNING id',
    ["TOPUP", wallTime(input.now), invoiceId],
  );
  if (invoiceStatus === "PAID") {
    await creditTopUpRow(tx, {
      invoice: { id: invoiceId, status: "PAID", number },
      settings,
      now: input.now,
    });
  }
  return {
    topUpId,
    invoiceId,
    invoiceNumber: number,
    invoiceStatus,
    emailsGranted,
    amountText,
    expiresAt: previewExpiresAt,
  };
}

// ── operator adjustment ─────────────────────────────────────────────

export interface AdjustResult {
  before: number;
  balance: number;
  lotId: string | null;
}

export async function adjustBalanceRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    delta: number;
    note: string;
    settings: SaasSmtpSettings;
    now: Date;
  },
): Promise<AdjustResult> {
  const tenants = await query(tx, 'SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1', [
    input.tenantId,
  ]);
  if (tenants.length === 0) throw new NotFoundException("Tenant not found");
  const { account } = await ensureEmailAccountRow(tx, input.tenantId, input.now);
  if (input.delta > 0) {
    const lotId = await insertLot(tx, {
      tenantId: input.tenantId,
      source: "ADJUSTMENT",
      emails: input.delta,
      expiresAt: null,
      now: input.now,
    });
    const balanceAfter = await creditCache(
      tx,
      input.tenantId,
      input.delta,
      input.now,
      input.settings.lowBalanceThreshold,
    );
    await insertLedger(tx, {
      tenantId: input.tenantId,
      lotId,
      kind: "ADJUSTMENT",
      delta: input.delta,
      balanceAfter,
      note: input.note,
      now: input.now,
    });
    return { before: account.balanceCached, balance: balanceAfter, lotId };
  }
  const drained = await drainLotsRow(tx, input.tenantId, -input.delta, {
    kind: "ADJUSTMENT",
    note: input.note,
    now: input.now,
  });
  if (!drained.allowed) {
    throw new BadRequestException(
      `Adjustment of ${input.delta} exceeds the spendable balance of ${drained.remaining}`,
    );
  }
  return { before: account.balanceCached, balance: drained.remaining, lotId: null };
}

// ── expiry sweep ────────────────────────────────────────────────────

export interface ExpireTenantResult {
  tenantId: string;
  lotsExpired: number;
  emailsExpired: number;
}

export interface ExpireResult {
  lotsExpired: number;
  emailsExpired: number;
  tenantsAffected: number;
  perTenant: ExpireTenantResult[];
}

export async function expireLotsRow(
  tx: PlatformTx,
  input: { now: Date; batchSize: number },
): Promise<ExpireResult> {
  const lots = await query<{
    id: string;
    tenantId: string;
    emailsRemaining: number;
  }>(
    tx,
    'SELECT id, "tenantId", "emailsRemaining" FROM "EmailBalanceLot" ' +
      'WHERE "expiresAt" <= $1::timestamp AND "emailsRemaining" > 0 ' +
      'ORDER BY "expiresAt" ASC, id ASC LIMIT $2 FOR UPDATE',
    [wallTime(input.now), input.batchSize],
  );
  if (lots.length === 0) {
    throw new EmailMoneyNoOp<ExpireResult>({
      lotsExpired: 0,
      emailsExpired: 0,
      tenantsAffected: 0,
      perTenant: [],
    });
  }
  const byTenant = new Map<string, typeof lots>();
  for (const lot of lots) {
    const list = byTenant.get(lot.tenantId) ?? [];
    list.push(lot);
    byTenant.set(lot.tenantId, list);
  }
  const perTenant: ExpireTenantResult[] = [];
  for (const [tenantId, tenantLots] of byTenant) {
    const accounts = await query<{ balanceCached: number }>(
      tx,
      'SELECT "balanceCached" FROM "TenantEmailAccount" ' +
        'WHERE "tenantId" = $1 LIMIT 1',
      [tenantId],
    );
    if (accounts.length === 0) {
      // Prisma account update P2025s here; keep the failure
      // (whole sweep rolls back for the next tick, see header).
      const err = new Error(
        "An operation failed because it depends on one or more " +
          "records that were required but not found. (TenantEmailAccount)",
      ) as Error & { code: string };
      err.code = "P2025";
      throw err;
    }
    let running = accounts[0].balanceCached;
    let emailsCount = 0;
    for (const lot of tenantLots) {
      await query(
        tx,
        'UPDATE "EmailBalanceLot" SET "emailsRemaining" = 0 ' +
          'WHERE id = $1 AND "emailsRemaining" = $2 RETURNING id',
        [lot.id, lot.emailsRemaining],
      );
      running = Math.max(0, running - lot.emailsRemaining);
      await insertLedger(tx, {
        tenantId,
        lotId: lot.id,
        kind: "EXPIRE",
        delta: -lot.emailsRemaining,
        balanceAfter: running,
        reference: lot.id,
        now: input.now,
      });
      emailsCount += lot.emailsRemaining;
    }
    // Relative cache decrement, clamped (Prisma set absolute running).
    await query(
      tx,
      'UPDATE "TenantEmailAccount" SET "balanceCached" = ' +
        'GREATEST(0, "balanceCached" - $1), "updatedAt" = $2::timestamp ' +
        'WHERE "tenantId" = $3 RETURNING "tenantId"',
      [emailsCount, wallTime(input.now), tenantId],
    );
    perTenant.push({
      tenantId,
      lotsExpired: tenantLots.length,
      emailsExpired: emailsCount,
    });
  }
  // Per-tenant email.balance.expire audit rows: all but the last
  // in-tx; the facade descriptor carries the last (see header).
  for (const entry of perTenant.slice(0, -1)) {
    await query(
      tx,
      'INSERT INTO "AuditLog" ("id", "actorType", "actorId", ' +
        '"tenantId", "action", "entity", "entityId", "before", ' +
        '"after", "ip", "userAgent") VALUES ($1, ' +
        '$2::"AuditActorType", NULL, $3, $4, $5, $6, NULL, ' +
        "$7::jsonb, NULL, NULL)",
      [
        randomUUID(),
        "SYSTEM",
        entry.tenantId,
        "email.balance.expire",
        "TenantEmailAccount",
        entry.tenantId,
        JSON.stringify({
          lotsExpired: entry.lotsExpired,
          emailsExpired: entry.emailsExpired,
        }),
      ],
    );
  }
  return {
    lotsExpired: perTenant.reduce((s, e) => s + e.lotsExpired, 0),
    emailsExpired: perTenant.reduce((s, e) => s + e.emailsExpired, 0),
    tenantsAffected: perTenant.length,
    perTenant,
  };
}

// ── reconcile ───────────────────────────────────────────────────────

export interface ReconcileResult {
  checked: number;
  drifted: number;
  drifts: Array<{
    tenantId: string;
    cached: number;
    actual: number;
    delta: number;
  }>;
}

export async function reconcileRow(
  tx: PlatformTx,
  input: { batchSize: number; now: Date },
): Promise<ReconcileResult> {
  const accounts = await query<{ tenantId: string; balanceCached: number }>(
    tx,
    'SELECT "tenantId", "balanceCached" FROM "TenantEmailAccount" ' +
      'ORDER BY "tenantId" ASC LIMIT $1 FOR UPDATE',
    [input.batchSize],
  );
  const drifts: ReconcileResult["drifts"] = [];
  for (const account of accounts) {
    const rows = await query<{ total: string }>(
      tx,
      'SELECT COALESCE(SUM("emailsRemaining"), 0)::text AS total ' +
        'FROM "EmailBalanceLot" WHERE "tenantId" = $1 ' +
        'AND "emailsRemaining" > 0',
      [account.tenantId],
    );
    const actual = Number(rows[0]?.total ?? 0);
    if (actual === account.balanceCached) continue;
    const delta = actual - account.balanceCached;
    drifts.push({
      tenantId: account.tenantId,
      cached: account.balanceCached,
      actual,
      delta,
    });
    await query(
      tx,
      'UPDATE "TenantEmailAccount" SET "balanceCached" = $1, ' +
        '"updatedAt" = $2::timestamp WHERE "tenantId" = $3 ' +
        'RETURNING "tenantId"',
      [actual, wallTime(input.now), account.tenantId],
    );
    await insertLedger(tx, {
      tenantId: account.tenantId,
      lotId: null,
      kind: "ADJUSTMENT",
      delta,
      balanceAfter: actual,
      note: "reconcile: cache drift correction",
      now: input.now,
    });
  }
  if (drifts.length === 0) {
    throw new EmailMoneyNoOp<ReconcileResult>({
      checked: accounts.length,
      drifted: 0,
      drifts: [],
    });
  }
  return { checked: accounts.length, drifted: drifts.length, drifts };
}

// ── P11-B remaining non-external legs ───────────────────────────

/**
 * Relay guard read: tenant status/name + kill-switch setting
 * EXISTENCE. The setting value is never selected (secret-bearing).
 */
export async function relayGuardRow(
  tx: PlatformTx,
  tenantId: string,
  settingKey: string,
): Promise<{
  tenant: { id: string; name: string; status: string } | null;
  settingExists: boolean;
}> {
  const tenants = await query(
    tx,
    'SELECT id, name, status FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  const settings = await query(
    tx,
    'SELECT key FROM "PlatformSetting" WHERE key = $1 LIMIT 1',
    [settingKey],
  );
  return {
    tenant:
      tenants.length === 0
        ? null
        : {
            id: tenants[0].id as string,
            name: tenants[0].name as string,
            status: tenants[0].status as string,
          },
    settingExists: settings.length > 0,
  };
}

/** Low-balance warn recipient read (name + owner email only). */
export async function warnTenantRow(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ name: string; ownerEmail: string } | null> {
  const rows = await query(
    tx,
    'SELECT name, "ownerEmail" FROM "Tenant" WHERE id = $1 LIMIT 1',
    [tenantId],
  );
  return rows.length === 0
    ? null
    : {
        name: rows[0].name as string,
        ownerEmail: rows[0].ownerEmail as string,
      };
}

/** Consume duplicate-resolve probe (SEND ledger anchor exists). */
export async function duplicateSendRow(
  tx: PlatformTx,
  tenantId: string,
  reference: string,
): Promise<boolean> {
  const rows = await query(
    tx,
    'SELECT id FROM "EmailBalanceLedger" WHERE "tenantId" = $1 ' +
      'AND kind = $2::"EmailLedgerKind" AND reference = $3 LIMIT 1',
    [tenantId, "SEND", reference],
  );
  return rows.length > 0;
}

/**
 * UsageDaily meter increment (recordSaasSend): one-statement
 * upsert on the (tenantId, date, metric) unique; value is exact
 * decimal text, never float. Returns the new value text.
 */
export async function recordSaasSendRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    date: Date;
    metric: string;
    increment: number;
    now: Date;
  },
): Promise<string> {
  const rows = await query(
    tx,
    'INSERT INTO "UsageDaily" (id, "tenantId", date, metric, ' +
      'value, "updatedAt") VALUES ($1, $2, $3::date, $4, ' +
      '$5::numeric, $6::timestamp) ' +
      'ON CONFLICT ("tenantId", date, metric) DO UPDATE SET ' +
      'value = "UsageDaily".value + EXCLUDED.value, ' +
      '"updatedAt" = EXCLUDED."updatedAt" ' +
      'RETURNING value::text AS value',
    [
      randomUUID(),
      input.tenantId,
      input.date.toISOString().slice(0, 10),
      input.metric,
      String(input.increment),
      wallTime(input.now),
    ],
  );
  return rows[0].value as string;
}
