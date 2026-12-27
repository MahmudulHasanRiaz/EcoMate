import { humanizeKey, isUuid, shortId } from './lane-a-guards';

/**
 * Billing-jobs safety + human labels (console cycle-11).
 * Manual job runs were destructive one-clicks with raw slugs;
 * runs now need a typed confirmation and a SUPERADMIN role
 * (server enforces the same gate for tenant-purge / run-all).
 */

export const RUN_ALL_PHRASE = 'RUN ALL';

/** Only SUPERADMIN may run jobs from the console (absent = hidden). */
export function canRunBillingJobs(role: string | null | undefined): boolean {
  return role === 'SUPERADMIN';
}

/** Phrase the operator must type to run one job / all jobs. */
export function jobConfirmPhrase(name: string | null): string {
  return name === null ? RUN_ALL_PHRASE : name;
}

const JOB_LABELS: Record<string, string> = {
  'billing-jobs': 'Billing lifecycle',
  'tenant-purge': 'Tenant purge',
  'usage-refresh': 'Usage refresh',
  'usage-rollup': 'Usage rollup',
  'invoice-overdue': 'Overdue invoices',
  'trial-expiry': 'Trial expiry',
  'subscription-renewal': 'Subscription renewal',
  dunning: 'Dunning',
  'tls-health': 'TLS health',
  'job-watcher': 'Job watcher',
  'provisioning-sweep': 'Provisioning sweep',
  'custom-domain-poll': 'Custom-domain poll',
  'ad-dispatch': 'Ad dispatch',
};

export function jobLabel(name: string): string {
  if (JOB_LABELS[name]) return JOB_LABELS[name];
  const label = humanizeKey(name.replace(/-/g, '_'), 'Job');
  return label.charAt(0) + label.slice(1).toLowerCase();
}

/** Schedule cell: interval when known, else nothing to show. */
export function jobScheduleLabel(intervalMs?: number | null): string | null {
  if (!intervalMs || !Number.isFinite(intervalMs) || intervalMs <= 0) {
    return null;
  }
  const minutes = Math.round(intervalMs / 60_000);
  if (minutes < 60) return `Every ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Every ${hours} h`;
  return `Every ${Math.round(hours / 24)} d`;
}

export interface JobRunResult {
  counts: Record<string, number>;
  note: string | null;
  errors: string[];
}

/**
 * Normalise a job-run response: Rust returns
 * `{name, result: {…counts, note, mutated}}`, the legacy shape was
 * `{counts, errors}`. The old UI read only the legacy shape, so a
 * finished run reported nothing.
 */
export function normalizeJobRunResult(payload: unknown): JobRunResult {
  const root =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>)
      : {};
  const result =
    root.result && typeof root.result === 'object'
      ? (root.result as Record<string, unknown>)
      : root;
  const counts: Record<string, number> = {};
  const rawCounts =
    result.counts && typeof result.counts === 'object'
      ? (result.counts as Record<string, unknown>)
      : result;
  for (const [key, value] of Object.entries(rawCounts)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      counts[key] = value;
    }
  }
  const errors = Array.isArray(result.errors)
    ? result.errors.filter((e): e is string => typeof e === 'string')
    : [];
  return {
    counts,
    note: typeof result.note === 'string' ? result.note : null,
    errors,
  };
}

/** "Overdue invoices 3 · Past due tenants 1" from raw count keys. */
export function jobCountsLabel(counts: Record<string, number>): string {
  return Object.entries(counts)
    .map(([key, value]) => `${humanizeKey(key, key)} ${value}`)
    .join(' · ');
}

/** Payments "Recorded by": never a raw UUID. */
export function recordedByLabel(value?: string | null): string {
  const raw = (value ?? '').trim();
  if (!raw || raw.toLowerCase() === 'system') return 'System';
  if (isUuid(raw)) return `Operator · ${shortId(raw)}`;
  return raw;
}

const METHOD_TYPE_LABELS: Record<string, string> = {
  BKASH: 'bKash',
  NAGAD: 'Nagad',
  ROCKET: 'Rocket',
  BANK: 'Bank',
  MANUAL: 'Manual',
  SSLCOMMERZ: 'SSLCommerz',
  COD: 'Cash on delivery',
};

export function paymentMethodTypeLabel(type?: string | null): string {
  const raw = (type ?? '').trim();
  if (!raw) return '—';
  return METHOD_TYPE_LABELS[raw.toUpperCase()] ?? humanizeKey(raw, raw);
}
