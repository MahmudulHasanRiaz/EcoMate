import { useMemo, useState } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import {
  Zap,
  CheckCircle2,
  ChevronDown,
  Clock,
  Flag,
  Hourglass,
  MessagesSquare,
  Reply,
  Shield,
  Timer,
} from 'lucide-react'
import { Skeleton } from '@/components/ui/skeleton'
import { dhakaTodayString } from '@/lib/dhaka-time'
import { cn } from '@/lib/utils'
import {
  inboxApi,
  type StaffPerformanceConversation,
  type StaffPerformanceRow,
} from './api'
import { AnalyticsConfigCard } from './analytics-config-card'
import {
  ChannelIdentityBadge,
  InboxErrorState,
  InboxGate,
  InboxShell,
  ResponseScale,
  formatDuration,
  responseSpeedColor,
} from './shared'

/**
 * Staff performance — design language, not a text report
 * (Boss 2027-01-01): hero numbers + speed scale, icon tiles,
 * SLA ring, staff avg bars against the team marker. Text is
 * only the required number + tiny label. Times credited to
 * whoever actually replied / resolved, not the assignee.
 */

export type PerformancePreset = 'today' | '7d' | '30d' | 'month'

const PRESETS: { key: PerformancePreset; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: '7d', label: '7 days' },
  { key: '30d', label: '30 days' },
  { key: 'month', label: 'This month' },
]

/** Dhaka-calendar range for a preset (inclusive both ends). */
export function presetRange(
  preset: PerformancePreset,
  today: string = dhakaTodayString(),
): { from: string; to: string } {
  const shift = (days: number) => {
    const d = new Date(`${today}T00:00:00Z`)
    d.setUTCDate(d.getUTCDate() + days)
    return d.toISOString().slice(0, 10)
  }
  switch (preset) {
    case 'today':
      return { from: today, to: today }
    case '30d':
      return { from: shift(-29), to: today }
    case 'month':
      return { from: `${today.slice(0, 8)}01`, to: today }
    default:
      return { from: shift(-6), to: today }
  }
}

function duration(seconds: number | null): string {
  return formatDuration(seconds === null ? null : seconds * 1000)
}

type SortKey =
  | 'handled'
  | 'resolved'
  | 'avgReplySeconds'
  | 'medianFirstReplySeconds'
  | 'slaBreachPct'
  | 'waitingNow'

const SORTS: { key: SortKey; label: string }[] = [
  { key: 'avgReplySeconds', label: 'Average reply' },
  { key: 'handled', label: 'Handled' },
  { key: 'resolved', label: 'Resolved' },
  { key: 'medianFirstReplySeconds', label: 'First reply' },
  { key: 'slaBreachPct', label: 'SLA breach' },
  { key: 'waitingNow', label: 'Waiting now' },
]

function AvgChip({ seconds }: { seconds: number | null }) {
  if (seconds === null) return null
  const color = responseSpeedColor(seconds)
  return (
    <span
      className='inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-extrabold'
      style={{ color, background: `${color}1f` }}
    >
      <Timer className='size-3.5' aria-hidden />
      {duration(seconds)}
    </span>
  )
}

function ConversationRows({
  userId,
  range,
}: {
  userId: string
  range: { from: string; to: string }
}) {
  const query = useInfiniteQuery({
    queryKey: ['inbox-staff-performance-conversations', userId, range],
    queryFn: ({ pageParam }) =>
      inboxApi.staffPerformanceConversations({
        userId,
        from: range.from,
        to: range.to,
        cursor: pageParam || undefined,
      }),
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: 30_000,
  })
  if (query.isPending) {
    return (
      <div className='flex flex-col gap-1.5 px-3 py-2' role='status'>
        <Skeleton className='h-4 w-2/3' />
        <Skeleton className='h-4 w-1/2' />
      </div>
    )
  }
  if (query.isError) {
    return (
      <div className='px-3 py-2'>
        <InboxErrorState error={query.error} onRetry={() => query.refetch()} />
      </div>
    )
  }
  const rows: StaffPerformanceConversation[] = query.data.pages.flatMap(
    (p) => p.rows,
  )
  if (rows.length === 0) {
    return (
      <p className='px-3 py-2 text-sm text-muted-foreground'>
        No staff activity in this range
      </p>
    )
  }
  const mini = (
    Icon: typeof Flag,
    seconds: number | null,
    danger = false,
  ) => (
    <span
      className={cn(
        'inline-flex items-center gap-1 text-xs font-bold',
        danger && 'text-destructive',
      )}
    >
      <Icon className='size-3.5 text-muted-foreground' aria-hidden />
      {duration(seconds)}
    </span>
  )
  return (
    <div className='flex flex-col'>
      {rows.map((row) => (
        <div
          key={row.id}
          className='flex flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-2 text-sm first:border-t-0'
        >
          <span data-no-translate className='min-w-0 flex-1 truncate font-medium'>
            {row.customerName ?? '—'}
          </span>
          <ChannelIdentityBadge channel={row.channel} />
          {mini(Flag, row.firstReplySeconds)}
          {row.status === 'RESOLVED'
            ? mini(Hourglass, row.handlingSeconds)
            : mini(
                Clock,
                row.waitingSeconds ?? row.openSeconds,
                row.waitingSeconds !== null && row.waitingSeconds > 3600,
              )}
          <AvgChip seconds={row.avgReplySeconds} />
        </div>
      ))}
      {query.hasNextPage && (
        <button
          type='button'
          className='border-t px-3 py-2 text-left text-sm font-medium text-primary hover:underline disabled:opacity-50'
          disabled={query.isFetchingNextPage}
          onClick={() => query.fetchNextPage()}
        >
          Show more
        </button>
      )}
    </div>
  )
}

