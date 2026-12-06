import { useQuery } from '@tanstack/react-query'
import { TrendingUp } from 'lucide-react'
import { inboxApi } from './api'
import { InboxErrorState, InboxGate, InboxShell } from './shared'

function cell(value?: number): string {
  return value === undefined ? '—' : value.toLocaleString()
}

function PerformanceBody() {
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
      <div className='flex flex-col items-center gap-2 rounded-md border border-dashed p-6 text-center'>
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
    <div className='min-h-0 flex-1 overflow-auto rounded-md border bg-card'>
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
                  ? '—'
                  : `${Math.round(row.avgResponseMinutes)} min`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function InboxPerformance() {
  return (
    <InboxShell title='Performance'>
      <InboxGate>
        <PerformanceBody />
      </InboxGate>
    </InboxShell>
  )
}
