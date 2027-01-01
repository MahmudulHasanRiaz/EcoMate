import { Fragment, useMemo, useState, type ReactNode } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { ChevronDown } from 'lucide-react'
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
  formatDuration,
} from './shared'

/**
 * Staff performance — one clean report (Boss 2026-12-30): range
 * row, 4-number team strip, staff table with inline drilldown.
 * No queue cards / channel chips (they live in the inbox list).
 * Times are medians, credited to whoever actually replied /
 * resolved, not the current assignee.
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
  | 'replies'
  | 'resolved'
  | 'medianFirstReplySeconds'
  | 'medianHandlingSeconds'
  | 'waitingNow'
  | 'avgReplySeconds'
  | 'fastestReplySeconds'
  | 'slowestReplySeconds'
  | 'slaBreachPct'

const COLUMNS: { key: SortKey | 'staff'; label: string }[] = [
  { key: 'staff', label: 'Staff' },
  { key: 'handled', label: 'Handled' },
  { key: 'replies', label: 'Replies' },
  { key: 'resolved', label: 'Resolved' },
  { key: 'medianFirstReplySeconds', label: 'First reply' },
  { key: 'medianHandlingSeconds', label: 'Handling time' },
  { key: 'avgReplySeconds', label: 'Average reply' },
  { key: 'fastestReplySeconds', label: 'Fastest reply' },
  { key: 'slowestReplySeconds', label: 'Slowest reply' },
  { key: 'slaBreachPct', label: 'SLA breach' },
  { key: 'waitingNow', label: 'Waiting now' },
]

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
  return (
    <div className='flex flex-col'>
      {rows.map((row) => (
        <div
          key={row.id}
          className='flex flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-2 text-sm first:border-t-0'
        >
          <span
            data-no-translate
            className='min-w-0 flex-1 truncate font-medium'
          >
            {row.customerName ?? '—'}
          </span>
          <ChannelIdentityBadge channel={row.channel} />
          <span className='text-muted-foreground'>
            First reply{' '}
            <span className='font-medium text-foreground'>
              {duration(row.firstReplySeconds)}
            </span>
          </span>
          {row.status === 'RESOLVED' ? (
            <span className='text-muted-foreground'>
              Handling time{' '}
              <span className='font-medium text-foreground'>
                {duration(row.handlingSeconds)}
              </span>
            </span>
          ) : (
            <span
              className={cn(
                'text-muted-foreground',
                row.waitingSeconds !== null &&
                  row.waitingSeconds > 3600 &&
                  'text-destructive',
              )}
            >
              Waiting now{' '}
              <span className='font-medium'>
                {duration(row.waitingSeconds ?? row.openSeconds)}
              </span>
            </span>
          )}
          <span className='text-muted-foreground'>
            Average reply{' '}
            <span className='font-medium text-foreground'>
              {duration(row.avgReplySeconds)}
            </span>
          </span>
          <span className='text-muted-foreground'>
            Fastest reply{' '}
            <span className='font-medium text-foreground'>
              {duration(row.fastestReplySeconds)}
            </span>
          </span>
          <span className='text-muted-foreground'>
            Slowest reply{' '}
            <span className='font-medium text-foreground'>
              {duration(row.slowestReplySeconds)}
            </span>
          </span>
          <span className='text-xs text-muted-foreground'>{row.status}</span>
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
  const [sortKey, setSortKey] = useState<SortKey>('resolved')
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
      // Times: fastest first; counts: most first. Nulls last.
      if (av === null && bv === null) return 0
      if (av === null) return 1
      if (bv === null) return -1
      return sortKey.includes('Seconds') ? av - bv : bv - av
    })
    return rows
  }, [query.data, sortKey])

  const team = query.data?.team
  const longest = team?.longestWaitingSeconds ?? null

  const cards = [
    {
      label: 'Conversations handled',
      value: team ? team.handled.toLocaleString() : null,
      sub: null as ReactNode,
      danger: false,
    },
    {
      label: 'First reply',
      value: team ? duration(team.medianFirstReplySeconds) : null,
      sub: team ? (
        <>
          <span>Median</span> · <span>P90</span>{' '}
          {duration(team.p90FirstReplySeconds)} · n=
          {team.firstReplySamples}
        </>
      ) : null,
      danger: false,
    },
    {
      label: 'Handling time',
      value: team ? duration(team.medianHandlingSeconds) : null,
      sub: null,
      danger: false,
    },
    {
      label: 'Average reply',
      value: team ? duration(team.avgReplySeconds) : null,
      sub: team ? (
        <>
          <span>Median</span> {duration(team.medianReplySeconds)} ·{' '}
          <span>P90</span> {duration(team.p90ReplySeconds)} · n=
          {team.replySamples}
        </>
      ) : null,
      danger: false,
    },
    {
      label: 'Fastest reply',
      value: team ? duration(team.fastestReplySeconds) : null,
      sub: null,
      danger: false,
    },
    {
      label: 'Slowest reply',
      value: team ? duration(team.slowestReplySeconds) : null,
      sub: null,
      danger: false,
    },
    {
      label: 'SLA breach',
      value:
        team?.slaBreachPct === null || team?.slaBreachPct === undefined
          ? null
          : `${team.slaBreachPct.toFixed(1)}%`,
      sub: null,
      danger: (team?.slaBreachPct ?? 0) > 0,
    },
    {
      label: 'Waiting now',
      value: team ? team.waitingNow.toLocaleString() : null,
      sub:
        team && team.waitingNow > 0 ? (
          <>
            <span>Median waiting</span>{' '}
            {duration(team.medianWaitingSeconds)} · <span>P90</span>{' '}
            {duration(team.p90WaitingSeconds)} ·{' '}
            <span>Longest waiting</span> {duration(longest)}
            {team.waitingUnassigned > 0 && (
              <>
                {' · '}
                {team.waitingUnassigned} <span>unassigned</span>
              </>
            )}
          </>
        ) : null,
      danger: longest !== null && longest > 3600,
    },
  ]

  return (
    <div className='flex min-h-0 flex-1 flex-col gap-4 overflow-auto'>
      {/* 1. Range row */}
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

      {query.data?.scope !== 'self' && <AnalyticsConfigCard />}

      {query.isError ? (
        <InboxErrorState error={query.error} onRetry={() => query.refetch()} />
      ) : (
        <>
          {/* 2. Team strip — 4 numbers only */}
          <div className='grid grid-cols-2 gap-2 lg:grid-cols-4'>
            {cards.map((card) => (
              <div
                key={card.label}
                className='rounded-[4px] border bg-card px-4 py-3'
              >
                <p className='text-xs text-muted-foreground'>{card.label}</p>
                {card.value === null ? (
                  <Skeleton className='mt-1.5 h-7 w-16' />
                ) : (
                  <p
                    className={cn(
                      'text-2xl font-semibold leading-tight',
                      card.danger && 'text-destructive',
                    )}
                  >
                    {card.value}
                  </p>
                )}
                {card.sub && (
                  <p
                    className={cn(
                      'mt-0.5 text-xs text-muted-foreground',
                      card.danger && 'text-destructive',
                    )}
                  >
                    {card.sub}
                  </p>
                )}
              </div>
            ))}
          </div>

          {/* 3. Staff table */}
          {query.isPending ? (
            <div className='flex flex-col gap-1.5' role='status'>
              <Skeleton className='h-9 w-full' />
              <Skeleton className='h-9 w-full' />
              <Skeleton className='h-9 w-full' />
            </div>
          ) : staff.length === 0 ? (
            <p className='rounded-[4px] border border-dashed p-6 text-center text-sm text-muted-foreground'>
              {query.data?.scope === 'self'
                ? 'No activity of yours in this range'
                : 'No staff activity in this range'}
            </p>
          ) : (
            <div className='min-h-0 overflow-auto rounded-[4px] border bg-card'>
              <table className='w-full min-w-[640px] text-sm'>
                <thead>
                  <tr className='border-b text-left text-xs text-muted-foreground'>
                    {COLUMNS.map((col) => (
                      <th key={col.key} className='px-3 py-2 font-medium'>
                        {col.key === 'staff' ? (
                          col.label
                        ) : (
                          <button
                            type='button'
                            onClick={() => setSortKey(col.key as SortKey)}
                            className={cn(
                              'hover:text-foreground',
                              sortKey === col.key &&
                                'font-semibold text-foreground',
                            )}
                          >
                            {col.label}
                          </button>
                        )}
                      </th>
                    ))}
                    <th className='w-8 px-2 py-2' aria-hidden />
                  </tr>
                </thead>
                <tbody>
                  {staff.map((row) => {
                    const open = expanded === row.userId
                    return (
                      <Fragment key={row.userId}>
                        <tr
                          className='cursor-pointer border-b last:border-0 hover:bg-muted/40'
                          onClick={() => setExpanded(open ? null : row.userId)}
                        >
                          <td
                            data-no-translate
                            className='max-w-48 truncate px-3 py-2.5 font-medium'
                          >
                            {row.name ?? '—'}
                          </td>
                          <td className='px-3 py-2.5'>
                            {row.handled.toLocaleString()}
                          </td>
                          <td className='px-3 py-2.5'>
                            {row.replies.toLocaleString()}
                          </td>
                          <td className='px-3 py-2.5'>
                            {row.resolved.toLocaleString()}
                          </td>
                          <td className='px-3 py-2.5'>
                            {duration(row.medianFirstReplySeconds)}
                          </td>
                          <td className='px-3 py-2.5'>
                            {duration(row.medianHandlingSeconds)}
                          </td>
                          <td className='px-3 py-2.5'>
                            {duration(row.avgReplySeconds)}
                          </td>
                          <td className='px-3 py-2.5'>
                            {duration(row.fastestReplySeconds)}
                          </td>
                          <td className='px-3 py-2.5'>
                            {duration(row.slowestReplySeconds)}
                          </td>
                          <td className='px-3 py-2.5'>
                            {row.slaBreachPct === null
                              ? '—'
                              : `${row.slaBreachPct.toFixed(1)}%`}
                          </td>
                          <td className='px-3 py-2.5'>
                            {row.waitingNow.toLocaleString()}
                          </td>
                          <td className='px-2 py-2.5 text-muted-foreground'>
                            <ChevronDown
                              className={cn(
                                'size-4 transition-transform',
                                open && 'rotate-180',
                              )}
                              aria-hidden
                            />
                          </td>
                        </tr>
                        {open && (
                          <tr className='border-b bg-muted/20 last:border-0'>
                            <td colSpan={COLUMNS.length + 1} className='p-0'>
                              <ConversationRows
                                userId={row.userId}
                                range={range}
                              />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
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
