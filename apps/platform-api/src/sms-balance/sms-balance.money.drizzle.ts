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
import { moneyText } from "../billing/billing.writes.drizzle";
import {
  computeExpiresAt,
  type SaasSmsSettings,
} from "./sms-balance.utils";

/**
 * Drizzle/SQL-first money-posting path for the SMS balance
 * (closure `sms-balance.money`, purpose `sms-balance.money`,
 * platform P7-B; follows the billing.money P6 pattern). Pure
 * functions on a PlatformTx minted via withPlatform;
 * parameterized pure SQL only ($1 placeholders,
 * Rust/SQLx-shareable), WHOLE logical operation per tx, D1 audit
 * descriptor inserted by the facade in the same tx fail-closed,
 * operationClass 'money' with NO idempotencyKey (facade therefore
 * never auto-retries — Prisma single-attempt parity; conditional
 * claims / unique indexes below are the exactly-once guards).
 * The Prisma path keeps its post-commit AuditService.record()
 * byte-identical; the SQL path never calls it. Flag OFF =
 * Prisma byte-identical (snapshot guard below).
 *
 * COORDINATOR INTEGRATION (shared files, not edited here):
 * register closure 'sms-balance.money' + env pass-throughs OFF
 * (PLATFORM_DRIZZLE_CLOSURE_SMS_BALANCE_MONEY + key in
 * PLATFORM_DRIZZLE_CLOSURES in compose/.env.example/platform
 * .env.example/portainer), and purpose 'sms-balance.money' in
 * database.types.ts (PLATFORM_PURPOSES, roles
 * SUPERADMIN/BILLING — createTopUp console guard; adjustBalance
 * is SUPERADMIN-only at the controller, system identity covers
 * grant/consume/refund/expire/reconcile/internal top-up) +
 * context.ts allowlist operationClass ['money', 'read'] +
 * default 'money' ('read' only for the availability/spendable
 * decision reads and the expire/reconcile scan gates — a money
 * tx would force a D1 audit row per availability check).
 * Golden spec lives in this folder for the disjoint batch;
 * coordinator moves it to test/golden at registration.
 * Billing integration: when approveProof converts, it calls
 * creditTopUpRow(tx, invoice, settings) inside its billing.money
 * tx (the Prisma creditTopUp(tx) stays for the pinned path);
 * the caller's D1 audit descriptor covers the credit leg.
 *
 * CONVERTED (whole-op, no external-service logic inside the tx):
 * - grantFreeAllowance (system): ensure-account upsert leg +
 *   freeGrantClaimed conditional claim + lot/ledger/cache.
 *   Already-claimed throws the no-op sentinel -> rollback -> no
 *   audit row, Prisma {granted:false} parity.
 * - consume/drainLots (system, the DB leg of the relay):
 *   ensure+lock account, SEND-reference idempotency probe, FEFO
 *   drain under lot FOR UPDATE locks, one ledger row per lot
 *   (reference on the first row only — partial unique index),
 *   cache decrement, low-balance one-shot flag. Duplicate /
 *   insufficient throw the no-op sentinel (no writes, no audit;
 *   the ensure-account insert rolls back with it — Prisma kept
 *   the freshly ensured account row, divergence noted). The
 *   low-balance mail stays post-commit in the service.
 * - refundConsume (system): exact-lot restore + ADJUSTMENT
 *   ledger rows (refund:<reference> on every row, as Prisma) +
 *   cache increment + low-balance flag clear. Idempotent on the
 *   refund reference; a duplicate refund still commits (flag
 *   clear housekeeping, Prisma parity) with a duplicate-marked
 *   audit row.
 * - createTopUp WHOLE op in one tx (operator SUPERADMIN/BILLING
 *   from console, system from internal): invoice numbering +
 *   line + open-credit spend/split + settle (the
 *   InvoiceService.createInvoice shape for its one untaxed
 *   qty-1 line, replicated as billing.money did for
 *   enableTrusted — fork risk noted for coordinator extraction),
 *   SmsTopUp PENDING insert, invoice kind TOPUP, and the
 *   creditTopUp leg when open credit settles PAID at creation.
 *   Prisma ran invoice creation and top-up+credit as separate
 *   transactions — atomicity GAIN: a top-up failure no longer
 *   leaves a payable invoice behind (Boss call at flip). One D1
 *   audit row (sms.topup.create, Prisma after-shape); Prisma's
 *   separate billing.invoice.create audit row is not duplicated
 *   (audit-count divergence, Boss call at flip).
 * - creditTopUp PlatformTx form (creditTopUpRow): PENDING
 *   conditional claim + lot/ledger/cache, expiry at credit
 *   time. No own audit — caller tx descriptor covers it.
 * - adjustBalance (operator SUPERADMIN): positive never-
 *   expiring ADJUSTMENT lot, negative FEFO drain that cannot go
 *   below zero (BadRequest inside the tx, rollback, as Prisma).
 * - expireLots (system): read-gate scan, then one money tx per
 *   tenant (optimistic zero on exact remaining, EXPIRE ledger,
 *   cache set, sms.balance.expire audit — Prisma audit shape).
 *   A tenant that races to zero expired throws the no-op
 *   sentinel: no audit row for a no-write tick.
 * - reconcile (system): read-gate scan, then one money tx per
 *   drifted tenant — account locked, Sigma-lots recomputed
 *   INSIDE the tx (Prisma aggregated outside it, so a consume
 *   between aggregate and fix could be overwritten; stronger
 *   here), cache fix + ADJUSTMENT ledger. No-drift on recheck
 *   throws the no-op sentinel (not counted drifted).
 * - ensureAccount upsert leg inside every converted op above.
 * - Availability/spendable decision reads (system, read class):
 *   getAvailability tenant+spendable+saas_sms setting row in
 *   one read snapshot; spendableBalance aggregate.
 *
 * P11-B CONVERTED (remaining non-external legs): meteredSend
 * decision reads (tenant status + saas_sms kill-switch
 * EXISTENCE only, never the secret-bearing value; one read
 * snapshot leg before consume, tx boundaries preserved:
 * guard read -> consume tx -> external send -> refund tx),
 * recordSaasSend UsageDaily meter upsert under money (one
 * audit row per send, stated flip divergence), consume
 * duplicate-resolve probe + low-balance warn tenant read as
 * decision read legs. Provider send + gateway config + warn
 * mail stay external/service-side, outside any tx.
 * - getBalance lazy ensure-account upsert: CONVERTED Packet33-C
 *   (ensureSmsAccountForViewRow, email precedent): audit only on
 *   actual creation, existing account throws the no-op sentinel
 *   (rollback, no audit per balance view). System job
 *   'sms-balance-ensure-account' is PROPOSED for this purpose's
 *   allowlist; the service guard keeps Prisma until the
 *   coordinator registers it (shared database.types.ts).
 * - createTopUp/adjustBalance tenant pre-reads: kept Prisma
 *   for error-precedence parity (404 before rate/amount
 *   validation); the authoritative tenant check re-runs inside
 *   the money tx.
 * - creditTopUp Prisma-tx form: billing approveProof is still
 *   pinned; it keeps calling the Prisma form until it converts
 *   and switches to creditTopUpRow.
 *
 * Money (DEC-13): the SMS balance is a COUNT (integers end to
 * end); the only BDT amount is the top-up amount/invoice total.
 * Exact bignumber.js: DTO number enters via shortest round-trip
 * decimal text, rounded ONCE HALF_UP 2dp at the persist
 * boundary (moneyText); DB decimals travel as ::text and are
 * compared/added in bignumber, never Number()/parseFloat. JS
 * numbers appear only in return/audit shapes where Prisma
 * returned Number(Decimal). Exact-vs-float divergences are
 * >2dp-input-only (CreateTopUpDto has no maxDecimalPlaces):
 * e.g. 2.675 -> '2.68' here, float round2 gave 2.67, and
 * smsGranted is computed from the exact amount on this path.
 *
 * Guards stronger than Prisma where free: the account row is
 * locked FOR UPDATE first in every whole-op (consistent
 * account->lots lock order), serialising same-tenant money ops
 * — Prisma's absolute balanceCached sets (grant/credit/adjust+)
 * could lose a concurrent consume decrement, and a raced
 * duplicate consume hit the partial unique index (P2002)
 * instead of resolving as duplicate under the account lock.
 * FEFO lot FOR UPDATE locks, conditional claims and the
 * partial unique index stay as defence in depth. One `now`
 * per op binds every expiry comparison (Prisma mixed JS Date
 * aggregates with DB NOW() in the drain).
 */

