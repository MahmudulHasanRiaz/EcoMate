'use client'

import { useEffect, useRef, useState } from 'react'
import { Calendar, ChevronDown } from 'lucide-react'
import type { DateRange } from 'react-day-picker'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Calendar as CalendarComponent } from '@/components/ui/calendar'
import { useIsMobile } from '@/hooks/use-mobile'
import { useDateFilter } from '../use-date-filter'
import { DATE_PRESETS } from '../constants'
import type { DatePresetKey } from '../types'

interface PresetOption {
  key: DatePresetKey
  label: string
}

const DISPLAY_PRESETS: PresetOption[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'last_7_days', label: '7D' },
  { key: 'last_30_days', label: '30D' },
  { key: 'this_month', label: 'Month' },
  { key: 'this_quarter', label: 'Quarter' },
  { key: 'all_time', label: 'All' },
]

const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']

// Compact human range from Dhaka ISO dates (YYYY-MM-DD):
// same day "14 Dec", same month "8–14 Dec", same year "15 Nov – 14 Dec",
// across years "1 Jan ’20 – 14 Dec ’26". Year only when it adds clarity
// (full year lives in the button tooltip).
function humanRange(startIso: string, endIso: string, withYear = false): string {
  const [sy, sm, sd] = startIso.split('-').map(Number)
  const [ey, em, ed] = endIso.split('-').map(Number)
  const y = (yr: number) => (withYear ? ` ${yr}` : '')
  if (startIso === endIso) return `${sd} ${MONTHS[sm - 1]}${y(sy)}`
  if (sy === ey && sm === em) return `${sd}–${ed} ${MONTHS[sm - 1]}${y(sy)}`
  if (sy === ey) return `${sd} ${MONTHS[sm - 1]} – ${ed} ${MONTHS[em - 1]}${y(sy)}`
  const short = (yr: number) => `’${String(yr).slice(2)}`
  return `${sd} ${MONTHS[sm - 1]} ${short(sy)} – ${ed} ${MONTHS[em - 1]} ${short(ey)}`
}

