/** Billing page domain logic: invoice state, credit bounds, jobs guard. */

export interface InvoiceLike {
  status: string;
  total: string | number;
  paidAmount?: number | null;
  creditAmount?: number | null;
  remaining?: number | null;
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Balance never negative (over-credit legacy rows showed ৳-0). */
export function invoiceBalance(inv: InvoiceLike): number {
  if (inv.remaining != null && Number.isFinite(Number(inv.remaining)))
    return Math.max(0, Number(inv.remaining));
  return Math.max(0, num(inv.total) - num(inv.paidAmount) - num(inv.creditAmount));
}

/** Fully credited (credit covers total, no cash paid) reads Credited, not Paid. */
export function invoiceDisplayStatus(inv: InvoiceLike): string {
  const status = inv.status.toUpperCase();
  const total = num(inv.total);
  if (
    total > 0 &&
    num(inv.creditAmount) >= total - 0.005 &&
    num(inv.paidAmount) <= 0.005 &&
    status !== 'VOID' &&
    status !== 'DRAFT'
  )
    return 'CREDITED';
  return status;
}

export function canVoidInvoice(inv: InvoiceLike): boolean {
  return ['OPEN', 'OVERDUE', 'UNPAID', 'PARTIALLY_PAID'].includes(
    inv.status.toUpperCase(),
  );
}
export function canDeleteDraftInvoice(inv: InvoiceLike): boolean {
  return inv.status.toUpperCase() === 'DRAFT';
}
export function canRecordPayment(inv: InvoiceLike): boolean {
  return canVoidInvoice(inv) && invoiceBalance(inv) > 0;
}

/** Client-side over-credit reject; returns inline message or null. */
export function creditNoteError(inv: InvoiceLike, amountRaw: string, reason: string): string | null {
  const amount = Number(amountRaw);
  if (!Number.isFinite(amount) || amount <= 0)
    return 'Enter a credit amount greater than zero.';
  const balance = invoiceBalance(inv);
  if (amount > balance + 0.005)
    return `Credit cannot exceed the remaining balance (${balance.toFixed(2)}).`;
  if (reason.trim().length < 3) return 'Enter a credit note reason.';
  return null;
}

export function couponValueError(type: 'PERCENT' | 'FIXED', valueRaw: string): string | null {
  const value = Number(valueRaw);
  if (!Number.isFinite(value) || value <= 0)
    return 'Coupon value must be greater than zero.';
  if (type === 'PERCENT' && value > 100)
    return 'Percent coupon cannot exceed 100%.';
  return null;
}

export interface JobRow {
  name: string;
  lastRunAt: string | null;
  counts: Record<string, number>;
  errors: string[];
  lastError: string | null;
}
export interface JobHistoryRow {
  job: string;
  ranAt: string | null;
  counts: Record<string, number>;
  errors: string[];
  status?: string;
}

function countsOf(v: unknown): Record<string, number> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const n = Number(val);
    if (Number.isFinite(n)) out[k] = n;
  }
  return out;
}
function stringsOf(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : [];
}

/** Guard: /jobs may return {jobs:{...}}, bare array, or rows missing counts — never .map crash. */
export function normalizeJobs(payload: unknown): { jobs: JobRow[]; history: JobHistoryRow[] } {
  const root =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const rawJobs: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray(root.jobs)
      ? root.jobs
      : root.jobs && typeof root.jobs === 'object'
        ? Object.entries(root.jobs as Record<string, unknown>).map(([name, v]) => ({
            name,
            ...(v && typeof v === 'object' ? (v as object) : {}),
          }))
        : [];
  const jobs: JobRow[] = rawJobs
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .map((r) => {
      const last =
        r.lastResult && typeof r.lastResult === 'object'
          ? (r.lastResult as Record<string, unknown>)
          : null;
      return {
        name: String(r.name ?? last?.job ?? 'job'),
        lastRunAt:
          typeof r.lastRunAt === 'string'
            ? r.lastRunAt
            : typeof last?.ranAt === 'string'
              ? last.ranAt
              : null,
        counts: countsOf(last?.counts ?? r.counts),
        errors: stringsOf(last?.errors ?? r.errors),
        lastError: typeof r.lastError === 'string' ? r.lastError : null,
      };
    });
  const rawHistory: unknown[] = Array.isArray(root.history) ? root.history : [];
  const history: JobHistoryRow[] = rawHistory
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .map((r) => ({
      job: String(r.job ?? r.name ?? 'job'),
      ranAt:
        typeof r.ranAt === 'string'
          ? r.ranAt
          : typeof r.lastRunAt === 'string'
            ? r.lastRunAt
            : typeof r.createdAt === 'string'
              ? r.createdAt
              : null,
      counts: countsOf(r.counts ?? (r.lastResult as Record<string, unknown> | undefined)?.counts),
      errors: stringsOf(r.errors),
      status: typeof r.status === 'string' ? r.status : undefined,
    }));
  return { jobs, history };
}

/** Plain operator message; internal jargon / endpoint / raw JS never shown. */
export function plainActionError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  if (
    /not yet ported|rust|synchronous|provisioning leg|ownerPassword|Cannot read propert|undefined is not|\/api\/|stack/i.test(raw)
  )
    return fallback;
  if (/404|not found/i.test(raw)) return fallback;
  return raw.trim() ? raw : fallback;
}

/** Synthetic/test plans hidden from pickers (shared rule with plans page). */
export function isSyntheticPlan(plan: { name?: string; slug?: string; isActive?: boolean }): boolean {
  if (plan.isActive === false) return true;
  return /\b(test|synthetic|demo|sample|seed|canary)\b/i.test(
    `${plan.name ?? ''} ${plan.slug ?? ''}`,
  );
}
