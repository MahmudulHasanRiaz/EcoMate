import { useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { DatePicker } from '@/components/date-picker'
import { formatDate } from '@/lib/format'
import { cn } from '@/lib/utils'

export type DateRangeValue = {
  /** Preset key, or 'custom' / 'all'. */
  key: string
  from: Date | null
  to: Date | null
}

function startOfDay(d: Date) {
  const x = new Date(d)
  x.setHours(0, 0, 0, 0)
  return x
}
function addDays(d: Date, days: number) {
  const x = new Date(d)
  x.setDate(x.getDate() + days)
  return x
}

/**
 * Date presets that show their actual dates (Boss rule — never a bare
 * "7D/30D" whose range hides in a tooltip), a custom range that cannot
 * point into the future, and an Apply button whose disabled state is
 * honest (disabled until a valid from ≤ to range is picked).
 */
export function DateRangePresets({
  value,
  onChange,
  className,
}: {
  value: DateRangeValue
  onChange: (value: DateRangeValue) => void
  className?: string
}) {
  const [customOpen, setCustomOpen] = useState(value.key === 'custom')
  const [from, setFrom] = useState<Date | undefined>(value.from ?? undefined)
  const [to, setTo] = useState<Date | undefined>(value.to ?? undefined)

  const presets = useMemo<DateRangeValue[]>(() => {
    const today = startOfDay(new Date())
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1)
    const quarterStart = new Date(
      today.getFullYear(),
      Math.floor(today.getMonth() / 3) * 3,
      1,
    )
    return [
      { key: 'today', from: today, to: today },
      { key: 'yesterday', from: addDays(today, -1), to: addDays(today, -1) },
      { key: '7d', from: addDays(today, -6), to: today },
      { key: '30d', from: addDays(today, -29), to: today },
      { key: 'month', from: monthStart, to: today },
      { key: 'quarter', from: quarterStart, to: today },
      { key: 'all', from: null, to: null },
    ]
  }, [])

  const labels: Record<string, string> = {
    today: 'Today',
    yesterday: 'Yesterday',
    '7d': 'Last 7 days',
    '30d': 'Last 30 days',
    month: 'This month',
    quarter: 'This quarter',
    all: 'All time',
  }

  const rangeLabel = (p: DateRangeValue) =>
    !p.from || !p.to
      ? null
      : p.from.getTime() === p.to.getTime()
        ? formatDate(p.from)
        : `${formatDate(p.from)} – ${formatDate(p.to)}`

  const customValid =
    !!from && !!to && startOfDay(from) <= startOfDay(to) && startOfDay(to) <= startOfDay(new Date())

  return (
    <div className={cn('space-y-2', className)}>
      <div className='flex flex-wrap gap-1.5' role='group' aria-label='Date range'>
        {presets.map((preset) => {
          const dates = rangeLabel(preset)
          const active = !customOpen && value.key === preset.key
          return (
            <Button
              key={preset.key}
              type='button'
              size='sm'
              variant={active ? 'default' : 'outline'}
              aria-pressed={active}
              className='h-auto flex-col items-start gap-0 px-2.5 py-1 text-left'
              onClick={() => {
                setCustomOpen(false)
                onChange(preset)
              }}
            >
              <span className='text-xs font-medium'>{labels[preset.key]}</span>
              {dates && (
                <span
                  className={cn(
                    'text-[10px] tabular-nums',
                    active ? 'text-primary-foreground/80' : 'text-muted-foreground',
                  )}
                >
                  {dates}
                </span>
              )}
            </Button>
          )
        })}
        <Button
          type='button'
          size='sm'
          variant={customOpen ? 'default' : 'outline'}
          aria-pressed={customOpen}
          aria-expanded={customOpen}
          className='h-auto px-2.5 py-1 text-xs font-medium'
          onClick={() => setCustomOpen((open) => !open)}
        >
          Custom
        </Button>
      </div>
      {customOpen && (
        <div className='flex flex-wrap items-end gap-2'>
          <div className='space-y-1'>
            <span className='text-xs text-muted-foreground'>From</span>
            <DatePicker selected={from} onSelect={setFrom} placeholder='Start date' />
          </div>
          <div className='space-y-1'>
            <span className='text-xs text-muted-foreground'>To</span>
            <DatePicker selected={to} onSelect={setTo} placeholder='End date' />
          </div>
          <Button
            type='button'
            size='sm'
            disabled={!customValid}
            aria-disabled={!customValid}
            onClick={() => {
              if (!customValid || !from || !to) return
              onChange({ key: 'custom', from: startOfDay(from), to: startOfDay(to) })
            }}
          >
            Apply
          </Button>
          {!customValid && (
            <span className='text-xs text-muted-foreground'>
              Pick a start and end date (not in the future).
            </span>
          )}
        </div>
      )}
    </div>
  )
}