export const SMS_BALANCE_MONEY_CLOSURE = "sms-balance.money" as const;
export const SMS_BALANCE_MONEY_PURPOSE = "sms-balance.money" as const;

export interface SmsMoneyDeps {
  platformDb?: PlatformDatabaseService;
  closureFlags?: ClosureFlagsService;
}

export interface SmsMoneyActor {
  id: string;
  role: string;
}

/** Flag check, fail-to-Prisma (billing.money snapshot-guard shape). */
export function smsMoneyEnabled(deps: SmsMoneyDeps): boolean {
  if (!deps.platformDb || !deps.closureFlags) return false;
  const known = deps.closureFlags
    .snapshot()
    .some((state) => state.key === (SMS_BALANCE_MONEY_CLOSURE as string));
  return known && deps.closureFlags.isEnabled(SMS_BALANCE_MONEY_CLOSURE as never);
}

export type SmsMoneyIdentity =
  | { actor: SmsMoneyActor | undefined }
  | { systemJob: string };

/**
 * Run one sms money closure with its D1 audit descriptor. Only
 * call when smsMoneyEnabled(deps). No idempotencyKey: money
 * never auto-retries (conditional claims are the guard).
 */
export function runSmsMoney<T>(
  deps: SmsMoneyDeps,
  identity: SmsMoneyIdentity,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  audit: PlatformAuditDescriptor | ((result: any) => PlatformAuditDescriptor),
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  const ctx =
    "systemJob" in identity
      ? mintSystemContext({
          job: identity.systemJob,
          purpose: SMS_BALANCE_MONEY_PURPOSE as PlatformPurpose,
          operationClass: "money",
        })
      : mintOperatorMoneyContext(identity.actor);
  return deps.platformDb!.withPlatform(ctx, fn, { audit });
}

/**
 * Decision-read / scan-gate leg (read class, no audit). Only
 * call when smsMoneyEnabled(deps); coordinator allowlists
 * 'read' for the purpose alongside 'money' (see header).
 */
export function runSmsMoneyRead<T>(
  deps: SmsMoneyDeps,
  systemJob: string,
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  const ctx = mintSystemContext({
    job: systemJob,
    purpose: SMS_BALANCE_MONEY_PURPOSE as PlatformPurpose,
    operationClass: "read",
  });
  return deps.platformDb!.withPlatform(ctx, fn);
}

function mintOperatorMoneyContext(actor: SmsMoneyActor | undefined) {
  if (!actor?.id || !actor?.role) {
    throw new BadRequestException(
      "Operator identity with role is required for this write",
    );
  }
  return mintOperatorContext({
    operatorId: actor.id,
    role: actor.role as PlatformRole,
    purpose: SMS_BALANCE_MONEY_PURPOSE as PlatformPurpose,
    operationClass: "money",
  });
}

/**
 * No-op sentinel: the op found nothing to write (already
 * claimed / duplicate / insufficient / raced to zero). Throwing
 * rolls the tx back so no D1 audit row is written; the service
 * catches it and returns `result` (Prisma no-write parity).
 */
export class SmsMoneyNoOpError<T = unknown> extends Error {
  constructor(readonly result: T) {
    super("sms-balance money no-op");
    this.name = "SmsMoneyNoOpError";
  }
}

// ── exact-money helpers ─────────────────────────────────────────────

const bn = (text: string): BigNumber => new BigNumber(text);
/** Exact 2dp text from a bignumber, rounded once HALF_UP. */
const text2 = (value: BigNumber): string =>
  value.decimalPlaces(2, BigNumber.ROUND_HALF_UP).toFixed(2);
const max0Text = (value: BigNumber): string =>
  text2(BigNumber.maximum(0, value));

function wallTime(value: Date): string {
  return value.toISOString().replace("Z", "");
}

