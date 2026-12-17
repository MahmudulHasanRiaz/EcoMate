import { randomUUID } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common";
import BigNumber from "bignumber.js";
import {
  mintOperatorContext,
  type ClosureFlagsService,
  type PlatformAuditDescriptor,
  type PlatformDatabaseService,
  type PlatformRole,
  type PlatformTx,
} from "../database";
import {
  INVOICE_COLS,
  INVOICE_LINE_COLS,
  couponValidationRows,
  mapRow,
  selectCols,
  type BillingRow,
} from "../billing/billing.drizzle";
import { moneyText } from "../billing/billing.writes.drizzle";
import {
  addInterval,
  wholeDaysBetween,
  type BillingIntervalValue,
} from "../billing/billing-dates";
import { parsePricingDocument } from "../pricing/pricing-document";
import { TENANT_COLUMNS, mapTenant, type TenantRow } from "./tenants.drizzle";

/**
 * Drizzle/SQL-first money path for TenantsService.changePlan
 * (closure `tenants.money`, purpose `tenants.money`, platform
 * P9-B; follows the billing.money P8 pattern). Pure functions on a
 * PlatformTx minted via withPlatform; parameterized pure SQL only
 * ($1 placeholders, Rust/SQLx-shareable), WHOLE logical operation
 * per tx, operationClass 'money' with NO idempotencyKey (facade
 * therefore never auto-retries — Prisma single-attempt parity;
 * the subscription/tenant row lock + snapshot check below is the
 * exactly-once guard, mirroring lockForPlanChange).
 *
 * This is the PlatformTx form whose absence pinned PCR apply
 * (P8-D) and quotes accept (P8-A): `changePlanRow(tx, ...)` runs
 * the entire plan change — validation, lock, trial add-on
 * selection, proration credit note, tenant + subscription switch,
 * new-plan invoice (coupon validate/discount/redemption, open
 * credit, settle), metered close-out invoice — inside the
 * CALLER's transaction, so batch C can claim + change + finalize
 * atomically. It opens no pool, holds no flag logic, and never
 * falls back to Prisma on error.
 *
 * AUDIT (D1): the main row (tenant.plan.change /
 * tenant.plan.change.scheduled) is the CALLER's facade audit
 * descriptor — pass `changePlanAuditDescriptor(result)` (or, when
 * the caller's closure already owns the descriptor, e.g. PCR
 * apply, insert one of the two rows in-tx and use the other as
 * the descriptor; email-balance top-up precedent). The secondary
 * tenant.addon.trial-selection row is inserted HERE in-tx
 * (actorType PLATFORM, actorId = actor.id ?? null, exactly the
 * Prisma AuditService.record shape) so the audit count/content
 * matches Prisma's two post-commit rows; a rollback removes it
 * with everything else (fail-closed gain over Prisma's fail-open
 * post-commit audit).
 *
 * EXTERNAL LEGS STAY OUTSIDE THE TX (skill rule): the metered
 * close-out needs PricingService.resolveForSubscription +
 * fetchPeriodUsage (HTTP to the tenant backend). The caller
 * prepares it BEFORE opening the tx and passes it in
 * (`params.closeOut`, null = prepared/none needed) together with
 * the subscription snapshot it was computed from
 * (`params.closeOutFor`); changePlanRow re-verifies that snapshot
 * against the locked row and conflicts on drift instead of
 * billing stale usage. If the locked state requires a close-out
 * but none was prepared, it fails closed (Conflict, retry) —
 * metered usage is never silently skipped. Tax settings are
 * likewise a caller snapshot (`params.tax`, SettingsService
 * .getTax() shape; Prisma read the cache in-op). Refresh push
 * stays post-commit in the service.
 *
 * Registered P9 integration: closure 'tenants.money' + purpose
 * 'tenants.money' (roles SUPERADMIN/BILLING — the change-plan
 * controller roles; operationClass 'money', context allowlist
 * ['money']) + env companions OFF
 * (PLATFORM_DRIZZLE_CLOSURE_TENANTS_MONEY). Flag OFF = Prisma
 * byte-identical; tenantsMoneyEnabled snapshot-guards
 * fail-to-Prisma. PCR apply / quotes accept reach this form via
 * the TenantsService.changePlanRow adapter (prepare leg +
 * descriptor as extra in-tx audit row + refresh afterCommit).
 * Flip gates: DEC-27 staging shadow/soak; the caller closures
 * (plan-change-requests.money / billing.money) mint their own
 * operator money contexts, so identity is proven there — no
 * silent Prisma fallback, no SYSTEM attribution on operator
 * money.
 *
 * Money (DEC-13): exact bignumber.js end-to-end. DB decimals
 * travel as ::text; proration (oldPrice x unused/total days),
 * coupon discount, line/subtotal/tax/total each round ONCE
 * HALF_UP 2dp at the persist boundary. Prisma floated
 * (Math.round(x*100)/100, offers.discountFor); divergence is
 * >2dp-intermediate only. JS numbers appear only in return/audit
 * shapes where Prisma returned Number(Decimal).
 *
 * Invoice mint replicates InvoiceService.createInvoice semantics
 * in-tx (numbering count+candidate, lines, open-credit
 * claim/split oldest-first, settle OPEN->PAID; NO paid effects —
 * createInvoice never ran them) because billing.money's
 * primitives are in-closure steps, not exports (fork risk noted
 * P8; coordinator may export a general mint later). Order is
 * Prisma's: proration credit note first (so it applies to the
 * new-plan invoice), plan invoice, then usage invoice.
 */

