/**
 * Trusted-tenant postpaid deposit — pure helpers for the tenant-detail
 * card (pages/tenant-trusted-postpaid.tsx). Kept in lib/ so the rules
 * are unit-testable under the console's node vitest setup (no component
 * rendering pattern exists in platform-admin).
 *
 * API contract (platform-api, billing enforcement):
 *   GET  /billing/enforcement/trusted-postpaid/:tenantId -> status
 *   POST /billing/enforcement/trusted-postpaid/enable
 *        { tenantId, initialDeposit, reason? } -> status + invoice|null
 *   POST /billing/enforcement/trusted-postpaid/disable
 *        { tenantId } -> status
 * Writes are SUPERADMIN/BILLING only; everyone else reads status only.
 */

export interface TrustedPostpaidStatus {
  enabled: boolean;
  depositHeld: number;
  peakMonthly: number;
  requiredDeposit: number;
  unpaidDepositDue: number;
  currency: 'BDT';
  reason: string | null;
  grantedAt: string | null;
}

export interface TrustedPostpaidInvoice {
  id: string;
  number: string;
  total: number;
  status: string;
}

export interface TrustedPostpaidEnableResult {
  status: TrustedPostpaidStatus | null;
  invoice: TrustedPostpaidInvoice | null;
}

/** Only SUPERADMIN/BILLING may enable, raise or disable (mirrors API). */
export function canWriteTrustedPostpaid(
  role: string | null | undefined,
): boolean {
  return role === 'SUPERADMIN' || role === 'BILLING';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asMoney(value: unknown): number {
  const amount = Number(value ?? 0);
  return Number.isFinite(amount) ? amount : 0;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * Normalise a status payload. Accepts the flat status object and a
 * `{ status: {...} }` envelope, so the card survives either shape the
 * enable/disable endpoints return. Returns null when the payload does
 * not carry a recognisable status (caller then reloads via GET).
 */
export function normalizeTrustedPostpaidStatus(
  value: unknown,
): TrustedPostpaidStatus | null {
  const outer = asRecord(value);
  if (!outer) return null;
  const nested = asRecord(outer.status);
  const source =
    nested && typeof nested.enabled === 'boolean' ? nested : outer;
  if (typeof source.enabled !== 'boolean') return null;
  return {
    enabled: source.enabled,
    depositHeld: asMoney(source.depositHeld),
    peakMonthly: asMoney(source.peakMonthly),
    requiredDeposit: asMoney(source.requiredDeposit),
    unpaidDepositDue: asMoney(source.unpaidDepositDue),
    currency: 'BDT',
    reason: asNullableString(source.reason),
    grantedAt: asNullableString(source.grantedAt),
  };
}

export function normalizeTrustedPostpaidInvoice(
  value: unknown,
): TrustedPostpaidInvoice | null {
  const record = asRecord(value);
  if (!record) return null;
  const number = asNullableString(record.number);
  if (!number) return null;
  return {
    id: typeof record.id === 'string' ? record.id : '',
    number,
    total: asMoney(record.total),
    status: typeof record.status === 'string' ? record.status : '',
  };
}

/** Enable/raise response: status fields (flat or nested) + invoice|null. */
export function normalizeTrustedPostpaidEnableResult(
  value: unknown,
): TrustedPostpaidEnableResult {
  const record = asRecord(value);
  return {
    status: normalizeTrustedPostpaidStatus(value),
    invoice: record ? normalizeTrustedPostpaidInvoice(record.invoice) : null,
  };
}

/**
 * Validate the deposit amount typed by the operator. When already
 * enabled the same field raises the required deposit, so the new
 * amount must exceed the current required deposit. Returns an error
 * message, or null when the amount is acceptable.
 */
export function depositAmountError(
  input: string,
  current: TrustedPostpaidStatus | null,
): string | null {
  const amount = Number(input);
  if (!input.trim() || !Number.isFinite(amount) || amount <= 0) {
    return 'Enter a deposit amount greater than 0.';
  }
  if (current?.enabled && amount <= current.requiredDeposit) {
    return 'Enter an amount above the current required deposit to raise it.';
  }
  return null;
}

/** Success notice after enable/raise, naming the deposit invoice. */
export function trustedPostpaidEnableNotice(
  invoice: TrustedPostpaidInvoice | null,
  wasEnabled: boolean,
): string {
  if (invoice) {
    return `Deposit invoice ${invoice.number} created — tenant pays it to activate held deposit.`;
  }
  return wasEnabled
    ? 'Required deposit updated.'
    : 'Trusted postpaid enabled.';
}
