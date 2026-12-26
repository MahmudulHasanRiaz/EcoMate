import { useQuery } from '@tanstack/react-query'
import { TrendingUp } from 'lucide-react'
import { inboxApi } from './api'
import { InboxErrorState, InboxGate, InboxShell } from './shared'

function cell(value?: number): string {
  return value === undefined ? '' : value.toLocaleString()
}

const QUEUES = [
  ['all', 'All'],
  ['waiting', 'Waiting'],
  ['unread', 'Unread'],
  ['unassigned', 'Unassigned'],
  ['mine', 'Mine'],
  ['open', 'Open'],
  ['pending', 'Pending'],
  ['resolved', 'Resolved'],
] as const

const CHANNEL_LABELS: Record<string, string> = {
  MESSENGER: 'Messenger',
  INSTAGRAM: 'Instagram',
  WHATSAPP: 'WhatsApp',
  TIKTOK: 'TikTok',
  WEBSITE: 'Website',
}

function OverviewCounts() {
  const query = useQuery({
    queryKey: ['inbox-overview'],
    queryFn: inboxApi.overview,
    staleTime: 30_000,
  })
  if (query.isPending) {
    return (
      <p className='text-sm text-muted-foreground' role='status'>
        Loading queue counts…
      </p>
    )
  }
  if (query.isError) {
    return (
      <InboxErrorState error={query.error} onRetry={() => query.refetch()} />
    )
  }
  const queues = query.data.queues
  const byChannel = query.data.byChannel ?? {}
  return (
    <div className='flex flex-col gap-3'>
      <div className='grid grid-cols-2 gap-2 sm:grid-cols-4'>
        {QUEUES.filter(
          ([key]) => key === 'all' || (queues?.[key] ?? 0) > 0,
        ).map(([key, label]) => (
          <div key={key} className='rounded-[4px] border bg-card px-3 py-2'>
            <p className='text-xs text-muted-foreground'>{label}</p>
            <p className='text-lg font-semibold leading-tight'>
              {cell(queues?.[key])}
            </p>
          </div>
        ))}
      </div>
      <div
        className='flex flex-wrap gap-2'
        aria-label='Conversations by channel'
      >
        {Object.keys(CHANNEL_LABELS)
          .filter((channel) => (byChannel[channel] ?? 0) > 0)
          .map((channel) => (
          <span
            key={channel}
            className='rounded-full border bg-card px-2.5 py-1 text-xs text-muted-foreground'
          >
            {CHANNEL_LABELS[channel]} · {cell(byChannel[channel] ?? 0)}
          </span>
        ))}
      </div>
    </div>
  )
}

function StaffPerformance() {
  const query = useQuery({
    queryKey: ['inbox-staff-performance'],
    queryFn: inboxApi.staffPerformance,
    staleTime: 60_000,
  })

  if (query.isPending) {
    return (
      <p className='text-sm text-muted-foreground' role='status'>
        Loading performance…
      </p>
    )
  }
  if (query.isError) {
    return (
      <InboxErrorState error={query.error} onRetry={() => query.refetch()} />
    )
  }
  if (query.data.length === 0) {
    return (
      <div className='flex flex-col items-center gap-2 rounded-[4px] border border-dashed p-6 text-center'>
        <TrendingUp className='size-6 text-muted-foreground' aria-hidden />
        <p className='text-sm font-medium'>No staff activity yet</p>
        <p className='text-sm text-muted-foreground'>
          Per-staff inbox activity will appear here once conversations are
          handled.
        </p>
      </div>
    )
  }

  return (
    <div className='min-h-0 overflow-auto rounded-[4px] border bg-card'>
      <table className='w-full min-w-[560px] text-sm'>
        <thead>
          <tr className='border-b text-left text-xs text-muted-foreground'>
            <th className='px-3 py-2 font-medium'>Staff</th>
            <th className='px-3 py-2 font-medium'>Assigned</th>
            <th className='px-3 py-2 font-medium'>Replies</th>
            <th className='px-3 py-2 font-medium'>Resolved</th>
            <th className='px-3 py-2 font-medium'>Avg response</th>
          </tr>
        </thead>
        <tbody>
          {query.data.map((row) => (
            <tr key={row.id || row.name} className='border-b last:border-0'>
              <td className='max-w-48 truncate px-3 py-2 font-medium'>
                {row.name}
              </td>
              <td className='px-3 py-2'>{cell(row.assigned)}</td>
              <td className='px-3 py-2'>{cell(row.replies)}</td>
              <td className='px-3 py-2'>{cell(row.resolved)}</td>
              <td className='px-3 py-2'>
                {row.avgResponseMinutes === undefined
                  ? ''
                  : `${Math.round(row.avgResponseMinutes)} min`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function PerformanceBody() {
  return (
    <div className='flex min-h-0 flex-1 flex-col gap-4 overflow-auto'>
      <OverviewCounts />
      <StaffPerformance />
    </div>
  )
}

export function InboxPerformance() {
  return (
    <InboxShell title='Analytics & Performance'>
      <InboxGate>
        <PerformanceBody />
      </InboxGate>
    </InboxShell>
  )
}