export const TENANTS_MONEY_CLOSURE = "tenants.money" as const;
export const TENANTS_MONEY_PURPOSE = "tenants.money" as const;

export interface TenantsMoneyDeps {
  platformDb?: PlatformDatabaseService;
  closureFlags?: ClosureFlagsService;
}

/** Flag check, fail-to-Prisma (billing.money snapshot-guard shape). */
export function tenantsMoneyEnabled(deps: TenantsMoneyDeps): boolean {
  if (!deps.platformDb || !deps.closureFlags) return false;
  const known = deps.closureFlags
    .snapshot()
    .some((state) => state.key === (TENANTS_MONEY_CLOSURE as string));
  return known && deps.closureFlags.isEnabled(TENANTS_MONEY_CLOSURE);
}

/**
 * Run one tenants money closure with its D1 audit descriptor.
 * Only call when tenantsMoneyEnabled(deps). No idempotencyKey:
 * money never auto-retries (the row lock is the guard).
 */
export function runTenantsMoney<T>(
  deps: TenantsMoneyDeps,
  actor: ChangePlanActor | undefined,
  audit: PlatformAuditDescriptor | ((result: T) => PlatformAuditDescriptor),
  fn: (tx: PlatformTx) => Promise<T>,
): Promise<T> {
  if (!actor?.id || !actor?.role) {
    throw new BadRequestException(
      "Operator identity with role is required for this write",
    );
  }
  const ctx = mintOperatorContext({
    operatorId: actor.id,
    role: actor.role as PlatformRole,
    purpose: TENANTS_MONEY_PURPOSE,
    operationClass: "money",
  });
  return deps.platformDb!.withPlatform(ctx, fn, { audit });
}

// ── contract types (batch C: PCR apply / quotes accept) ─────────────

/** Operator identity; id stamps the trial-selection audit row. */
export interface ChangePlanActor {
  id?: string | null;
  role?: string | null;
}

/** Metered close-out prepared by the caller BEFORE the tx. */
export interface ChangePlanCloseOut {
  lines: Array<{ description: string; quantity: number; unitPrice: number }>;
  total: number;
  trace: Record<string, unknown>;
}

/** Subscription snapshot a prepared close-out was computed from. */
export interface ChangePlanCloseOutSnapshot {
  subscriptionId: string;
  planVersionId: string;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
}

export interface ChangePlanRowParams {
  planVersionId: string;
  effectiveAt?: "immediate" | "next_period";
  /** Undefined = no add-on choice; defined (even []) = apply it. */
  keepAddOnIds?: string[];
  couponCode?: string;
  /** OffersService wired (service @Optional): a couponCode that
   * reaches redemption without it fails closed, as on Prisma. */
  couponsAvailable: boolean;
  /** SettingsService.getTax() snapshot taken before the tx. */
  tax: { ratePercent: number; inclusive: boolean };
  /** Prepared metered close-out; null = prepared, none needed.
   * Omitting it when the locked state needs one conflicts. */
  closeOut?: ChangePlanCloseOut | null;
  closeOutFor?: ChangePlanCloseOutSnapshot | null;
  /** Operation instant (default: now). One instant for the whole
   * op, as Prisma's single `now`. */
  now?: Date;
}

export interface ChangePlanKeptAddOn {
  id: string;
  name: string;
  price: number;
  currency: string;
}

export interface ChangePlanRowResult {
  /** Updated tenant (immediate) / current tenant (next_period),
   * exact Prisma tenant scalar shape. */
  tenant: TenantRow;
  tenantId: string;
  slug: string;
  subscriptionId: string | null;
  beforePlanVersionId: string | null;
  planVersionId: string;
  effectiveAt: "immediate" | "next_period";
  pendingPlanVersionId: string | null;
  pendingPlanEffectiveAt: Date | null;
  prorationCredit: number;
  /** InvoiceService.createInvoice merged shape, or null. */
  invoice: BillingRow | null;
  usageInvoice: BillingRow | null;
  keptAddOns: ChangePlanKeptAddOn[];
  /** Null when no add-on choice was applied. */
  droppedAddOnIds: string[] | null;
}