function toDate(value: unknown): Date {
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

// ── account / spendable primitives ──────────────────────────────────

export interface SmsAccountRow {
  tenantId: string;
  balanceCached: number;
  freeGrantClaimed: boolean;
  lowBalanceNotifiedAt: Date | null;
}

const ACCOUNT_COLS =
  `"tenantId", "balanceCached", "freeGrantClaimed", ` +
  `("lowBalanceNotifiedAt" AT TIME ZONE 'UTC') AS "lowBalanceNotifiedAt"`;

function mapAccount(row: Record<string, unknown>): SmsAccountRow {
  return {
    tenantId: row.tenantId as string,
    balanceCached: row.balanceCached as number,
    freeGrantClaimed: row.freeGrantClaimed as boolean,
    lowBalanceNotifiedAt:
      row.lowBalanceNotifiedAt === null || row.lowBalanceNotifiedAt === undefined
        ? null
        : toDate(row.lowBalanceNotifiedAt),
  };
}

/**
 * ensureAccount upsert leg + account row lock (first lock in
 * every whole-op; see header lock order). INSERT ... ON
 * CONFLICT DO NOTHING waits out a concurrent inserter, then
 * the SELECT ... FOR UPDATE serialises same-tenant money ops.
 */
export async function ensureSmsAccountRow(
  tx: PlatformTx,
  tenantId: string,
): Promise<SmsAccountRow> {
  const inserted = await query(
    tx,
    `INSERT INTO "TenantSmsAccount" ("tenantId", "balanceCached", ` +
      `"freeGrantClaimed", "lowBalanceNotifiedAt", "updatedAt") ` +
      `VALUES ($1, 0, false, NULL, $2::timestamp) ` +
      `ON CONFLICT ("tenantId") DO NOTHING RETURNING ${ACCOUNT_COLS}`,
    [tenantId, wallTime(new Date())],
  );
  if (inserted.length > 0) return mapAccount(inserted[0]);
  const rows = await query(
    tx,
    `SELECT ${ACCOUNT_COLS} FROM "TenantSmsAccount" ` +
      `WHERE "tenantId" = $1 FOR UPDATE`,
    [tenantId],
  );
  // The conflict target existed a moment ago; a concurrent
  // tenant cascade-delete is the only way it is gone now.
  if (rows.length === 0) throw new NotFoundException("Tenant not found");
  return mapAccount(rows[0]);
}

/**
 * getBalance lazy ensure-account leg (Packet33-C): INSERT ...
 * ON CONFLICT DO NOTHING; actual creation commits with the
 * facade audit descriptor, an existing account throws the
 * no-op sentinel carrying it (rollback, no audit row per
 * balance view — Prisma wrote no audit here either). No
 * FOR UPDATE: this is a display-path safety net, not a money
 * op; a concurrent creator is waited out by ON CONFLICT and
 * then read. Tenant existence is the caller's guard (FK
 * backstop shapes to P2003 on a raced tenant delete).
 */
export async function ensureSmsAccountForViewRow(
  tx: PlatformTx,
  tenantId: string,
  now: Date = new Date(),
): Promise<SmsAccountRow> {
  const inserted = await query(
    tx,
    `INSERT INTO "TenantSmsAccount" ("tenantId", "balanceCached", ` +
      `"freeGrantClaimed", "lowBalanceNotifiedAt", "updatedAt") ` +
      `VALUES ($1, 0, false, NULL, $2::timestamp) ` +
      `ON CONFLICT ("tenantId") DO NOTHING RETURNING ${ACCOUNT_COLS}`,
    [tenantId, wallTime(now)],
  );
  if (inserted.length > 0) return mapAccount(inserted[0]);
  const rows = await query(
    tx,
    `SELECT ${ACCOUNT_COLS} FROM "TenantSmsAccount" ` +
      `WHERE "tenantId" = $1 LIMIT 1`,
    [tenantId],
  );
  if (rows.length === 0) throw new NotFoundException("Tenant not found");
  throw new SmsMoneyNoOpError<SmsAccountRow>(mapAccount(rows[0]));
}

/** Spendable balance: Sigma remaining over unexpired lots. */
export async function spendableSmsBalanceRow(
  tx: PlatformTx,
  tenantId: string,
  now: Date = new Date(),
): Promise<number> {
  const rows = await query<{ total: string }>(
    tx,
    `SELECT COALESCE(SUM("smsRemaining"), 0)::text AS total ` +
      `FROM "SmsBalanceLot" WHERE "tenantId" = $1 ` +
      `AND "smsRemaining" > 0 ` +
      `AND ("expiresAt" IS NULL OR "expiresAt" > $2::timestamp)`,
    [tenantId, wallTime(now)],
  );
  return Number(rows[0]?.total ?? 0);
}

/** getAvailability whole-op decision read (one read snapshot). */
export async function smsAvailabilityRow(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ tenantExists: boolean; balance: number; settingExists: boolean }> {
  const tenants = await query(
    tx,
    `SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1`,
    [tenantId],
  );
  if (tenants.length === 0) {
    return { tenantExists: false, balance: 0, settingExists: false };
  }
  const balance = await spendableSmsBalanceRow(tx, tenantId);
  const settings = await query(
    tx,
    `SELECT key FROM "PlatformSetting" WHERE key = $1 LIMIT 1`,
    ["saas_sms"],
  );
  return { tenantExists: true, balance, settingExists: settings.length > 0 };
}

async function insertLot(
  tx: PlatformTx,
  data: {
    tenantId: string;
    source: "FREE_GRANT" | "TOPUP" | "ADJUSTMENT";
    sms: number;
    expiresAt: Date | null;
    topUpId?: string | null;
  },
): Promise<string> {
  const id = randomUUID();
  await query(
    tx,
    `INSERT INTO "SmsBalanceLot" ("id", "tenantId", "source", ` +
      `"smsTotal", "smsRemaining", "expiresAt", "topUpId", "createdAt") ` +
      `VALUES ($1, $2, $3::"SmsLotSource", $4, $4, $5::timestamp, $6, ` +
      `$7::timestamp) RETURNING id`,
    [
      id,
      data.tenantId,
      data.source,
      data.sms,
      data.expiresAt ? wallTime(data.expiresAt) : null,
      data.topUpId ?? null,
      wallTime(new Date()),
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
  },
): Promise<void> {
  await query(
    tx,
    `INSERT INTO "SmsBalanceLedger" ("id", "tenantId", "lotId", "kind", ` +
      `"delta", "balanceAfter", "reference", "note", "createdAt") ` +
      `VALUES ($1, $2, $3, $4::"SmsLedgerKind", $5, $6, $7, $8, ` +
      `$9::timestamp) RETURNING id`,
    [
      randomUUID(),
      data.tenantId,
      data.lotId,
      data.kind,
      data.delta,
      data.balanceAfter,
      data.reference ?? null,
      data.note ?? null,
      wallTime(new Date()),
    ],
  );
}

async function tenantPeriodEnd(
  tx: PlatformTx,
  tenantId: string,
): Promise<Date | null> {
  const rows = await query(
    tx,
    `SELECT ("currentPeriodEnd" AT TIME ZONE 'UTC') AS "currentPeriodEnd" ` +
      `FROM "Tenant" WHERE id = $1 LIMIT 1`,
    [tenantId],
  );
  const value = rows[0]?.currentPeriodEnd;
  return value === null || value === undefined ? null : toDate(value);
}

// ── free grant ──────────────────────────────────────────────────────

export interface GrantFreeAllowanceResult {
  granted: boolean;
  SMS: number;
  balanceAfter: number;
}

export async function grantFreeAllowanceRow(
  tx: PlatformTx,
  input: { tenantId: string; settings: SaasSmsSettings },
): Promise<GrantFreeAllowanceResult> {
  const SMS = input.settings.freeAllowance;
  const account = await ensureSmsAccountRow(tx, input.tenantId);
  if (account.freeGrantClaimed) {
    throw new SmsMoneyNoOpError<GrantFreeAllowanceResult>({
      granted: false,
      SMS: 0,
      balanceAfter: account.balanceCached,
    });
  }
  const claimed = await query(
    tx,
    `UPDATE "TenantSmsAccount" SET "freeGrantClaimed" = true, ` +
      `"updatedAt" = $1::timestamp WHERE "tenantId" = $2 ` +
      `AND "freeGrantClaimed" = false RETURNING "tenantId"`,
    [wallTime(new Date()), input.tenantId],
  );
  if (claimed.length === 0) {
    throw new SmsMoneyNoOpError<GrantFreeAllowanceResult>({
      granted: false,
      SMS: 0,
      balanceAfter: account.balanceCached,
    });
  }
  if (SMS <= 0) {
    return { granted: true, SMS: 0, balanceAfter: account.balanceCached };
  }
  const now = new Date();
  const expiresAt = computeExpiresAt(
    input.settings,
    now,
    await tenantPeriodEnd(tx, input.tenantId),
  );
  const lotId = await insertLot(tx, {
    tenantId: input.tenantId,
    source: "FREE_GRANT",
    sms: SMS,
    expiresAt,
  });
  const balanceAfter = account.balanceCached + SMS;
  await insertLedger(tx, {
    tenantId: input.tenantId,
    lotId,
    kind: "GRANT",
    delta: SMS,
    balanceAfter,
    reference: "free-grant",
  });
  await query(
    tx,
    `UPDATE "TenantSmsAccount" SET "balanceCached" = $1, ` +
      `"updatedAt" = $2::timestamp WHERE "tenantId" = $3 ` +
      `RETURNING "tenantId"`,
    [balanceAfter, wallTime(new Date()), input.tenantId],
  );
  return { granted: true, SMS, balanceAfter };
}

// ── consume / drain / refund ────────────────────────────────────────

export interface SmsConsumeResult {
  allowed: boolean;
  remaining: number;
  duplicate?: boolean;
  allocations?: Array<{ lotId: string; taken: number }>;
  crossedLowBalance: boolean;
}

interface DrainResult {
  allowed: boolean;
  remaining: number;
  previousBalance: number;
  allocations: Array<{ lotId: string; taken: number }>;
}

/**
 * FEFO drain (drainLots shape): lot FOR UPDATE locks, one
 * ledger row per lot touched (reference anchors only the first
 * row), cache decrement. Caller holds the account lock and
 * passes its balanceCached as the ledger anchor base.
 */
async function drainLotsRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    count: number;
    kind: "SEND" | "ADJUSTMENT";
    reference?: string;
    note?: string;
    balanceCached: number;
    now: Date;
  },
): Promise<DrainResult> {
  const lots = await query<{ id: string; smsRemaining: number }>(
    tx,
    `SELECT "id", "smsRemaining" FROM "SmsBalanceLot" ` +
      `WHERE "tenantId" = $1 AND "smsRemaining" > 0 ` +
      `AND ("expiresAt" IS NULL OR "expiresAt" > $2::timestamp) ` +
      `ORDER BY "expiresAt" ASC NULLS LAST, "createdAt" ASC, "id" ASC ` +
      `FOR UPDATE`,
    [input.tenantId, wallTime(input.now)],
  );
  const total = lots.reduce((sum, lot) => sum + lot.smsRemaining, 0);
  if (total < input.count) {
    return {
      allowed: false,
      remaining: total,
      previousBalance: total,
      allocations: [],
    };
  }
  let running = input.balanceCached;
  let toConsume = input.count;
  let referenceUsed = false;
  const allocations: Array<{ lotId: string; taken: number }> = [];
  for (const lot of lots) {
    if (toConsume <= 0) break;
    const taken = Math.min(lot.smsRemaining, toConsume);
    await query(
      tx,
      `UPDATE "SmsBalanceLot" SET "smsRemaining" = "smsRemaining" - $1 ` +
        `WHERE "id" = $2 RETURNING "id"`,
      [taken, lot.id],
    );
    running = Math.max(0, running - taken);
    await insertLedger(tx, {
      tenantId: input.tenantId,
      lotId: lot.id,
      kind: input.kind,
      delta: -taken,
      balanceAfter: running,
      reference: referenceUsed ? null : (input.reference ?? null),
      note: input.note ?? null,
    });
    referenceUsed = true;
    allocations.push({ lotId: lot.id, taken });
    toConsume -= taken;
  }
  await query(
    tx,
    `UPDATE "TenantSmsAccount" ` +
      `SET "balanceCached" = "balanceCached" - $1, ` +
      `"updatedAt" = $2::timestamp WHERE "tenantId" = $3 ` +
      `RETURNING "tenantId"`,
    [input.count, wallTime(new Date()), input.tenantId],
  );
  return {
    allowed: true,
    remaining: total - input.count,
    previousBalance: total,
    allocations,
  };
}

