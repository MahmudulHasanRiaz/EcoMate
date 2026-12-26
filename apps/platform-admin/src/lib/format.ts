/**
 * Status-pill tones — ONE semantic mapping for the whole console
 * (StackMate colour round, 2026-11-18: StackMate's failure was a single
 * grey pill for Unpaid, Partially paid and Awaiting payment, so those
 * states were indistinguishable at a glance. This mapping makes them
 * visibly different, and every page renders statuses through StatusBadge,
 * so it holds on dashboards, tables, detail pages and search results
 * alike).
 *
 * - 'accent' (landing indigo): positive, resolved-good states.
 * - 'info' (existing --em-info sky tokens): in-progress / live-but-
 *   temporary states — provisioning, running, trial, lead pipeline.
 * - 'warning' (existing --em-warning amber tokens): needs attention
 *   soon — pending, awaiting, open invoices, expiring soon.
 * - 'danger' (existing --em-danger rose tokens): bad or terminal states
 *   needing action now — past due, suspended, failed, expired.
 * - 'neutral' (grey): inert states — draft, void, disabled, inactive,
 *   deleted, closed, new, never — and anything unknown.
 *
 * No new hues: every tone reuses a token from tokens.css. Success green
 * (#10b981) stays out of pills — it survives in toasts, notices and
 * usage bars only — so 'accent' is the single positive pill tone.
 * Defensive entries (UNPAID, OVERDUE, REVOKED, LIVE, COMPLETED,
 * AWAITING, PARTIALLY_PAID) cover statuses the API does not emit yet
 * but the billing domain will (pricing, payment states).
 */
const ACCENT_STATUSES = new Set([
  'ACTIVE',
  'PAID',
  'APPROVED',
  'APPLIED',
  'WON',
  'VERIFIED',
  'USED',
  'OK',
  'ENABLED',
  'SUCCEEDED',
  'LIVE',
  'COMPLETED',
  // Blog (lowercase API statuses): published is live = positive.
  'published',
]);

const INFO_STATUSES = new Set([
  'PROVISIONING',
  'RUNNING',
  'TRIAL',
  'CONTACTED',
  'QUALIFIED',
  'DEMO_SCHEDULED',
  // Blog: scheduled is in-progress (goes live at publishedAt).
  'scheduled',
]);

const WARNING_STATUSES = new Set([
  'PENDING',
  'PENDING_EMAIL',
  'PENDING_VERIFICATION',
  'OPEN',
  'EXPIRING_SOON',
  'AWAITING',
  'AWAITING_PAYMENT',
  'PARTIALLY_PAID',
  'PARTIAL',
  // External-store binding (Phase 9): disconnected keeps the binding
  // for reconnect — degraded, not failed.
  'DISCONNECTED',
]);

const DANGER_STATUSES = new Set([
  'PAST_DUE',
  'SUSPENDED',
  'CANCELLED',
  'EXPIRED',
  'FAILED',
  'ERROR',
  'REJECTED',
  'UNCOLLECTIBLE',
  'UNPAID',
  'OVERDUE',
  'REVOKED',
  'UNREACHABLE',
  // External-store binding (Phase 9): blocked must not resolve.
  'BLOCKED',
]);

export function statusTone(status: string): string {
  if (ACCENT_STATUSES.has(status)) return 'accent';
  if (INFO_STATUSES.has(status)) return 'info';
  if (WARNING_STATUSES.has(status)) return 'warning';
  if (DANGER_STATUSES.has(status)) return 'danger';
  return 'neutral';
}


/* ------------------------------------------------------------------ */
/* Locale-aware formatting (console audit 2026-12-27): ONE numeral     */
/* system per language. English keeps Latin digits with BD lakh        */
/* grouping; Bangla renders Bengali digits + Bengali month names via   */
/* Intl 'bn-BD' — never a Latin/Bengali mix in the same row. The       */
/* language provider (lib/i18n.tsx) sets the module locale; every      */
/* formatter also accepts an explicit locale override for tests.      */
/* ------------------------------------------------------------------ */
export type FormatLocale = 'en' | 'bn';

let formatLocale: FormatLocale = 'en';

export function setFormatLocale(locale: FormatLocale): void {
  formatLocale = locale;
}
export function getFormatLocale(): FormatLocale {
  return formatLocale;
}
function intlLocale(locale?: FormatLocale): string {
  return (locale ?? formatLocale) === 'bn' ? 'bn-BD' : 'en-BD';
}
function dateLocale(locale?: FormatLocale): string {
  return (locale ?? formatLocale) === 'bn' ? 'bn-BD' : 'en-GB';
}

const ACRONYMS = new Set(['SMS', 'API', 'TLS', 'URL', 'ID', 'IP', 'DNS', 'SSL', 'MFA', 'OTP', 'PDF', 'CSV', 'MB', 'GB']);