/** Main D1 audit descriptor for a changePlanRow result. */
export function changePlanAuditDescriptor(
  result: ChangePlanRowResult,
): PlatformAuditDescriptor {
  if (result.effectiveAt === "next_period") {
    return {
      action: "tenant.plan.change.scheduled",
      entity: "Tenant",
      entityId: result.tenantId,
      tenantId: result.tenantId,
      before: { planVersionId: result.beforePlanVersionId },
      after: {
        planVersionId: result.planVersionId,
        effectiveAt: result.pendingPlanEffectiveAt?.toISOString() ?? null,
        keptAddOnIds: result.droppedAddOnIds === null
          ? null
          : result.keptAddOns.map((a) => a.id),
        droppedAddOnIds: result.droppedAddOnIds,
      },
    };
  }
  return {
    action: "tenant.plan.change",
    entity: "Tenant",
    entityId: result.tenantId,
    tenantId: result.tenantId,
    before: { planVersionId: result.beforePlanVersionId },
    after: {
      planVersionId: result.planVersionId,
      prorationCredit: result.prorationCredit,
      invoiceId: (result.invoice?.id as string | undefined) ?? null,
      usageInvoiceId: (result.usageInvoice?.id as string | undefined) ?? null,
      keptAddOnIds: result.droppedAddOnIds === null
        ? null
        : result.keptAddOns.map((a) => a.id),
      droppedAddOnIds: result.droppedAddOnIds,
    },
  };
}

/**
 * Main audit row as an EXTRA in-tx insert, for callers whose
 * facade D1 descriptor slot already covers their own row (PCR
 * apply / quotes accept via the TenantsService adapter;
 * email-balance top-up precedent). Same content as
 * changePlanAuditDescriptor; actorType PLATFORM, actorId =
 * actor.id ?? null, ip/userAgent NULL (the caller's facade row
 * carries the context ip/userAgent). A rollback removes it with
 * the plan change — fail-closed, never post-commit best-effort.
 */
export async function insertChangePlanAudit(
  tx: PlatformTx,
  result: ChangePlanRowResult,
  actor?: ChangePlanActor,
): Promise<void> {
  const d = changePlanAuditDescriptor(result);
  await query(
    tx,
    'INSERT INTO "AuditLog" ("id", "actorType", "actorId", "tenantId", ' +
      '"action", "entity", "entityId", "before", "after", "ip", ' +
      '"userAgent") VALUES ($1, $2::"AuditActorType", $3, $4, $5, $6, ' +
      "$7, $8::jsonb, $9::jsonb, NULL, NULL) RETURNING id",
    [
      randomUUID(),
      "PLATFORM",
      actor?.id ?? null,
      d.tenantId ?? null,
      d.action,
      d.entity,
      d.entityId,
      d.before === undefined ? null : JSON.stringify(d.before),
      d.after === undefined ? null : JSON.stringify(d.after),
    ],
  );
}

// ── exact-money helpers ─────────────────────────────────────────────

const bn = (text: string): BigNumber => new BigNumber(text);
/** Exact 2dp text from a bignumber, rounded once HALF_UP. */
const text2 = (value: BigNumber): string =>
  value.decimalPlaces(2, BigNumber.ROUND_HALF_UP).toFixed(2);
const max0Text = (value: BigNumber): string =>
  text2(BigNumber.maximum(0, value));

/**
 * Proration credit text: oldPrice x unusedDays/totalDays, exact,
 * rounded once HALF_UP (Prisma: float Math.round chain).
 */
export function prorationCreditText(
  oldPriceText: string,
  unusedDays: number,
  totalDays: number,
): string {
  return text2(
    bn(oldPriceText).multipliedBy(unusedDays).dividedBy(Math.max(1, totalDays)),
  );
}

/** Exact coupon discount (offers.discountFor parity, capped). */
export function changePlanCouponDiscountText(
  coupon: { type: string; value: unknown },
  subtotalText: string,
): string {
  const subtotal = bn(subtotalText);
  const raw =
    coupon.type === "PERCENT"
      ? subtotal.multipliedBy(bn(String(coupon.value))).dividedBy(100)
      : bn(String(coupon.value));
  return text2(BigNumber.minimum(raw, subtotal));
}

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

function returning(specs: Parameters<typeof selectCols>[1]): string {
  return selectCols("", specs);
}

// ── invoice mint (InvoiceService.createInvoice shape, in-tx) ────────

async function nextInvoiceNumber(
  tx: PlatformTx,
  now: Date,
): Promise<string> {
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
  status: string;
  number: string;
}

async function invoiceBalance(
  tx: PlatformTx,
  invoiceId: string,
): Promise<BalanceText> {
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
  if (!row) throw new NotFoundException("Invoice not found");
  return {
    totalText: text2(bn(row.total)),
    paidText: text2(bn(row.paid)),
    creditText: text2(bn(row.credit)),
    remainingText: max0Text(bn(row.total).minus(row.paid).minus(row.credit)),
    status: row.status,
    number: row.number,
  };
}

async function insertCreditNote(
  tx: PlatformTx,
  data: {
    tenantId: string;
    amountText: string;
    currency: string;
    reason: string;
    appliedInvoiceId: string | null;
    now: Date;
  },
): Promise<void> {
  await query(
    tx,
    'INSERT INTO "CreditNote" ("id", "tenantId", "amount", "currency", ' +
      '"reason", "appliedInvoiceId", "createdAt") VALUES ' +
      "($1, $2, $3::numeric, $4, $5, $6, $7::timestamp) RETURNING id",
    [
      randomUUID(),
      data.tenantId,
      data.amountText,
      data.currency,
      data.reason,
      data.appliedInvoiceId,
      wallTime(data.now),
    ],
  );
}