export async function consumeSmsRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    count: number;
    reference: string;
    settings: SaasSmsSettings;
  },
): Promise<SmsConsumeResult> {
  const account = await ensureSmsAccountRow(tx, input.tenantId);
  const existing = await query(
    tx,
    `SELECT id FROM "SmsBalanceLedger" WHERE "tenantId" = $1 ` +
      `AND "kind" = 'SEND'::"SmsLedgerKind" AND "reference" = $2 LIMIT 1`,
    [input.tenantId, input.reference],
  );
  const now = new Date();
  if (existing.length > 0) {
    throw new SmsMoneyNoOpError<SmsConsumeResult>({
      allowed: true,
      remaining: await spendableSmsBalanceRow(tx, input.tenantId, now),
      duplicate: true,
      crossedLowBalance: false,
    });
  }
  const drained = await drainLotsRow(tx, {
    tenantId: input.tenantId,
    count: input.count,
    kind: "SEND",
    reference: input.reference,
    balanceCached: account.balanceCached,
    now,
  });
  if (!drained.allowed) {
    throw new SmsMoneyNoOpError<SmsConsumeResult>({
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
      `UPDATE "TenantSmsAccount" SET "lowBalanceNotifiedAt" = $1::timestamp, ` +
        `"updatedAt" = $1::timestamp WHERE "tenantId" = $2 ` +
        `AND "lowBalanceNotifiedAt" IS NULL RETURNING "tenantId"`,
      [wallTime(new Date()), input.tenantId],
    );
    crossedLowBalance = flagged.length > 0;
  }
  return {
    allowed: true,
    remaining: drained.remaining,
    allocations: drained.allocations,
    crossedLowBalance,
  };
}

export interface SmsRefundResult {
  remaining: number;
  refundedTotal: number;
  alreadyRefunded: boolean;
}

export async function refundConsumeRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    allocations: Array<{ lotId: string; taken: number }>;
    reference: string;
    settings: SaasSmsSettings;
  },
): Promise<SmsRefundResult> {
  const refundReference = `refund:${input.reference}`;
  const total = input.allocations.reduce((sum, a) => sum + a.taken, 0);
  const account = await ensureSmsAccountRow(tx, input.tenantId);
  const existing = await query(
    tx,
    `SELECT id FROM "SmsBalanceLedger" WHERE "tenantId" = $1 ` +
      `AND "kind" = 'ADJUSTMENT'::"SmsLedgerKind" AND "reference" = $2 LIMIT 1`,
    [input.tenantId, refundReference],
  );
  const alreadyRefunded = existing.length > 0;
  if (!alreadyRefunded && total > 0) {
    let running = account.balanceCached;
    for (const allocation of input.allocations) {
      const updated = await query(
        tx,
        `UPDATE "SmsBalanceLot" SET "smsRemaining" = "smsRemaining" + $1 ` +
          `WHERE "id" = $2 RETURNING "id"`,
        [allocation.taken, allocation.lotId],
      );
      if (updated.length === 0) {
        const shaped = new Error(
          "Record to update not found",
        ) as Error & { code: string };
        shaped.code = "P2025";
        throw shaped;
      }
      running += allocation.taken;
      await insertLedger(tx, {
        tenantId: input.tenantId,
        lotId: allocation.lotId,
        kind: "ADJUSTMENT",
        delta: allocation.taken,
        balanceAfter: running,
        reference: refundReference,
        note: "provider send failed — automatic refund",
      });
    }
    await query(
      tx,
      `UPDATE "TenantSmsAccount" ` +
        `SET "balanceCached" = "balanceCached" + $1, ` +
        `"updatedAt" = $2::timestamp WHERE "tenantId" = $3 ` +
        `RETURNING "tenantId"`,
      [total, wallTime(new Date()), input.tenantId],
    );
  }
  const remaining = await spendableSmsBalanceRow(tx, input.tenantId);
  if (remaining >= input.settings.lowBalanceThreshold) {
    await query(
      tx,
      `UPDATE "TenantSmsAccount" SET "lowBalanceNotifiedAt" = NULL, ` +
        `"updatedAt" = $1::timestamp WHERE "tenantId" = $2 ` +
        `RETURNING "tenantId"`,
      [wallTime(new Date()), input.tenantId],
    );
  }
  return {
    remaining,
    refundedTotal: alreadyRefunded ? 0 : total,
    alreadyRefunded,
  };
}