function PerformanceBody() {
  const [preset, setPreset] = useState<PerformancePreset>('7d')
  const range = useMemo(() => presetRange(preset), [preset])
  const [sortKey, setSortKey] = useState<SortKey>('avgReplySeconds')
  const [expanded, setExpanded] = useState<string | null>(null)

  const query = useQuery({
    queryKey: ['inbox-staff-performance', range],
    queryFn: () => inboxApi.staffPerformance(range),
    staleTime: 30_000,
  })

  const staff = useMemo(() => {
    const rows = [...(query.data?.staff ?? [])]
    rows.sort((a: StaffPerformanceRow, b: StaffPerformanceRow) => {
      const av = a[sortKey]
      const bv = b[sortKey]
      if (av === null && bv === null) return 0
      if (av === null) return 1
      if (bv === null) return -1
      return sortKey.includes('Seconds') || sortKey === 'slaBreachPct'
        ? av - bv
        : bv - av
    })
    return rows
  }, [query.data, sortKey])

  const team = query.data?.team
  const longest = team?.longestWaitingSeconds ?? null
  const sla = team?.slaBreachPct ?? null
  const cfg = query.data?.config
  const firstWindow = cfg
    ? Object.values(cfg.weeklyHours).find(
        (v): v is [string, string] => Array.isArray(v) && v.length >= 2,
      )
    : undefined

  const tile = (
    Icon: typeof Flag,
    label: string,
    value: string | null,
    sub?: string | null,
    color?: string,
  ) => (
    <div className='rounded-[4px] border bg-card px-3.5 py-3'>
      <p className='flex items-center gap-1.5 text-[11px] text-muted-foreground'>
        <Icon className='size-3.5' style={color ? { color } : undefined} aria-hidden />
        <span className='truncate'>{label}</span>
      </p>
      {value === null ? (
        <Skeleton className='mt-1.5 h-7 w-16' />
      ) : (
        <p
          className='text-[22px] font-extrabold leading-tight tracking-tight'
          style={color ? { color } : undefined}
        >
          {value}
        </p>
      )}
      {sub && <p className='mt-0.5 text-[11px] text-muted-foreground'>{sub}</p>}
    </div>
  )

  const count = (Icon: typeof Flag, value: string, color?: string) => (
    <span className='inline-flex items-center gap-1 text-xs font-bold' style={color ? { color } : undefined}>
      <Icon className='size-3.5 text-muted-foreground' aria-hidden />
      {value}
    </span>
  )

  return (
    <div className='flex min-h-0 flex-1 flex-col gap-4 overflow-auto'>
      <div className='flex flex-wrap items-center gap-2'>
        <div
          className='inline-flex w-fit rounded-[4px] border bg-card p-0.5'
          role='tablist'
          aria-label='Staff performance'
        >
          {PRESETS.map(({ key, label }) => (
            <button
              key={key}
              type='button'
              role='tab'
              aria-selected={preset === key}
              onClick={() => {
                setPreset(key)
                setExpanded(null)
              }}
              className={cn(
                'rounded-[3px] px-3 py-1.5 text-sm font-medium transition-colors',
                preset === key
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {label}
            </button>
          ))}
        </div>
        <select
          aria-label='Sort'
          value={sortKey}
          onChange={(e) => setSortKey(e.target.value as SortKey)}
          className='rounded-[4px] border bg-card px-2 py-1.5 text-sm'
        >
          {SORTS.map((s) => (
            <option key={s.key} value={s.key}>
              {s.label}
            </option>
          ))}
        </select>
      </div>

      {query.data?.scope !== 'self' && <AnalyticsConfigCard />}

      {query.isError ? (
        <InboxErrorState error={query.error} onRetry={() => query.refetch()} />
      ) : (
        <>
          {/* Hero: handled + average reply big, speed scale below. */}
          <div className='rounded-[4px] border bg-gradient-to-br from-primary/10 via-card to-card px-5 py-4'>
            <div className='flex flex-wrap items-start justify-between gap-4'>
              <div>
                <p className='text-4xl font-extrabold leading-none tracking-tight'>
                  {team ? team.handled.toLocaleString() : '—'}
                </p>
                <p className='mt-1.5 text-xs text-muted-foreground'>
                  Conversations handled
                </p>
              </div>
              <div className='text-right'>
                <p
                  className='text-4xl font-extrabold leading-none tracking-tight'
                  style={
                    team?.avgReplySeconds != null
                      ? { color: responseSpeedColor(team.avgReplySeconds) }
                      : undefined
                  }
                >
                  {team ? duration(team.avgReplySeconds) : '—'}
                </p>
                <p className='mt-1.5 text-xs text-muted-foreground'>
                  Average reply
                </p>
                {team && (
                  <p className='text-[11px] text-muted-foreground'>
                    Median {duration(team.medianReplySeconds)} · P90{' '}
                    {duration(team.p90ReplySeconds)} · n={team.replySamples}
                  </p>
                )}
              </div>
            </div>
            {team && (
              <div className='mt-3'>
                <ResponseScale
                  points={[
                    ...(team.fastestReplySeconds != null
                      ? [{ seconds: team.fastestReplySeconds, color: '#16a34a', size: 11 }]
                      : []),
                    ...(team.medianReplySeconds != null
                      ? [{ seconds: team.medianReplySeconds, color: 'var(--primary)', size: 13 }]
                      : []),
                    ...(team.avgReplySeconds != null
                      ? [{ seconds: team.avgReplySeconds, color: responseSpeedColor(team.avgReplySeconds), size: 17 }]
                      : []),
                    ...(team.p90ReplySeconds != null
                      ? [{ seconds: team.p90ReplySeconds, color: '#d97706', size: 13 }]
                      : []),
                    ...(team.slowestReplySeconds != null
                      ? [{ seconds: team.slowestReplySeconds, color: '#dc2626', size: 11 }]
                      : []),
                  ]}
                />
              </div>
            )}
          </div>

          <div className='grid grid-cols-2 gap-2 lg:grid-cols-3'>
            {tile(
              Flag,
              'First reply',
              team ? duration(team.medianFirstReplySeconds) : null,
              team
                ? `Median · P90 ${duration(team.p90FirstReplySeconds)} · n=${team.firstReplySamples}`
                : null,
              team?.medianFirstReplySeconds != null
                ? responseSpeedColor(team.medianFirstReplySeconds)
                : undefined,
            )}
            {tile(
              Hourglass,
              'Handling time',
              team ? duration(team.medianHandlingSeconds) : null,
            )}
            {tile(
              Clock,
              'Waiting now',
              team ? team.waitingNow.toLocaleString() : null,
              team && team.waitingNow > 0
                ? `${duration(longest)}${team.waitingUnassigned > 0 ? ` · ${team.waitingUnassigned}` : ''}`
                : null,
              longest !== null && longest > 3600 ? '#dc2626' : undefined,
            )}
            {tile(
              Zap,
              'Fastest reply',
              team ? duration(team.fastestReplySeconds) : null,
              null,
              '#16a34a',
            )}
            {tile(
              Hourglass,
              'Slowest reply',
              team ? duration(team.slowestReplySeconds) : null,
              null,
              '#dc2626',
            )}
            {/* SLA ring: filled arc = breach share. */}
            <div className='flex items-center gap-3 rounded-[4px] border bg-card px-3.5 py-3'>
              <div className='relative size-11 shrink-0'>
                <svg viewBox='0 0 36 36' className='size-11 -rotate-90' aria-hidden>
                  <circle cx='18' cy='18' r='15.5' fill='none' strokeWidth='4' className='stroke-muted' />
                  <circle
                    cx='18'
                    cy='18'
                    r='15.5'
                    fill='none'
                    strokeWidth='4'
                    strokeLinecap='round'
                    stroke={(sla ?? 0) > 0 ? '#dc2626' : '#16a34a'}
                    strokeDasharray={`${Math.min(100, Math.max(0, sla ?? 0))} 100`}
                    pathLength={100}
                  />
                </svg>
                <span className='absolute inset-0 flex items-center justify-center text-[10px] font-extrabold'>
                  {sla === null ? '—' : `${sla.toFixed(1)}%`}
                </span>
              </div>
              <div className='min-w-0'>
                <p className='flex items-center gap-1.5 text-[11px] text-muted-foreground'>
                  <Shield className='size-3.5' aria-hidden />
                  SLA breach
                </p>
                {firstWindow && (
                  <p className='text-[11px] font-semibold text-muted-foreground'>
                    {firstWindow[0]}–{firstWindow[1]}
                    {cfg?.timezone ? ` · ${cfg.timezone}` : ''}
                  </p>
                )}
              </div>
            </div>
          </div>

          {query.isPending ? (
            <div className='flex flex-col gap-1.5' role='status'>
              <Skeleton className='h-16 w-full' />
              <Skeleton className='h-16 w-full' />
            </div>
          ) : staff.length === 0 ? (
            <p className='rounded-[4px] border border-dashed p-6 text-center text-sm text-muted-foreground'>
              {query.data?.scope === 'self'
                ? 'No activity of yours in this range'
                : 'No staff activity in this range'}
            </p>
          ) : (
            <div className='flex flex-col gap-2'>
              {staff.map((row) => {
                const open = expanded === row.userId
                const teamAvg = team?.avgReplySeconds ?? null
                const scale =
                  row.avgReplySeconds != null && teamAvg
                    ? Math.max(row.avgReplySeconds, teamAvg) * 1.15
                    : null
                return (
                  <div
                    key={row.userId}
                    className='overflow-hidden rounded-[4px] border bg-card'
                  >
                    <button
                      type='button'
                      className='block w-full px-4 py-3 text-left hover:bg-muted/40'
                      onClick={() => setExpanded(open ? null : row.userId)}
                    >
                      <span className='flex items-center gap-3'>
                        <span
                          data-no-translate
                          className='min-w-0 flex-1 truncate text-[15px] font-bold'
                        >
                          {row.name ?? '—'}
                        </span>
                        <AvgChip seconds={row.avgReplySeconds} />
                        <ChevronDown
                          className={cn(
                            'size-4 shrink-0 text-muted-foreground transition-transform',
                            open && 'rotate-180',
                          )}
                          aria-hidden
                        />
                      </span>
                      {scale !== null && row.avgReplySeconds != null && teamAvg && (
                        <span className='relative mt-2.5 block h-[7px] rounded-full bg-muted'>
                          <span
                            className='absolute inset-y-0 left-0 rounded-full'
                            style={{
                              width: `${(row.avgReplySeconds / scale) * 100}%`,
                              background: responseSpeedColor(row.avgReplySeconds),
                            }}
                          />
                          <span
                            className='absolute -top-[3px] h-[13px] w-[2.5px] rounded-full bg-foreground'
                            style={{ left: `${(teamAvg / scale) * 100}%` }}
                            aria-hidden
                          />
                        </span>
                      )}
                      <span className='mt-2.5 flex flex-wrap gap-x-4 gap-y-1.5'>
                        {count(MessagesSquare, row.handled.toLocaleString())}
                        {count(Reply, row.replies.toLocaleString())}
                        {count(CheckCircle2, row.resolved.toLocaleString(), '#16a34a')}
                        {count(Flag, duration(row.medianFirstReplySeconds))}
                        {count(Hourglass, duration(row.medianHandlingSeconds))}
                        {count(
                          Clock,
                          row.waitingNow.toLocaleString(),
                          row.waitingNow > 0 ? '#dc2626' : undefined,
                        )}
                        {row.slaBreachPct !== null &&
                          count(
                            Shield,
                            `${row.slaBreachPct.toFixed(1)}%`,
                            row.slaBreachPct > 0 ? '#dc2626' : undefined,
                          )}
                      </span>
                    </button>
                    {open && (
                      <div className='border-t bg-muted/20'>
                        <ConversationRows userId={row.userId} range={range} />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function InboxPerformance() {
  return (
    <InboxShell title='Staff performance'>
      <InboxGate>
        <PerformanceBody />
      </InboxGate>
    </InboxShell>
  )
}
