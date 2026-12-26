import { useCallback, useState } from 'react'
import { DEFAULT_FILTERS, type AnalyticsFilters } from './types'

/**
 * The analytics date range survives page switches and reloads: every
 * analytics page shares one persisted range (preset + custom dates), so
 * picking "Last 30 days" on Overview is still the range on Sales.
 * Dimension filters stay page-local — only the range is shared.
 */
export const ANALYTICS_RANGE_KEY = 'ecomate-analytics-range'

const PRESETS = new Set([
  'today', 'yesterday', 'last_7_days', 'last_30_days',
  'this_month', 'this_quarter', 'this_year', 'custom',
])
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export interface PersistedRange {
  preset: string
  startDate?: string
  endDate?: string
}

export function parsePersistedRange(raw: string | null): PersistedRange {
  try {
    const v = raw ? (JSON.parse(raw) as Partial<PersistedRange>) : null
    if (!v || typeof v.preset !== 'string' || !PRESETS.has(v.preset)) {
      return { preset: DEFAULT_FILTERS.preset }
    }
    if (v.preset === 'custom') {
      const ok = (d?: string) => typeof d === 'string' && DATE_RE.test(d)
      if (!ok(v.startDate) || !ok(v.endDate) || (v.startDate as string) > (v.endDate as string)) {
        return { preset: DEFAULT_FILTERS.preset }
      }
      return { preset: 'custom', startDate: v.startDate, endDate: v.endDate }
    }
    return { preset: v.preset }
  } catch {
    return { preset: DEFAULT_FILTERS.preset }
  }
}

function readRange(): PersistedRange {
  try {
    return parsePersistedRange(localStorage.getItem(ANALYTICS_RANGE_KEY))
  } catch {
    return { preset: DEFAULT_FILTERS.preset }
  }
}

export function useAnalyticsFilters<T extends AnalyticsFilters>(extra?: Partial<T>) {
  const [filters, setFiltersState] = useState<T>(() => ({ ...readRange(), ...extra }) as T)
  const setFilters = useCallback((next: T | ((prev: T) => T)) => {
    setFiltersState((prev) => {
      const value = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
      try {
        const range: PersistedRange =
          value.preset === 'custom'
            ? { preset: 'custom', startDate: value.startDate, endDate: value.endDate }
            : { preset: value.preset }
        localStorage.setItem(ANALYTICS_RANGE_KEY, JSON.stringify(range))
      } catch {
        /* private mode — range is session-only */
      }
      return value
    })
  }, [])
  return [filters, setFilters] as const
}