// ── credit top-up (PlatformTx form for billing) ─────────────────────

/**
 * creditTopUp in PlatformTx form: PENDING conditional claim +
 * lot/ledger/cache, expiry computed at credit time. No-op
 * (null) when the invoice is not PAID or has no PENDING top-up.
 * Caller owns the tx and its D1 audit descriptor.
 */
export async function creditTopUpRow(
  tx: PlatformTx,
  invoice: { id: string; status: string; number?: string },
  settings: SaasSmsSettings,
): Promise<{ topUpId: string; smsGranted: number } | null> {
  if (invoice.status !== "PAID") return null;
  const topUps = await query<{
    id: string;
    tenantId: string;
    smsGranted: number;
    status: string;
  }>(
    tx,
    `SELECT id, "tenantId", "smsGranted", status::text AS status ` +
      `FROM "SmsTopUp" WHERE "invoiceId" = $1 LIMIT 1`,
    [invoice.id],
  );
  const topUp = topUps[0];
  if (!topUp || topUp.status !== "PENDING") return null;
  const claimed = await query(
    tx,
    `UPDATE "SmsTopUp" SET status = 'PAID'::"SmsTopUpStatus", ` +
      `"paidAt" = $1::timestamp WHERE id = $2 ` +
      `AND status = 'PENDING'::"SmsTopUpStatus" RETURNING id`,
    [wallTime(new Date()), topUp.id],
  );
  if (claimed.length === 0) return null;

  const now = new Date();
  const expiresAt = computeExpiresAt(
    settings,
    now,
    await tenantPeriodEnd(tx, topUp.tenantId),
  );
  const account = await ensureSmsAccountRow(tx, topUp.tenantId);
  const lotId = await insertLot(tx, {
    tenantId: topUp.tenantId,
    source: "TOPUP",
    sms: topUp.smsGranted,
    expiresAt,
    topUpId: topUp.id,
  });
  const balanceAfter = account.balanceCached + topUp.smsGranted;
  await insertLedger(tx, {
    tenantId: topUp.tenantId,
    lotId,
    kind: "GRANT",
    delta: topUp.smsGranted,
    balanceAfter,
    reference: invoice.number ?? invoice.id,
  });
  await query(
    tx,
    `UPDATE "TenantSmsAccount" SET "balanceCached" = $1` +
      (balanceAfter >= settings.lowBalanceThreshold
        ? `, "lowBalanceNotifiedAt" = NULL`
        : ``) +
      `, "updatedAt" = $2::timestamp WHERE "tenantId" = $3 ` +
      `RETURNING "tenantId"`,
    [balanceAfter, wallTime(new Date()), topUp.tenantId],
  );
  return { topUpId: topUp.id, smsGranted: topUp.smsGranted };
}

// ── create top-up (whole op: invoice + top-up + credit leg) ─────────

/** InvoiceService.nextInvoiceNumber shape: count + candidate probe. */
async function nextInvoiceNumberRow(tx: PlatformTx, now: Date): Promise<string> {
  const prefix = `INV-${String(now.getFullYear()).slice(2)}${String(
    now.getMonth() + 1,
  ).padStart(2, "0")}-`;
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const counts = await query<{ count: string }>(
    tx,
    `SELECT count(*)::text AS count FROM "Invoice" ` +
      `WHERE "createdAt" >= $1::timestamp AND "createdAt" < $2::timestamp`,
    [wallTime(monthStart), wallTime(monthEnd)],
  );
  const count = Number(counts[0].count);
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = `${prefix}${String(count + 1 + attempt).padStart(4, "0")}`;
    const existing = await query(
      tx,
      `SELECT id FROM "Invoice" WHERE number = $1 LIMIT 1`,
      [candidate],
    );
    if (existing.length === 0) return candidate;
  }
  return `${prefix}${Date.now().toString().slice(-6)}`;
}

