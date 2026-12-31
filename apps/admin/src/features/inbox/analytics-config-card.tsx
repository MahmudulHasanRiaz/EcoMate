import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { inboxApi, type InboxAnalyticsConfig } from './api'

/**
 * Business hours / idle / SLA config (P1): text-less labels
 * only, collapsed by default. Values come from the tenant's
 * saved config or the stated defaults (config truth: the
 * backend returns the effective document either way).
 */
const DAYS = [
  ['mon', 'Mon'],
  ['tue', 'Tue'],
  ['wed', 'Wed'],
  ['thu', 'Thu'],
  ['fri', 'Fri'],
  ['sat', 'Sat'],
  ['sun', 'Sun'],
] as const

export function AnalyticsConfigCard() {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<InboxAnalyticsConfig | null>(null)
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: ['inbox-analytics-config'],
    queryFn: () => inboxApi.analyticsConfig(),
    staleTime: 30_000,
  })
  useEffect(() => {
    if (query.data && draft === null) setDraft(query.data.config)
  }, [query.data, draft])
  const save = useMutation({
    mutationFn: (config: InboxAnalyticsConfig) =>
      inboxApi.saveAnalyticsConfig(config),
    onSuccess: (data) => {
      setDraft(data.config)
      queryClient.invalidateQueries({ queryKey: ['inbox-analytics-config'] })
      queryClient.invalidateQueries({ queryKey: ['inbox-staff-performance'] })
    },
  })
  const cfg = draft ?? query.data?.config
  if (!cfg) return null
  const set = (patch: Partial<InboxAnalyticsConfig>) =>
    setDraft({ ...cfg, ...patch })
  const summary = `${cfg.weeklyHours.mon?.[0] ?? '—'}–${cfg.weeklyHours.mon?.[1] ?? '—'} · ${cfg.timezone}`
  return (
    <div className='rounded-[4px] border bg-card'>
      <button
        type='button'
        onClick={() => setOpen(!open)}
        className='flex w-full items-center justify-between px-4 py-3 text-left'
        aria-expanded={open}
      >
        <span className='text-sm font-medium'>Business hours</span>
        <span className='flex items-center gap-2 text-xs text-muted-foreground'>
          <span data-no-translate>{summary}</span>
          <ChevronDown
            className={cn('size-4 transition-transform', open && 'rotate-180')}
            aria-hidden
          />
        </span>
      </button>
      {open && (
        <div className='flex flex-col gap-4 border-t px-4 py-4'>
          <div className='grid grid-cols-2 gap-3 sm:grid-cols-4'>
            <label className='flex flex-col gap-1 text-xs text-muted-foreground'>
              Timezone
              <Input
                value={cfg.timezone}
                onChange={(e) => set({ timezone: e.target.value })}
                data-no-translate
              />
            </label>
            <label className='flex flex-col gap-1 text-xs text-muted-foreground'>
              Idle timeout (hours)
              <Input
                type='number'
                min={1}
                value={cfg.idleTimeoutHours}
                onChange={(e) =>
                  set({ idleTimeoutHours: Number(e.target.value) })
                }
              />
            </label>
            <label className='flex flex-col gap-1 text-xs text-muted-foreground'>
              First reply SLA (minutes)
              <Input
                type='number'
                min={1}
                value={cfg.slaFirstReplyMinutes}
                onChange={(e) =>
                  set({ slaFirstReplyMinutes: Number(e.target.value) })
                }
              />
            </label>
            <label className='flex flex-col gap-1 text-xs text-muted-foreground'>
              Resolution SLA (minutes)
              <Input
                type='number'
                min={1}
                value={cfg.slaResolutionMinutes}
                onChange={(e) =>
                  set({ slaResolutionMinutes: Number(e.target.value) })
                }
              />
            </label>
          </div>
          <div className='grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4'>
            {DAYS.map(([key, label]) => {
              const pair = cfg.weeklyHours[key]
              return (
                <div key={key} className='flex items-center gap-2'>
                  <span className='w-10 text-xs text-muted-foreground'>
                    {label}
                  </span>
                  <Input
                    type='time'
                    aria-label={`${label} open`}
                    value={pair?.[0] ?? ''}
                    onChange={(e) =>
                      set({
                        weeklyHours: {
                          ...cfg.weeklyHours,
                          [key]: e.target.value
                            ? [e.target.value, pair?.[1] ?? '21:00']
                            : null,
                        },
                      })
                    }
                  />
                  <Input
                    type='time'
                    aria-label={`${label} close`}
                    value={pair?.[1] ?? ''}
                    onChange={(e) =>
                      set({
                        weeklyHours: {
                          ...cfg.weeklyHours,
                          [key]: e.target.value
                            ? [pair?.[0] ?? '09:00', e.target.value]
                            : null,
                        },
                      })
                    }
                  />
                </div>
              )
            })}
          </div>
          <div className='flex items-center gap-3'>
            <Button
              type='button'
              size='sm'
              disabled={save.isPending}
              onClick={() => save.mutate(cfg)}
            >
              Save
            </Button>
            {save.isError && (
              <span className='text-xs text-destructive'>Save failed</span>
            )}
            {save.isSuccess && (
              <span className='text-xs text-muted-foreground'>Saved</span>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