/** Human label for a machine key: snake/kebab/camelCase → words,
 *  acronyms kept ("sms_balance" → "SMS balance", "pastDue" → "Past due").
 *  Raw keys/UUIDs never reach the surface through this. */
export function humanizeKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_-]+/)
    .filter(Boolean)
    .map((w) => (ACRONYMS.has(w.toUpperCase()) ? w.toUpperCase() : w.toLowerCase()));
  if (words.length === 0) return key;
  const first = words[0];
  words[0] = ACRONYMS.has(first) ? first : first.charAt(0).toUpperCase() + first.slice(1);
  return words.join(' ');
}

export function formatStatus(status: string): string {
  return humanizeKey(status)
    .split(' ')
    .map((part) => (ACRONYMS.has(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

export function formatDate(value?: string | null, locale?: FormatLocale): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(dateLocale(locale), {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date);
}

export function formatDateTime(value?: string | null, locale?: FormatLocale): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(dateLocale(locale), {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export function formatCount(
  value?: string | number | null,
  locale?: FormatLocale,
): string {
  const amount = Number(value ?? 0);
  if (!Number.isFinite(amount)) return '—';
  // -0 is 0 (audit: "৳-0" / "-0" counts).
  return new Intl.NumberFormat(intlLocale(locale)).format(amount === 0 ? 0 : amount);
}

/** "0 emails" — count and unit always separated (audit: "0emails",
 *  "0SMS·৳0" concatenations). Pass the already-localised unit label. */
export function formatCountLabel(
  value: string | number | null | undefined,
  label: string,
  locale?: FormatLocale,
): string {
  return `${formatCount(value, locale)} ${label}`;
}

export function formatPercent(
  value?: string | number | null,
  locale?: FormatLocale,
): string {
  const amount = Number(value ?? 0);
  if (!Number.isFinite(amount)) return '—';
  return `${formatCount(amount === 0 ? 0 : amount, locale)}%`;
}

export function formatMoney(
  value?: string | number | null,
  currency?: string | null,
  locale?: FormatLocale,
): string {
  const raw = Number(value ?? 0);
  // -0 and amounts that round to zero render as plain ৳ 0, never ৳-0.
  const amount = raw === 0 || Math.abs(raw) < 0.005 ? 0 : raw;
  if (!Number.isFinite(amount)) return '—';
  // Missing currency must not silently render as BDT (invented truth):
  // show the grouped amount and say the currency is unknown.
  if (!currency) {
    return `${new Intl.NumberFormat(intlLocale(locale), {
      minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
      maximumFractionDigits: Number.isInteger(amount) ? 0 : 2,
    }).format(amount)} (${(locale ?? formatLocale) === 'bn' ? 'কারেন্সি জানা নেই' : 'currency unknown'})`;
  }
  // Whole amounts stay clean (no .00); a fractional amount keeps its
  // paise instead of being rounded away.
  const fractionDigits = Number.isInteger(amount) ? 0 : 2;
  // BDT always renders as ৳ with a separating space. Intl en-BD renders
  // "BDT0"/"BDT 1,500" depending on ICU, which mixed with ৳ amounts in
  // the same cards (audit 2026-12-26) and read as a spacing bug.
  if (currency.toUpperCase() === 'BDT') {
    const grouped = new Intl.NumberFormat(intlLocale(locale), {
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    }).format(amount);
    return amount < 0 ? `-৳ ${grouped.replace(/^-/, '')}` : `৳ ${grouped}`;
  }
  return new Intl.NumberFormat(intlLocale(locale), {
    style: 'currency',
    currency,
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(amount);
}

export function planLabel(
  version?: {
    version: number;
    interval: string;
  } | null,
  locale?: FormatLocale,
): string {
  const bn = (locale ?? formatLocale) === 'bn';
  if (!version) return bn ? 'প্ল্যান নেই' : 'No plan';
  const intervalWords: Record<string, [string, string]> = {
    ONE_TIME: ['One-time', 'এককালীন'],
    MONTHLY: ['Monthly', 'মাসিক'],
    YEARLY: ['Yearly', 'বাৎসরিক'],
    WEEKLY: ['Weekly', 'সাপ্তাহিক'],
    DAILY: ['Daily', 'দৈনিক'],
  };
  const pair = intervalWords[version.interval.toUpperCase()];
  const interval = pair
    ? pair[bn ? 1 : 0]
    : version.interval.charAt(0) + version.interval.slice(1).toLowerCase();
  return `v${formatCount(version.version, locale)} · ${interval}`;
}

/** "Trial · v1 · Monthly" — name and version always separated
 *  (audit 2026-12-27: header rendered "Trialv1" when JSX text nodes
 *  collapsed). No name → the bare version label. */
export function planNameLabel(
  name: string | null | undefined,
  version?: { version: number; interval: string } | null,
  locale?: FormatLocale,
): string {
  const label = planLabel(version, locale);
  const trimmed = name?.trim();
  return trimmed ? `${trimmed} · ${label}` : label;
}
