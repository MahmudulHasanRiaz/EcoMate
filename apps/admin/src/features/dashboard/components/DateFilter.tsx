'use client'

import { useState, useEffect } from 'react'
import { Calendar, ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Calendar as CalendarComponent } from '@/components/ui/calendar'
import { useDateFilter } from '../use-date-filter'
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

export function DateFilter() {
  const { preset, dateRange, setPreset, setCustomRange, formatParam } = useDateFilter()
  const [customOpen, setCustomOpen] = useState(false)
  const [startDate, setStartDate] = useState<Date | undefined>(undefined)
  const [endDate, setEndDate] = useState<Date | undefined>(undefined)

  // The resolved range for the active preset, in Dhaka calendar dates.
  // Custom already shows its range inside its own button, so the text is
  // only needed for the named presets (which previously showed no dates
  // at all — the range a dashboard number covers was invisible).
  const resolvedStart = formatParam(dateRange.start)
  const resolvedEnd = formatParam(dateRange.end)
  const resolvedLabel =
    resolvedStart === resolvedEnd ? resolvedStart : `${resolvedStart} – ${resolvedEnd}`

  useEffect(() => {
    if (!customOpen) {
      setStartDate(undefined)
      setEndDate(undefined)
    }
  }, [customOpen])

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1 py-1 sm:flex-row sm:flex-wrap sm:items-center sm:gap-1.5">
      <div className="grid min-h-9 w-full min-w-0 grid-cols-4 items-center gap-1 rounded-xl bg-muted p-1 text-muted-foreground border border-border/50 sm:inline-flex sm:w-auto sm:flex-wrap">
        {DISPLAY_PRESETS.map(p => {
          const isActive = preset === p.key
          return (
            <button
              key={p.key}
              onClick={() => setPreset(p.key)}
              className={`min-w-0 truncate rounded-lg px-1 py-1.5 min-h-8 text-[11px] font-bold transition-all duration-200 sm:px-3 sm:text-xs ${
                isActive
                  ? 'bg-background text-foreground shadow-sm'
                  : 'hover:bg-background/40 hover:text-foreground/90'
              }`}
            >
              {p.label}
            </button>
          )
        })}

        <Popover open={customOpen} onOpenChange={setCustomOpen}>
          <PopoverTrigger asChild>
            <button
              title={preset === 'custom' ? resolvedLabel : 'Custom range'}
              className={`inline-flex min-w-0 items-center justify-center gap-1 rounded-lg px-1 py-1.5 min-h-8 text-[11px] font-bold transition-all duration-200 sm:gap-1.5 sm:px-3 sm:text-xs ${
                preset === 'custom'
                  ? 'bg-background text-foreground shadow-sm'
                  : 'hover:bg-background/40 hover:text-foreground/90'
              }`}
            >
              <Calendar className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">Custom</span>
              <ChevronDown className="h-3 w-3 shrink-0 opacity-50" />
            </button>
          </PopoverTrigger>
            <PopoverContent className="w-auto max-w-[calc(100vw-2rem)] p-4" align="end" collisionPadding={8}>
            <div className="flex flex-col gap-3">
              <div className="flex flex-col sm:flex-row gap-4">
                <div className="space-y-1">
                  <p className="text-xs font-bold text-muted-foreground">Start Date</p>
                  <CalendarComponent
                    mode="single"
                    selected={startDate}
                    onSelect={d => setStartDate(d)}
                    initialFocus
                    className="rounded-md border border-border/50"
                  />
                </div>
                <div className="space-y-1">
                  <p className="text-xs font-bold text-muted-foreground">End Date</p>
                  <CalendarComponent
                    mode="single"
                    selected={endDate}
                    onSelect={d => setEndDate(d)}
                    initialFocus
                    className="rounded-md border border-border/50"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 border-t pt-3 border-border/50">
                <Button variant="outline" size="sm" onClick={() => setCustomOpen(false)} className="text-xs tap-h">
                  Cancel
                </Button>
                <Button
                  size="sm"
                  disabled={!startDate || !endDate}
                  onClick={() => {
                    if (startDate && endDate) {
                      setCustomRange(formatParam(startDate), formatParam(endDate))
                      setCustomOpen(false)
                    }
                  }}
                  className="text-xs tap-h"
                >
                  Apply Range
                </Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
      <span
        title={resolvedLabel}
        className="max-w-full truncate text-[11px] font-medium text-muted-foreground"
      >
        {resolvedLabel}
      </span>
    </div>
  )
}