async function invoiceRemainingText(
  tx: PlatformTx,
  invoiceId: string,
): Promise<{ remainingText: string; status: string; number: string }> {
  const rows = await query<{
    total: string;
    status: string;
    number: string;
    paid: string;
    credit: string;
  }>(
    tx,
    `SELECT i.total::text AS total, i.status::text AS status, i.number, ` +
      `COALESCE((SELECT sum(amount) FROM "Payment" ` +
      `WHERE "invoiceId" = i.id), 0)::text AS paid, ` +
      `COALESCE((SELECT sum(amount) FROM "CreditNote" ` +
      `WHERE "appliedInvoiceId" = i.id), 0)::text AS credit ` +
      `FROM "Invoice" i WHERE i.id = $1 LIMIT 1`,
    [invoiceId],
  );
  const row = rows[0];
  if (!row) throw new NotFoundException("Invoice not found");
  return {
    remainingText: max0Text(bn(row.total).minus(row.paid).minus(row.credit)),
    status: row.status,
    number: row.number,
  };
}

/** InvoiceService.applyOpenCredit shape: oldest-first claim + split. */
async function applyOpenCreditRow(
  tx: PlatformTx,
  tenantId: string,
  invoiceId: string,
): Promise<void> {
  const balance = await invoiceRemainingText(tx, invoiceId);
  let remaining = bn(balance.remainingText);
  if (remaining.isLessThanOrEqualTo(0)) return;
  const openNotes = await query<{
    id: string;
    amount: string;
    currency: string;
  }>(
    tx,
    `SELECT id, amount::text AS amount, currency FROM "CreditNote" ` +
      `WHERE "tenantId" = $1 AND "appliedInvoiceId" IS NULL ` +
      `ORDER BY "createdAt" ASC, id ASC`,
    [tenantId],
  );
  for (const note of openNotes) {
    if (remaining.isLessThanOrEqualTo(0)) break;
    const claimed = await query(
      tx,
      `UPDATE "CreditNote" SET "appliedInvoiceId" = $1 ` +
        `WHERE id = $2 AND "appliedInvoiceId" IS NULL RETURNING id`,
      [invoiceId, note.id],
    );
    if (claimed.length === 0) continue;
    const amount = bn(note.amount);
    if (amount.isLessThanOrEqualTo(remaining)) {
      remaining = remaining.minus(amount);
    } else {
      const excess = amount.minus(remaining);
      await query(
        tx,
        `INSERT INTO "CreditNote" ("id", "tenantId", "amount", "currency", ` +
          `"reason", "appliedInvoiceId", "createdAt") VALUES ` +
          `($1, $2, $3::numeric, $4, $5, NULL, $6::timestamp) RETURNING id`,
        [
          randomUUID(),
          tenantId,
          text2(excess),
          note.currency,
          `Credit remainder from invoice ${balance.number}`,
          wallTime(new Date()),
        ],
      );
      remaining = bn("0");
    }
  }
}

export interface CreateSmsTopUpResult {
  topUpId: string;
  invoiceId: string;
  invoiceNumber: string;
  smsGranted: number;
  invoiceStatus: string;
  credited: boolean;
  expiresAt: Date | null;
}

export async function createSmsTopUpRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    /** Exact 2dp BDT text (moneyText of the DTO number). */
    amountText: string;
    smsGranted: number;
    settings: SaasSmsSettings;
  },
): Promise<CreateSmsTopUpResult> {
  const tenants = await query<{
    id: string;
    status: string;
    currentPeriodEnd: unknown;
  }>(
    tx,
    `SELECT id, status::text AS status, ` +
      `("currentPeriodEnd" AT TIME ZONE 'UTC') AS "currentPeriodEnd" ` +
      `FROM "Tenant" WHERE id = $1 LIMIT 1`,
    [input.tenantId],
  );
  const tenant = tenants[0];
  if (!tenant) throw new NotFoundException("Tenant not found");
  if (tenant.status === "DELETED" || tenant.status === "CANCELLED") {
    throw new BadRequestException(
      "Cannot create a top-up for a deleted or cancelled tenant",
    );
  }
  const now = new Date();
  const previewExpiresAt = computeExpiresAt(
    input.settings,
    now,
    tenant.currentPeriodEnd === null || tenant.currentPeriodEnd === undefined
      ? null
      : toDate(tenant.currentPeriodEnd),
  );

  // InvoiceService.createInvoice shape for this one line
  // (qty 1, taxRatePercent 0, discount 0, kind MANUAL then
  // TOPUP below, applyCredit default, dueAt +7d, metadata {}).
  const number = await nextInvoiceNumberRow(tx, now);
  const invoiceId = randomUUID();
  const dueAt = new Date(now.getTime() + 7 * 86_400_000);
  await query(
    tx,
    `INSERT INTO "Invoice" ("id", "tenantId", "subscriptionId", "number", ` +
      `"status", "subtotal", "discount", "tax", "total", "currency", ` +
      `"dueAt", "paidAt", "periodStart", "periodEnd", "notes", "kind", ` +
      `"metadata", "createdAt", "updatedAt") VALUES ($1, $2, NULL, $3, ` +
      `'OPEN'::"InvoiceStatus", $4::numeric, 0, 0, $4::numeric, 'BDT', ` +
      `$5::timestamp, NULL, NULL, NULL, $6, 'MANUAL'::"InvoiceKind", ` +
      `'{}'::jsonb, $7::timestamp, $7::timestamp) RETURNING id`,
    [
      invoiceId,
      input.tenantId,
      number,
      input.amountText,
      wallTime(dueAt),
      "Non-refundable — unused SMS are not refunded.",
      wallTime(now),
    ],
  );
  await query(
    tx,
    `INSERT INTO "InvoiceLine" ("id", "invoiceId", "description", ` +
      `"quantity", "unitPrice", "amount") VALUES ` +
      `($1, $2, $3, 1, $4::numeric, $4::numeric) RETURNING id`,
    [
      randomUUID(),
      invoiceId,
      `Sms top-up — ${input.smsGranted.toLocaleString("en-US")} SMS`,
      input.amountText,
    ],
  );
  if (bn(input.amountText).isGreaterThan(0)) {
    await applyOpenCreditRow(tx, input.tenantId, invoiceId);
  }
  // settleInvoice shape: OPEN + remaining 0 -> PAID.
  let invoiceStatus = "OPEN";
  const balance = await invoiceRemainingText(tx, invoiceId);
  if (bn(balance.remainingText).isLessThanOrEqualTo(0)) {
    const settled = await query(
      tx,
      `UPDATE "Invoice" SET status = 'PAID'::"InvoiceStatus", ` +
        `"paidAt" = $1::timestamp, "updatedAt" = $1::timestamp ` +
        `WHERE id = $2 AND status = 'OPEN'::"InvoiceStatus" RETURNING id`,
      [wallTime(now), invoiceId],
    );
    invoiceStatus = settled.length > 0 ? "PAID" : balance.status;
  }

  const topUpId = randomUUID();
  await query(
    tx,
    `INSERT INTO "SmsTopUp" ("id", "tenantId", "invoiceId", "amountBDT", ` +
      `"smsGranted", "rateSnapshot", "status", "createdAt", "paidAt") ` +
      `VALUES ($1, $2, $3, $4::numeric, $5, $6::jsonb, ` +
      `'PENDING'::"SmsTopUpStatus", $7::timestamp, NULL) RETURNING id`,
    [
      topUpId,
      input.tenantId,
      invoiceId,
      input.amountText,
      input.smsGranted,
      JSON.stringify({
        unit: input.settings.unit,
        pricePerUnit: input.settings.pricePerUnit,
      }),
      wallTime(now),
    ],
  );
  await query(
    tx,
    `UPDATE "Invoice" SET kind = 'TOPUP'::"InvoiceKind", ` +
      `"updatedAt" = $1::timestamp WHERE id = $2 RETURNING id`,
    [wallTime(new Date()), invoiceId],
  );
  let credited = false;
  if (invoiceStatus === "PAID") {
    credited =
      (await creditTopUpRow(
        tx,
        { id: invoiceId, status: "PAID", number },
        input.settings,
      )) !== null;
  }
  return {
    topUpId,
    invoiceId,
    invoiceNumber: number,
    smsGranted: input.smsGranted,
    invoiceStatus,
    credited,
    expiresAt: previewExpiresAt,
  };
}

