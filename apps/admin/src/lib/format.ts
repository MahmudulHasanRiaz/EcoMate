/**
 * Single source for money/date display in tenant admin.
 * Currency is BDT (tenant currency is not configurable in admin today);
 * dates render in Asia/Dhaka regardless of the staff browser timezone.
 */
const money0 = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'BDT', currencyDisplay: 'narrowSymbol', minimumFractionDigits: 0, maximumFractionDigits: 0,
})
const money2 = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'BDT', currencyDisplay: 'narrowSymbol', minimumFractionDigits: 2, maximumFractionDigits: 2,
})

export function formatMoney(value: number | string | null | undefined, fractionDigits: 0 | 2 = 0): string {
  const n = typeof value === 'string' ? Number(value) : value
  if (n == null || Number.isNaN(n)) return '—'
  return (fractionDigits === 2 ? money2 : money0).format(n)
}

export function formatDhakaDateTime(
  value: string | Date | null | undefined,
  opts: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' },
): string {
  if (value == null || value === '') return '—'
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString('en-US', { ...opts, timeZone: 'Asia/Dhaka' })
}

export function formatDhakaTime(value: string | Date | null | undefined): string {
  if (value == null || value === '') return '—'
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Dhaka' })
}
