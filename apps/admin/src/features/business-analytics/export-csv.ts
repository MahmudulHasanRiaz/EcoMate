import { downloadCsv, toCsv } from '@/lib/csv'

/**
 * Per-page analytics export: every analytics page downloads the
 * data it already fetched with the current range/filters applied
 * (summary + its list/cohort/campaign datasets), flattened to one
 * long-format CSV — Section, Item, Field, Value — so no metric or
 * row shape is lost whatever the page's payload looks like.
 */
export type AnalyticsExportRow = [string, string, string, string | number]

const MAX_DEPTH = 6

function itemLabel(item: Record<string, unknown>, index: number): string {
  for (const key of ['label', 'name', 'title', 'date', 'period', 'id', 'code']) {
    const v = item[key]
    if (typeof v === 'string' && v) return v
    if (typeof v === 'number') return String(v)
  }
  return String(index + 1)
}

function walk(
  section: string,
  item: string,
  field: string,
  value: unknown,
  depth: number,
  rows: AnalyticsExportRow[],
) {
  if (value === null || value === undefined || value === '') return
  if (typeof value === 'number' || typeof value === 'boolean') {
    rows.push([section, item, field, typeof value === 'boolean' ? String(value) : value])
    return
  }
  if (typeof value === 'string') {
    rows.push([section, item, field, value])
    return
  }
  if (depth >= MAX_DEPTH) {
    rows.push([section, item, field, JSON.stringify(value)])
    return
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        const label = itemLabel(entry as Record<string, unknown>, index)
        walk(section, item ? `${item} / ${label}` : label, field, entry, depth + 1, rows)
      } else {
        walk(section, item, field ? `${field}[${index}]` : `[${index}]`, entry, depth + 1, rows)
      }
    })
    return
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    walk(section, item, field ? `${field}.${key}` : key, entry, depth + 1, rows)
  }
}

/** Flatten named datasets (already range/filter-scoped) to rows. */
export function flattenAnalyticsExport(
  sections: Record<string, unknown>,
): AnalyticsExportRow[] {
  const rows: AnalyticsExportRow[] = []
  for (const [section, data] of Object.entries(sections)) {
    if (data === null || data === undefined) continue
    // API envelopes are { data, meta }: export the payload, keep
    // the range from meta as its own section.
    const envelope = data as { data?: unknown; meta?: { range?: unknown } }
    if (envelope && typeof envelope === 'object' && 'data' in envelope) {
      walk(section, '', '', envelope.data, 0, rows)
      if (envelope.meta?.range) walk(section, '', 'range', envelope.meta.range, 0, rows)
    } else {
      walk(section, '', '', data, 0, rows)
    }
  }
  return rows
}

export function downloadAnalyticsCsv(
  page: string,
  rangeLabel: string,
  sections: Record<string, unknown>,
): number {
  const rows = flattenAnalyticsExport(sections)
  downloadCsv(
    `analytics-${page}-${rangeLabel}.csv`,
    toCsv(['Section', 'Item', 'Field', 'Value'], rows),
  )
  return rows.length
}

/** Filename-safe range label from the active filters. */
export function analyticsRangeLabel(filters: {
  preset?: string
  startDate?: string
  endDate?: string
}): string {
  if (filters.preset === 'custom' && filters.startDate && filters.endDate) {
    return `${filters.startDate}-to-${filters.endDate}`
  }
  return (filters.preset || 'range').replace(/[^a-z0-9_-]/gi, '-')
}