// ── operator adjustment ─────────────────────────────────────────────

export interface AdjustSmsBalanceResult {
  before: number;
  balance: number;
  lotId: string | null;
}

export async function adjustSmsBalanceRow(
  tx: PlatformTx,
  input: {
    tenantId: string;
    delta: number;
    note: string;
    settings: SaasSmsSettings;
  },
): Promise<AdjustSmsBalanceResult> {
  const tenants = await query(
    tx,
    `SELECT id FROM "Tenant" WHERE id = $1 LIMIT 1`,
    [input.tenantId],
  );
  if (tenants.length === 0) throw new NotFoundException("Tenant not found");
  const account = await ensureSmsAccountRow(tx, input.tenantId);
  if (input.delta > 0) {
    const lotId = await insertLot(tx, {
      tenantId: input.tenantId,
      source: "ADJUSTMENT",
      sms: input.delta,
      expiresAt: null,
    });
    const balanceAfter = account.balanceCached + input.delta;
    await insertLedger(tx, {
      tenantId: input.tenantId,
      lotId,
      kind: "ADJUSTMENT",
      delta: input.delta,
      balanceAfter,
      note: input.note,
    });
    await query(
      tx,
      `UPDATE "TenantSmsAccount" SET "balanceCached" = $1` +
        (balanceAfter >= input.settings.lowBalanceThreshold
          ? `, "lowBalanceNotifiedAt" = NULL`
          : ``) +
        `, "updatedAt" = $2::timestamp WHERE "tenantId" = $3 ` +
        `RETURNING "tenantId"`,
      [balanceAfter, wallTime(new Date()), input.tenantId],
    );
    return { before: account.balanceCached, balance: balanceAfter, lotId };
  }
  const drained = await drainLotsRow(tx, {
    tenantId: input.tenantId,
    count: -input.delta,
    kind: "ADJUSTMENT",
    note: input.note,
    balanceCached: account.balanceCached,
    now: new Date(),
  });
  if (!drained.allowed) {
    throw new BadRequestException(
      `Adjustment of ${input.delta} exceeds the spendable balance of ${drained.remaining}`,
    );
  }
  return {
    before: account.balanceCached,
    balance: drained.remaining,
    lotId: null,
  };
}

// ── jobs: expire / reconcile ────────────────────────────────────────

export interface ExpiringLotRow {
  id: string;
  tenantId: string;
  smsRemaining: number;
}

/** expireLots scan gate (read class; write txs only per tenant). */
export async function expireSmsLotsScanRow(
  tx: PlatformTx,
  input: { now: Date; batchSize: number },
): Promise<ExpiringLotRow[]> {
  const rows = await query<{ id: string; tenantId: string; smsRemaining: number }>(
    tx,
    `SELECT id, "tenantId", "smsRemaining" FROM "SmsBalanceLot" ` +
      `WHERE "expiresAt" <= $1::timestamp AND "smsRemaining" > 0 ` +
      `ORDER BY "expiresAt" ASC, id ASC LIMIT $2`,
    [wallTime(input.now), input.batchSize],
  );
  return rows.map((row) => ({
    id: row.id,
    tenantId: row.tenantId,
    smsRemaining: row.smsRemaining,
  }));
}

export interface ExpireSmsTenantResult {
  lotsExpired: number;
  smsExpired: number;
}