/** InvoiceService.applyOpenCredit shape: oldest-first claim + split. */
async function applyOpenCredit(
  tx: PlatformTx,
  tenantId: string,
  invoiceId: string,
  now: Date,
): Promise<void> {
  const balance = await invoiceBalance(tx, invoiceId);
  let remaining = bn(balance.remainingText);
  if (remaining.isLessThanOrEqualTo(0)) return;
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
    } else {
      await insertCreditNote(tx, {
        tenantId,
        amountText: text2(amount.minus(remaining)),
        currency: note.currency,
        reason: `Credit remainder from invoice ${balance.number}`,
        appliedInvoiceId: null,
        now,
      });
      remaining = bn("0");
    }
  }
}

/** InvoiceService.settleInvoice shape: OPEN + remaining 0 -> PAID. */
async function settleInvoice(
  tx: PlatformTx,
  invoiceId: string,
  now: Date,
): Promise<BalanceText> {
  const balance = await invoiceBalance(tx, invoiceId);
  let status = balance.status;
  if (status === "OPEN" && bn(balance.remainingText).isLessThanOrEqualTo(0)) {
    const rows = await query(
      tx,
      'UPDATE "Invoice" SET status = $1::"InvoiceStatus", ' +
        '"paidAt" = $2::timestamp, "updatedAt" = $2::timestamp ' +
        'WHERE id = $3 AND status = $4::"InvoiceStatus" RETURNING id',
      ["PAID", wallTime(now), invoiceId, "OPEN"],
    );
    status = rows.length > 0 ? "PAID" : (await invoiceBalance(tx, invoiceId)).status;
  }
  return { ...balance, status };
}

interface MintLine {
  description: string;
  quantity: number;
  unitPriceText: string;
}

/**
 * InvoiceService.createInvoice whole shape for the two kinds
 * changePlan mints (SUBSCRIPTION plan invoice, METERED usage
 * invoice): exact lines/subtotal/discount/tax/total, numbering,
 * invoice + lines, open credit (total > 0), settle, merged
 * return. No audit row here (Prisma caller-tx form wrote none;
 * the plan-change descriptor covers the op).
 */
