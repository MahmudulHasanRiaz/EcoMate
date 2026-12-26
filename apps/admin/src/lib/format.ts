/**
 * Single source for money/date/label display in tenant admin.
 * Currency is BDT (tenant currency is not configurable in admin today);
 * dates render in Asia/Dhaka regardless of the staff browser timezone.
 *
 * Rules (Boss, tenant-admin audit 2026-12-26):
 * - Money always carries the ৳ prefix (never "0৳", "BDT 0" or "$"),
 *   in English and Bangla alike, and never renders "-0.00".
 * - Dates are day-first ("26 Dec 2026"), never US "12/26/2026".
 * - Raw enums (INVENTORY_CONTROLLED, order_status_changed) never reach
 *   the screen — run them through humanizeEnum / labelFromMap.
 */

export type AdminLocale = 'en' | 'bn'

const intlLocale = (locale: AdminLocale) => (locale === 'bn' ? 'bn-BD' : 'en-BD')

const moneyFormatters = new Map<string, Intl.NumberFormat>()
function moneyFormatter(locale: AdminLocale, fractionDigits: 0 | 2) {
  const key = `${locale}-${fractionDigits}`
  let f = moneyFormatters.get(key)
  if (!f) {
    // bn-BD currency puts ৳ after the amount, so Bangla formats the bare
    // number and formatMoney adds the prefix itself (one shape everywhere).
    f =
      locale === 'bn'
        ? new Intl.NumberFormat('bn-BD', {
            minimumFractionDigits: fractionDigits,
            maximumFractionDigits: fractionDigits,
          })
        : new Intl.NumberFormat('en-BD', {
            style: 'currency',
            currency: 'BDT',
            currencyDisplay: 'narrowSymbol',
            minimumFractionDigits: fractionDigits,
            maximumFractionDigits: fractionDigits,
          })
    moneyFormatters.set(key, f)
  }
  return f
}

export function formatMoney(
  value: number | string | null | undefined,
  fractionDigits: 0 | 2 = 0,
  locale: AdminLocale = 'en',
): string {
  const n = typeof value === 'string' ? Number(value) : value
  if (n == null || Number.isNaN(n)) return '—'
  // Collapse -0 / tiny negatives that round to zero: "-৳0.00" is noise.
  const rounded = Number(n.toFixed(fractionDigits))
  const safe = rounded === 0 ? 0 : n
  const formatted = moneyFormatter(locale, fractionDigits).format(safe)
  return locale === 'bn' ? `৳${formatted}` : formatted
}

/** Plain grouped number (counts, quantities) — same locale rules, no ৳. */
export function formatNumber(
  value: number | string | null | undefined,
  locale: AdminLocale = 'en',
  fractionDigits = 0,
): string {
  const n = typeof value === 'string' ? Number(value) : value
  if (n == null || Number.isNaN(n)) return '—'
  const rounded = Number(n.toFixed(fractionDigits))
  return new Intl.NumberFormat(intlLocale(locale), {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(rounded === 0 ? 0 : n)
}

function toDate(value: string | Date | null | undefined): Date | null {
  if (value == null || value === '') return null
  const d = value instanceof Date ? value : new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

/** "26 Dec 2026" — the one date shape for tables, presets and pickers. */
export function formatDate(
  value: string | Date | null | undefined,
  locale: AdminLocale = 'en',
): string {
  const d = toDate(value)
  if (!d) return '—'
  const parts = new Intl.DateTimeFormat(intlLocale(locale), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Dhaka',
  }).formatToParts(d)
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  // Assemble day-first ourselves: ICU's en-BD pattern is month-first
  // ("Dec 26, 2026"), which reads as a US date next to 12/26/2026.
  return `${get('day')} ${get('month')} ${get('year')}`
}

/** "26 Dec 2026, 11:50 PM" (12-hour, Dhaka) — never 24h/US order. */
export function formatDateTime(
  value: string | Date | null | undefined,
  locale: AdminLocale = 'en',
): string {
  const d = toDate(value)
  if (!d) return '—'
  return `${formatDate(d, locale)}, ${formatDhakaTime(d, locale)}`
}

export function formatDhakaDateTime(
  value: string | Date | null | undefined,
  opts?: Intl.DateTimeFormatOptions,
  locale: AdminLocale = 'en',
): string {
  const d = toDate(value)
  if (!d) return '—'
  // Default shape is the house day-first format; explicit opts are the
  // caller's responsibility (en-US was the source of "12/26/2026").
  if (!opts) return formatDateTime(d, locale)
  return d.toLocaleString(intlLocale(locale), { ...opts, timeZone: 'Asia/Dhaka' })
}

export function formatDhakaTime(
  value: string | Date | null | undefined,
  locale: AdminLocale = 'en',
): string {
  const d = toDate(value)
  if (!d) return '—'
  return d.toLocaleTimeString(intlLocale(locale), {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Dhaka',
  })
}

/**
 * Raw enum/event code -> readable label. Known acronyms stay uppercase;
 * everything else is sentence-cased ("order_status_changed" ->
 * "Order status changed", "INVENTORY_CONTROLLED" -> "Inventory controlled").
 * Prefer labelFromMap with a real label map where one exists.
 */
const ACRONYMS = new Set(['COD', 'SKU', 'SMS', 'OTP', 'ID', 'HR', 'POS', 'API', 'URL', 'VAT', 'BDT'])
export function humanizeEnum(value: string | null | undefined): string {
  if (!value) return '—'
  const words = value.trim().replace(/[-_]+/g, ' ').split(/\s+/).filter(Boolean)
  if (words.length === 0) return '—'
  return words
    .map((word, i) => {
      const upper = word.toUpperCase()
      if (ACRONYMS.has(upper)) return upper
      const lower = word.toLowerCase()
      return i === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower
    })
    .join(' ')
}

/** Label from a feature-owned map, humanized fallback — never the raw code. */
export function labelFromMap(
  map: Record<string, string>,
  value: string | null | undefined,
): string {
  if (!value) return '—'
  return map[value] ?? humanizeEnum(value)
}