export function DateFilter() {
  const { preset, dateRange, setPreset, setCustomRange, formatParam } = useDateFilter()
  const [customOpen, setCustomOpen] = useState(false)
  // One range selection (not two separate single calendars): the calendar
  // highlights the start date, the end date AND every day in between, so
  // the whole selected range reads at a glance.
  const [range, setRange] = useState<DateRange | undefined>(undefined)
  const isMobile = useIsMobile()
  const activePillRef = useRef<HTMLButtonElement | null>(null)
  // Mobile: the preset row scrolls horizontally — keep the active pill
  // (with its date chip) in view instead of hidden past the edge.
  useEffect(() => {
    activePillRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [preset])

  // The resolved range for the active preset, in Dhaka calendar dates.
  // Custom already shows its range inside its own button, so the text is
  // only needed for the named presets (which previously showed no dates
  // at all — the range a dashboard number covers was invisible).
  const resolvedStart = formatParam(dateRange.start)
  const resolvedEnd = formatParam(dateRange.end)
  // The active button itself carries its dates ("Today · 14 Dec",
  // "7D · 8–14 Dec") — clarity inside the box, no loose date text
  // hanging outside it and no extra row of space.
  const resolvedLabel = humanRange(resolvedStart, resolvedEnd)
  const resolvedTitle = humanRange(resolvedStart, resolvedEnd, true)

  const handleOpenChange = (open: boolean) => {
    setCustomOpen(open)
    if (open) {
      // Re-opening custom starts from the range already applied, if any.
      setRange(
        preset === 'custom' ? { from: dateRange.start, to: dateRange.end } : undefined,
      )
    } else {
      setRange(undefined)
    }
  }

  const handleSelect = (next: DateRange | undefined) => {
    if (!next) {
      setRange(undefined)
      return
    }
    // Keep from <= to even if the user taps the later date first.
    if (next.from && next.to && next.to < next.from) {
      setRange({ from: next.to, to: next.from })
      return
    }
    setRange(next)
  }

  const selectedDays =
    range?.from && range?.to
      ? Math.round(
          (Date.UTC(range.to.getFullYear(), range.to.getMonth(), range.to.getDate()) -
            Date.UTC(
              range.from.getFullYear(),
              range.from.getMonth(),
              range.from.getDate(),
            )) /
            86400000,
        ) + 1
      : 0
  const rangeSummary =
    range?.from && range?.to
      ? `${formatParam(range.from)} – ${formatParam(range.to)} · ${selectedDays} day${selectedDays === 1 ? '' : 's'}`
      : range?.from
        ? `${formatParam(range.from)} – pick an end date`
        : 'Pick a start date, then an end date'

  return (
    <div data-testid="dashboard-preset-row" className="flex w-full min-w-0 max-w-full flex-1 items-center overflow-x-auto py-1 no-scrollbar sm:w-auto">
      <div className="inline-flex min-h-9 shrink-0 flex-nowrap items-center gap-1 rounded bg-muted p-1 text-muted-foreground border border-border/50">
        {DISPLAY_PRESETS.map(p => {
          const isActive = preset === p.key
          const range = DATE_PRESETS.find(d => d.key === p.key)?.getRange()
          const title = range
            ? `${p.label} · ${humanRange(formatParam(range.start), formatParam(range.end), true)}`
            : p.label
          return (
            <button
              key={p.key}
              ref={isActive ? activePillRef : undefined}
              title={title}
              aria-pressed={isActive}
              onClick={() => setPreset(p.key)}
              className={`inline-flex min-w-0 items-baseline gap-1 whitespace-nowrap rounded px-2 py-1.5 min-h-8 text-[11px] font-bold transition-all duration-200 sm:px-3 sm:text-xs ${
                isActive
                  ? 'bg-background text-foreground shadow-sm'
                  : 'hover:bg-background/40 hover:text-foreground/90'
              }`}
            >
              {p.label}
              {range && (
                <span className="text-[10px] font-semibold tabular-nums text-muted-foreground sm:text-[11px]">
                  · {humanRange(formatParam(range.start), formatParam(range.end))}
                </span>
              )}
            </button>
          )
        })}

        <Popover open={customOpen} onOpenChange={handleOpenChange}>
          <PopoverTrigger asChild>
            <button
              title={preset === 'custom' ? `Custom · ${resolvedTitle}` : 'Custom range'}
              className={`inline-flex min-w-0 items-center justify-center gap-1 rounded px-2 py-1.5 min-h-8 text-[11px] font-bold transition-all duration-200 sm:gap-1.5 sm:px-3 sm:text-xs ${
                preset === 'custom'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'hover:bg-background/40 hover:text-foreground/90'
              }`}
            >
              <Calendar className="h-3.5 w-3.5 shrink-0" />
              <span className="whitespace-nowrap">
                Custom
                {preset === 'custom' && (
                  <span className="text-[10px] font-semibold tabular-nums text-muted-foreground sm:text-[11px]">
                    {' '}· {resolvedLabel}
                  </span>
                )}
              </span>
              <ChevronDown className="h-3 w-3 shrink-0 opacity-50" />
            </button>
          </PopoverTrigger>
          <PopoverContent
            className="w-auto max-w-[calc(100vw-1rem)] max-h-[calc(100dvh-1rem)] overflow-y-auto overscroll-contain p-3 sm:p-4"
            align="end"
            side="bottom"
            collisionPadding={12}
          >
            <div className="flex min-w-0 flex-col gap-3">
              <p aria-live="polite" className="min-w-0 truncate text-xs font-bold text-foreground">
                {rangeSummary}
              </p>
              <CalendarComponent
                disabled={{ after: new Date() }}
                mode="range"
                selected={range}
                onSelect={handleSelect}
                numberOfMonths={isMobile ? 1 : 2}
                className="rounded-[4px] border border-border/50"
              />
              <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 border-border/50">
                <p className="text-[11px] text-muted-foreground">
                  Start and end are solid — every day between them is shaded.
                </p>
                <div className="flex gap-2">
                  <Button variant="outline" size="sm" onClick={() => setCustomOpen(false)} className="text-xs tap-h">
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    disabled={!range?.from || !range?.to}
                    onClick={() => {
                      if (range?.from && range?.to) {
                        setCustomRange(formatParam(range.from), formatParam(range.to))
                        setCustomOpen(false)
                      }
                    }}
                    className="text-xs tap-h"
                  >
                    Apply Range
                  </Button>
                </div>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
    </div>
  )
}