async function mintInvoice(
  tx: PlatformTx,
  input: {
    tenantId: string;
    subscriptionId: string | null;
    lines: MintLine[];
    kind: "SUBSCRIPTION" | "METERED";
    discountText?: string;
    metadata: Record<string, unknown>;
    periodStart: Date | null;
    periodEnd: Date | null;
    notes: string | null;
    tax: { ratePercent: number; inclusive: boolean };
    now: Date;
  },
): Promise<BillingRow> {
  if (!input.lines.length) {
    throw new BadRequestException("An invoice needs at least one line");
  }
  const lines = input.lines.map((line) => {
    const quantity = Math.max(1, Math.floor(line.quantity ?? 1));
    const unitPriceText = text2(bn(line.unitPriceText));
    if (bn(unitPriceText).isLessThan(0)) {
      throw new BadRequestException("Line prices cannot be negative");
    }
    return {
      description: line.description.trim(),
      quantity,
      unitPriceText,
      amountText: text2(bn(unitPriceText).multipliedBy(quantity)),
    };
  });
  const subtotalText = text2(
    lines.reduce((sum, line) => sum.plus(line.amountText), bn("0")),
  );
  const discountText = max0Text(bn(input.discountText ?? "0"));
  if (bn(discountText).isGreaterThan(subtotalText)) {
    throw new BadRequestException("Discount cannot exceed the subtotal");
  }
  const taxableText = max0Text(bn(subtotalText).minus(discountText));
  const rate = input.tax.ratePercent;
  if (typeof rate !== "number" || !Number.isFinite(rate)) {
    throw new BadRequestException("Tax rate must be a finite number");
  }
  const taxText = input.tax.inclusive
    ? "0.00"
    : text2(bn(taxableText).multipliedBy(bn(String(rate))).dividedBy(100));
  const totalText = text2(bn(subtotalText).minus(discountText).plus(taxText));
  if (bn(totalText).isLessThan(0)) {
    throw new BadRequestException("Invoice total cannot be negative");
  }

  const number = await nextInvoiceNumber(tx, input.now);
  const invoiceId = randomUUID();
  const dueAt = new Date(input.now.getTime() + 7 * 86_400_000);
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
      input.subscriptionId,
      number,
      "OPEN",
      subtotalText,
      discountText,
      taxText,
      totalText,
      "BDT",
      wallTime(dueAt),
      input.periodStart ? wallTime(input.periodStart) : null,
      input.periodEnd ? wallTime(input.periodEnd) : null,
      input.notes,
      input.kind,
      JSON.stringify(input.metadata),
      wallTime(input.now),
    ],
  );
  const invoice = mapRow(INVOICE_COLS, rows[0]);
  const lineRows: BillingRow[] = [];
  for (const line of lines) {
    const inserted = await query(
      tx,
      'INSERT INTO "InvoiceLine" ("id", "invoiceId", "description", ' +
        '"quantity", "unitPrice", "amount") VALUES ' +
        "($1, $2, $3, $4, $5::numeric, $6::numeric) " +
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
    await applyOpenCredit(tx, input.tenantId, invoiceId, input.now);
  }
  const settled = await settleInvoice(tx, invoiceId, input.now);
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

// ── trial add-on selection (applyTrialAddOnSelection shape) ─────────

interface TrialSelection {
  kept: ChangePlanKeptAddOn[];
  dropped: string[];
}

async function applyTrialAddOnSelectionRow(
  tx: PlatformTx,
  subscriptionId: string,
  keepAddOnIds: string[],
  now: Date,
): Promise<TrialSelection> {
  const rows = await query<{
    addOnId: string;
    confirmedAt: unknown;
    name: string;
    price: string;
    currency: string;
  }>(
    tx,
    'SELECT sa."addOnId", (sa."confirmedAt" AT TIME ZONE \'UTC\') AS "confirmedAt", ' +
      'a.name, a.price::text AS price, a.currency ' +
      'FROM "SubscriptionAddOn" sa JOIN "AddOn" a ON a.id = sa."addOnId" ' +
      'WHERE sa."subscriptionId" = $1 AND sa."trialGranted" = true ' +
      'AND sa."endedAt" IS NULL ORDER BY sa."startedAt" ASC, sa.id ASC',
    [subscriptionId],
  );
  const keep = new Set(keepAddOnIds);
  const keptRows = rows.filter((row) => keep.has(row.addOnId));
  const droppedRows = rows.filter((row) => !keep.has(row.addOnId));
  const toConfirm = keptRows.filter((row) => !row.confirmedAt);
  if (toConfirm.length > 0) {
    await query(
      tx,
      'UPDATE "SubscriptionAddOn" SET "confirmedAt" = $1::timestamp ' +
        'WHERE "subscriptionId" = $2 AND "addOnId" = ANY($3::text[]) ' +
        'AND "confirmedAt" IS NULL RETURNING id',
      [wallTime(now), subscriptionId, toConfirm.map((row) => row.addOnId)],
    );
  }
  if (droppedRows.length > 0) {
    await query(
      tx,
      'UPDATE "SubscriptionAddOn" SET "endedAt" = $1::timestamp ' +
        'WHERE "subscriptionId" = $2 AND "addOnId" = ANY($3::text[]) ' +
        'AND "endedAt" IS NULL RETURNING id',
      [wallTime(now), subscriptionId, droppedRows.map((row) => row.addOnId)],
    );
  }
  return {
    kept: keptRows.map((row) => ({
      id: row.addOnId,
      name: row.name,
      price: Number(row.price),
      currency: row.currency,
    })),
    dropped: droppedRows.map((row) => row.addOnId),
  };
}

/** Secondary audit row, in-tx (see header AUDIT). */
async function insertTrialSelectionAudit(
  tx: PlatformTx,
  tenantId: string,
  subscriptionId: string,
  selection: TrialSelection,
  actor: ChangePlanActor | undefined,
): Promise<void> {
  await query(
    tx,
    'INSERT INTO "AuditLog" ("id", "actorType", "actorId", "tenantId", ' +
      '"action", "entity", "entityId", "before", "after", "ip", ' +
      '"userAgent") VALUES ($1, $2::"AuditActorType", $3, $4, $5, $6, ' +
      "$7, NULL, $8::jsonb, NULL, NULL) RETURNING id",
    [
      randomUUID(),
      "PLATFORM",
      actor?.id ?? null,
      tenantId,
      "tenant.addon.trial-selection",
      "Subscription",
      subscriptionId,
      JSON.stringify({
        keptAddOnIds: selection.kept.map((a) => a.id),
        droppedAddOnIds: selection.dropped,
      }),
    ],
  );
}

// ── coupon validate + redeem (offers.service shape, in-tx) ──────────

async function validateCouponRow(
  tx: PlatformTx,
  code: string,
  tenantId: string,
  planId: string,
): Promise<{ id: string; type: string; value: unknown }> {
  const normalized = code.trim().toUpperCase();
  if (!normalized) throw new BadRequestException("Coupon code is required");
  // allowExpired: filed at checkout, honoured at redemption even
  // if it expired while the request waited (Prisma parity).
  const { coupon, alreadyRedeemed } = await couponValidationRows(
    tx,
    normalized,
    tenantId,
  );
  if (!coupon) throw new NotFoundException("Coupon code not found");
  if (!coupon.isActive) {
    throw new BadRequestException("This coupon is not active");
  }
  if (
    coupon.maxRedemptions !== null &&
    coupon.maxRedemptions !== undefined &&
    Number(coupon.redeemedCount) >= Number(coupon.maxRedemptions)
  ) {
    throw new BadRequestException(
      "This coupon has reached its redemption limit",
    );
  }
  const planIds = (coupon.planIds as string[] | null) ?? [];
  if (planIds.length > 0 && !planIds.includes(planId)) {
    throw new BadRequestException("This coupon does not apply to this plan");
  }
  if (alreadyRedeemed) {
    throw new ConflictException("This tenant has already redeemed this coupon");
  }
  return {
    id: String(coupon.id),
    type: String(coupon.type),
    // COUPON_COLS maps value to Prisma.Decimal; String() is exact.
    value: String(coupon.value),
  };
}

async function recordRedemptionRow(
  tx: PlatformTx,
  couponId: string,
  tenantId: string,
  invoiceId: string,
  now: Date,
): Promise<void> {
  await query(
    tx,
    'INSERT INTO "CouponRedemption" ("id", "couponId", "tenantId", ' +
      '"invoiceId", "createdAt") VALUES ($1, $2, $3, $4, ' +
      "$5::timestamp) RETURNING id",
    [randomUUID(), couponId, tenantId, invoiceId, wallTime(now)],
  );
  await query(
    tx,
    'UPDATE "Coupon" SET "redeemedCount" = "redeemedCount" + 1, ' +
      '"updatedAt" = $1::timestamp WHERE id = $2 RETURNING id',
    [wallTime(now), couponId],
  );
}

// ── changePlan whole-op ─────────────────────────────────────────────

interface SubscriptionSnapshot {
  id: string;
  planVersionId: string;
  status: string;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  oldPriceText: string;
  oldCurrency: string;
  oldPlanName: string;
  oldPricing: unknown;
}

async function readSubscription(
  tx: PlatformTx,
  tenantId: string,
): Promise<SubscriptionSnapshot | null> {
  const rows = await query<Record<string, unknown>>(
    tx,
    'SELECT s.id, s."planVersionId", s.status::text AS status, ' +
      '(s."currentPeriodStart" AT TIME ZONE \'UTC\') AS "currentPeriodStart", ' +
      '(s."currentPeriodEnd" AT TIME ZONE \'UTC\') AS "currentPeriodEnd", ' +
      'pv.price::text AS "oldPrice", pv.currency AS "oldCurrency", ' +
      'pv.pricing AS "oldPricing", p.name AS "oldPlanName" ' +
      'FROM "Subscription" s ' +
      'JOIN "PlanVersion" pv ON pv.id = s."planVersionId" ' +
      'JOIN "Plan" p ON p.id = pv."planId" ' +
      'WHERE s."tenantId" = $1 LIMIT 1',
    [tenantId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    planVersionId: String(row.planVersionId),
    status: String(row.status),
    currentPeriodStart: toDate(row.currentPeriodStart),
    currentPeriodEnd: toDate(row.currentPeriodEnd),
    oldPriceText: String(row.oldPrice),
    oldCurrency: String(row.oldCurrency),
    oldPlanName: String(row.oldPlanName),
    oldPricing: row.oldPricing,
  };
}

/**
 * TenantsService.changePlan whole-op on the caller's PlatformTx.
 * Validation order/messages, branch semantics and return shapes
 * mirror the Prisma path exactly (see header for the close-out
 * preparation contract and the exact-money divergences).
 */
export async function changePlanRow(
  tx: PlatformTx,
  tenantId: string,
  params: ChangePlanRowParams,
  actor?: ChangePlanActor,
): Promise<ChangePlanRowResult> {
  const now = params.now ?? new Date();
  const effectiveAt = params.effectiveAt ?? "immediate";

  const tenantRows = await query(
    tx,
    `SELECT ${TENANT_COLUMNS} FROM "Tenant" AS t WHERE t.id = $1 LIMIT 1`,
    [tenantId],
  );
  if (tenantRows.length === 0) throw new NotFoundException("Tenant not found");
  const tenant = mapTenant(tenantRows[0]);

  const versionRows = await query<Record<string, unknown>>(
    tx,
    'SELECT pv.id, pv."planId", pv.price::text AS price, pv.currency, ' +
      'pv.interval::text AS interval, pv."intervalDays", pv.features, ' +
      'pv.limits, (pv."archivedAt" AT TIME ZONE \'UTC\') AS "archivedAt", ' +
      'p.name AS "planName" FROM "PlanVersion" pv ' +
      'JOIN "Plan" p ON p.id = pv."planId" WHERE pv.id = $1 LIMIT 1',
    [params.planVersionId],
  );
  const planVersion = versionRows[0];
  if (!planVersion) throw new NotFoundException("Plan version not found");
  if (planVersion.archivedAt) {
    throw new BadRequestException("This plan version is archived");
  }

  const subscription = await readSubscription(tx, tenantId);

  if (effectiveAt === "next_period" && params.couponCode) {
    throw new BadRequestException(
      "A coupon plan change must apply immediately, not next period",
    );
  }
  if (effectiveAt === "next_period") {
    if (!subscription) {
      throw new BadRequestException(
        "This tenant has no subscription to schedule a plan change for",
      );
    }
    if (subscription.status === "CANCELLED") {
      throw new BadRequestException("This subscription is cancelled");
    }
  }

  // Money-integrity lock + snapshot verify (lockForPlanChange
  // parity): concurrent plan changes serialise on the row lock;
  // the loser re-reads a changed snapshot and conflicts instead
  // of issuing a second proration credit + invoice.
  if (subscription) {
    await query(tx, 'SELECT id FROM "Subscription" WHERE id = $1 FOR UPDATE', [
      subscription.id,
    ]);
    const fresh = await readSubscription(tx, tenantId);
    if (
      !fresh ||
      fresh.id !== subscription.id ||
      fresh.planVersionId !== subscription.planVersionId ||
      fresh.status !== subscription.status ||
      fresh.currentPeriodStart.getTime() !==
        subscription.currentPeriodStart.getTime() ||
      fresh.currentPeriodEnd.getTime() !==
        subscription.currentPeriodEnd.getTime()
    ) {
      throw new ConflictException(
        "Subscription changed while the plan change was being prepared — please retry",
      );
    }
  } else {
    await query(tx, 'SELECT id FROM "Tenant" WHERE id = $1 FOR UPDATE', [
      tenantId,
    ]);
    const freshRows = await query<{ planVersionId: string | null }>(
      tx,
      'SELECT "planVersionId" FROM "Tenant" WHERE id = $1 LIMIT 1',
      [tenantId],
    );
    if (
      freshRows.length === 0 ||
      (freshRows[0].planVersionId ?? null) !== (tenant.planVersionId ?? null)
    ) {
      throw new ConflictException(
        "Tenant changed while the plan change was being prepared — please retry",
      );
    }
  }

  const base: Omit<
    ChangePlanRowResult,
    "tenant" | "invoice" | "usageInvoice" | "keptAddOns" | "droppedAddOnIds"
  > = {
    tenantId,
    slug: tenant.slug,
    subscriptionId: subscription?.id ?? null,
    beforePlanVersionId: tenant.planVersionId ?? null,
    planVersionId: String(planVersion.id),
    effectiveAt,
    pendingPlanVersionId: null,
    pendingPlanEffectiveAt: null,
    prorationCredit: 0,
  };

  if (effectiveAt === "next_period" && subscription) {
    await query(
      tx,
      'UPDATE "Subscription" SET "pendingPlanVersionId" = $1, ' +
        '"pendingPlanEffectiveAt" = $2::timestamp, ' +
        '"updatedAt" = $3::timestamp WHERE id = $4 RETURNING id',
      [
        planVersion.id,
        wallTime(subscription.currentPeriodEnd),
        wallTime(now),
        subscription.id,
      ],
    );
    const selection =
      params.keepAddOnIds !== undefined
        ? await applyTrialAddOnSelectionRow(
            tx,
            subscription.id,
            params.keepAddOnIds,
            now,
          )
        : null;
    if (selection) {
      await insertTrialSelectionAudit(
        tx,
        tenantId,
        subscription.id,
        selection,
        actor,
      );
    }
    return {
      ...base,
      tenant,
      pendingPlanVersionId: String(planVersion.id),
      pendingPlanEffectiveAt: subscription.currentPeriodEnd,
      invoice: null,
      usageInvoice: null,
      keptAddOns: selection?.kept ?? [],
      droppedAddOnIds: selection?.dropped ?? null,
    };
  }

  // Immediate change. Metered close-out gate: prepared outside
  // the tx, verified against the locked snapshot here.
  const closeOutRequired = !!(
    subscription &&
    parsePricingDocument(subscription.oldPricing).metering &&
    subscription.status !== "TRIAL" &&
    subscription.currentPeriodEnd > now
  );
  let closeOut: ChangePlanCloseOut | null = null;
  if (closeOutRequired && subscription) {
    if (params.closeOut === undefined) {
      throw new ConflictException(
        "Metered close-out must be prepared before the plan-change transaction — please retry",
      );
    }
    const snap = params.closeOutFor;
    if (
      params.closeOut &&
      (!snap ||
        snap.subscriptionId !== subscription.id ||
        snap.planVersionId !== subscription.planVersionId ||
        snap.currentPeriodStart.getTime() !==
          subscription.currentPeriodStart.getTime() ||
        snap.currentPeriodEnd.getTime() !==
          subscription.currentPeriodEnd.getTime())
    ) {
      throw new ConflictException(
        "Subscription changed while the plan change was being prepared — please retry",
      );
    }
    closeOut = params.closeOut;
  }

  const trialSelection =
    params.keepAddOnIds !== undefined && subscription
      ? await applyTrialAddOnSelectionRow(
          tx,
          subscription.id,
          params.keepAddOnIds,
          now,
        )
      : null;

  let prorationCreditTextValue = "0.00";
  if (
    subscription &&
    subscription.status !== "TRIAL" &&
    bn(subscription.oldPriceText).isGreaterThan(0) &&
    subscription.currentPeriodEnd > now
  ) {
    const totalDays = Math.max(
      1,
      wholeDaysBetween(
        subscription.currentPeriodStart,
        subscription.currentPeriodEnd,
      ),
    );
    const unusedDays = wholeDaysBetween(now, subscription.currentPeriodEnd);
    prorationCreditTextValue = prorationCreditText(
      subscription.oldPriceText,
      unusedDays,
      totalDays,
    );
    if (bn(prorationCreditTextValue).isGreaterThan(0)) {
      await insertCreditNote(tx, {
        tenantId,
        amountText: prorationCreditTextValue,
        currency: subscription.oldCurrency,
        reason:
          `Proration credit — plan change from ${subscription.oldPlanName} ` +
          `to ${String(planVersion.planName)}`,
        appliedInvoiceId: null,
        now,
      });
    }
  }

  const updatedRows = await query(
    tx,
    `UPDATE "Tenant" AS t SET "planVersionId" = $1, ` +
      `"updatedAt" = $2::timestamp WHERE t.id = $3 ` +
      `RETURNING ${TENANT_COLUMNS}`,
    [planVersion.id, wallTime(now), tenantId],
  );
  const updated = mapTenant(updatedRows[0]);

  let invoice: BillingRow | null = null;
  if (subscription) {
    const snapshot = {
      features: planVersion.features,
      limits: planVersion.limits,
      changedAt: now.toISOString(),
    };
    if (subscription.status === "TRIAL") {
      // Trial: switch the version, keep the trial dates, no money.
      await query(
        tx,
        'UPDATE "Subscription" SET "planVersionId" = $1, ' +
          '"pendingPlanVersionId" = NULL, "pendingPlanEffectiveAt" = NULL, ' +
          '"entitlementsSnapshot" = $2::jsonb, "updatedAt" = $3::timestamp ' +
          "WHERE id = $4 RETURNING id",
        [
          planVersion.id,
          JSON.stringify(snapshot),
          wallTime(now),
          subscription.id,
        ],
      );
    } else {
      const periodStart = now;
      const periodEnd = addInterval(
        periodStart,
        planVersion.interval as BillingIntervalValue,
        (planVersion.intervalDays as number | null) ?? null,
      );
      await query(
        tx,
        'UPDATE "Subscription" SET "planVersionId" = $1, ' +
          '"pendingPlanVersionId" = NULL, "pendingPlanEffectiveAt" = NULL, ' +
          '"currentPeriodStart" = $2::timestamp, ' +
          '"currentPeriodEnd" = $3::timestamp, ' +
          '"entitlementsSnapshot" = $4::jsonb, "updatedAt" = $5::timestamp ' +
          "WHERE id = $6 RETURNING id",
        [
          planVersion.id,
          wallTime(periodStart),
          wallTime(periodEnd),
          JSON.stringify(snapshot),
          wallTime(now),
          subscription.id,
        ],
      );
      const lines: MintLine[] = [];
      if (bn(String(planVersion.price)).isGreaterThan(0)) {
        lines.push({
          description: `${String(planVersion.planName)} subscription — plan change`,
          quantity: 1,
          unitPriceText: String(planVersion.price),
        });
      }
      for (const addOn of trialSelection?.kept ?? []) {
        if (addOn.price > 0) {
          lines.push({
            description: `${addOn.name} add-on — monthly`,
            quantity: 1,
            unitPriceText: moneyText(addOn.price),
          });
        }
      }
      if (lines.length > 0) {
        let discountText = "0.00";
        let couponId: string | null = null;
        if (params.couponCode) {
          if (!params.couponsAvailable) {
            throw new BadRequestException(
              "Coupons are not available right now",
            );
          }
          const coupon = await validateCouponRow(
            tx,
            params.couponCode,
            tenantId,
            String(planVersion.planId),
          );
          couponId = coupon.id;
          const subtotalText = text2(
            lines.reduce(
              (sum, line) =>
                sum.plus(
                  bn(text2(bn(line.unitPriceText))).multipliedBy(
                    Math.max(1, Math.floor(line.quantity ?? 1)),
                  ),
                ),
              bn("0"),
            ),
          );
          discountText = changePlanCouponDiscountText(coupon, subtotalText);
        }
        invoice = await mintInvoice(tx, {
          tenantId,
          subscriptionId: subscription.id,
          lines,
          kind: "SUBSCRIPTION",
          discountText: bn(discountText).isGreaterThan(0)
            ? discountText
            : undefined,
          metadata: params.couponCode
            ? { couponCode: params.couponCode.trim().toUpperCase() }
            : {},
          periodStart,
          periodEnd,
          notes: null,
          tax: params.tax,
          now,
        });
        if (couponId) {
          await recordRedemptionRow(
            tx,
            couponId,
            tenantId,
            String(invoice.id),
            now,
          );
        }
      }
    }
  }

  // Usage invoice stands alone (METERED, no subscriptionId):
  // paying it must not move the new period or clear PAST_DUE.
  let usageInvoice: BillingRow | null = null;
  if (closeOut && subscription) {
    usageInvoice = await mintInvoice(tx, {
      tenantId,
      subscriptionId: null,
      lines: closeOut.lines.map((line) => ({
        description: line.description,
        quantity: line.quantity,
        unitPriceText: moneyText(line.unitPrice),
      })),
      kind: "METERED",
      metadata: closeOut.trace,
      periodStart: subscription.currentPeriodStart,
      periodEnd: now,
      notes:
        `Metered close-out — plan change from ${subscription.oldPlanName} ` +
        `to ${String(planVersion.planName)}`,
      tax: params.tax,
      now,
    });
  }

  if (trialSelection && subscription) {
    await insertTrialSelectionAudit(
      tx,
      tenantId,
      subscription.id,
      trialSelection,
      actor,
    );
  }

  return {
    ...base,
    tenant: updated,
    prorationCredit: Number(prorationCreditTextValue),
    invoice,
    usageInvoice,
    keptAddOns: trialSelection?.kept ?? [],
    droppedAddOnIds: trialSelection?.dropped ?? null,
  };
}