export async function expireSmsTenantLotsRow(
  tx: PlatformTx,
  input: { tenantId: string; lots: ExpiringLotRow[] },
): Promise<ExpireSmsTenantResult> {
  const accounts = await query<{ balanceCached: number }>(
    tx,
    `SELECT "balanceCached" FROM "TenantSmsAccount" ` +
      `WHERE "tenantId" = $1 FOR UPDATE`,
    [input.tenantId],
  );
  if (accounts.length === 0) {
    // Prisma: account read null -> running 0 -> final account
    // update throws P2025 and the tenant tx rolls back.
    const shaped = new Error(
      "Record to update not found",
    ) as Error & { code: string };
    shaped.code = "P2025";
    throw shaped;
  }
  let running = accounts[0].balanceCached;
  let lotsCount = 0;
  let smsCount = 0;
  for (const lot of input.lots) {
    const fresh = await query<{ smsRemaining: number }>(
      tx,
      `SELECT "smsRemaining" FROM "SmsBalanceLot" WHERE id = $1 LIMIT 1`,
      [lot.id],
    );
    if (fresh.length === 0 || fresh[0].smsRemaining <= 0) continue;
    const remaining = fresh[0].smsRemaining;
    const zeroed = await query(
      tx,
      `UPDATE "SmsBalanceLot" SET "smsRemaining" = 0 ` +
        `WHERE id = $1 AND "smsRemaining" = $2 RETURNING id`,
      [lot.id, remaining],
    );
    if (zeroed.length === 0) continue;
    running = Math.max(0, running - remaining);
    await insertLedger(tx, {
      tenantId: input.tenantId,
      lotId: lot.id,
      kind: "EXPIRE",
      delta: -remaining,
      balanceAfter: running,
      reference: lot.id,
    });
    lotsCount += 1;
    smsCount += remaining;
  }
  if (lotsCount === 0) {
    throw new SmsMoneyNoOpError<ExpireSmsTenantResult>({
      lotsExpired: 0,
      smsExpired: 0,
    });
  }
  await query(
    tx,
    `UPDATE "TenantSmsAccount" SET "balanceCached" = $1, ` +
      `"updatedAt" = $2::timestamp WHERE "tenantId" = $3 ` +
      `RETURNING "tenantId"`,
    [running, wallTime(new Date()), input.tenantId],
  );
  return { lotsExpired: lotsCount, smsExpired: smsCount };
}

/** reconcile scan gate (read class; write txs only on drift). */
export async function reconcileSmsScanRow(
  tx: PlatformTx,
  batchSize: number,
): Promise<
  Array<{ tenantId: string; balanceCached: number; actual: number }>
> {
  const rows = await query<{
    tenantId: string;
    balanceCached: number;
    actual: string;
  }>(
    tx,
    `SELECT a."tenantId", a."balanceCached", ` +
      `COALESCE(SUM(l."smsRemaining"), 0)::text AS actual ` +
      `FROM "TenantSmsAccount" a ` +
      `LEFT JOIN "SmsBalanceLot" l ON l."tenantId" = a."tenantId" ` +
      `AND l."smsRemaining" > 0 ` +
      `GROUP BY a."tenantId", a."balanceCached" ` +
      `ORDER BY a."tenantId" ASC LIMIT $1`,
    [batchSize],
  );
  return rows.map((row) => ({
    tenantId: row.tenantId,
    balanceCached: row.balanceCached,
    actual: Number(row.actual),
  }));
}

export interface ReconcileSmsTenantResult {
  tenantId: string;
  cached: number;
  actual: number;
  delta: number;
}

export async function reconcileSmsTenantRow(
  tx: PlatformTx,
  tenantId: string,
): Promise<ReconcileSmsTenantResult> {
  const accounts = await query<{ balanceCached: number }>(
    tx,
    `SELECT "balanceCached" FROM "TenantSmsAccount" ` +
      `WHERE "tenantId" = $1 FOR UPDATE`,
    [tenantId],
  );
  if (accounts.length === 0) {
    throw new SmsMoneyNoOpError<ReconcileSmsTenantResult>({
      tenantId,
      cached: 0,
      actual: 0,
      delta: 0,
    });
  }
  const cached = accounts[0].balanceCached;
  const sums = await query<{ total: string }>(
    tx,
    `SELECT COALESCE(SUM("smsRemaining"), 0)::text AS total ` +
      `FROM "SmsBalanceLot" WHERE "tenantId" = $1 AND "smsRemaining" > 0`,
    [tenantId],
  );
  const actual = Number(sums[0]?.total ?? 0);
  if (actual === cached) {
    throw new SmsMoneyNoOpError<ReconcileSmsTenantResult>({
      tenantId,
      cached,
      actual,
      delta: 0,
    });
  }
  const delta = actual - cached;
  await query(
    tx,
    `UPDATE "TenantSmsAccount" SET "balanceCached" = $1, ` +
      `"updatedAt" = $2::timestamp WHERE "tenantId" = $3 ` +
      `RETURNING "tenantId"`,
    [actual, wallTime(new Date()), tenantId],
  );
  await insertLedger(tx, {
    tenantId,
    lotId: null,
    kind: "ADJUSTMENT",
    delta,
    balanceAfter: actual,
    note: "reconcile: cache drift correction",
  });
  return { tenantId, cached, actual, delta };
}

/** Exact top-up amount text for the service boundary (DEC-13). */
export function smsTopUpAmountText(amountBDT: number): string {
  return moneyText(amountBDT);
}

// ── P11-B remaining non-external legs ───────────────────────────

/**
 * Metered-send guard read: tenant status/name + kill-switch
 * setting EXISTENCE (value never selected — secret-bearing).
 */
export async function smsRelayGuardRow(
  tx: PlatformTx,
  tenantId: string,
  settingKey: string,
): Promise<{
  tenant: { id: string; name: string; status: string } | null;
  settingExists: boolean;
}> {
  const tenants = await query(
    tx,
    `SELECT id, name, status FROM "Tenant" WHERE id = $1 LIMIT 1`,
    [tenantId],
  );
  const settings = await query(
    tx,
    `SELECT key FROM "PlatformSetting" WHERE key = $1 LIMIT 1`,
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
export async function smsWarnTenantRow(
  tx: PlatformTx,
  tenantId: string,
): Promise<{ name: string; ownerEmail: string } | null> {
  const rows = await query(
    tx,
    `SELECT name, "ownerEmail" FROM "Tenant" WHERE id = $1 LIMIT 1`,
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
export async function smsDuplicateSendRow(
  tx: PlatformTx,
  tenantId: string,
  reference: string,
): Promise<boolean> {
  const rows = await query(
    tx,
    `SELECT id FROM "SmsBalanceLedger" WHERE "tenantId" = $1 ` +
      `AND kind = $2::"SmsLedgerKind" AND reference = $3 LIMIT 1`,
    [tenantId, "SEND", reference],
  );
  return rows.length > 0;
}

/**
 * UsageDaily meter increment (recordSaasSend): one-statement
 * upsert on (tenantId, date, metric), exact decimal text.
 */
export async function smsRecordSaasSendRow(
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
    `INSERT INTO "UsageDaily" (id, "tenantId", date, metric, ` +
      `value, "updatedAt") VALUES ($1, $2, $3::date, $4, ` +
      `$5::numeric, $6::timestamp) ` +
      `ON CONFLICT ("tenantId", date, metric) DO UPDATE SET ` +
      `value = "UsageDaily".value + EXCLUDED.value, ` +
      `"updatedAt" = EXCLUDED."updatedAt" ` +
      `RETURNING value::text AS value`,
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
