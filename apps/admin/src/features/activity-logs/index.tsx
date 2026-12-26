import { Fragment, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { format } from 'date-fns'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { ThemeSwitch } from '@/components/theme-switch'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { SearchableSelect } from '@/components/ui/searchable-select'
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table'
import { activityLogsApi } from './api'
import { useDebouncedValue } from '@/lib/use-debounced-value'

export function ActivityLogs() {
  const [search, setSearch] = useState('')
  const debouncedSearch = useDebouncedValue(search)
  const [actor, setActor] = useState('')
  const [category, setCategory] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [page, setPage] = useState(1)
  const [openId, setOpenId] = useState<string | null>(null)

  const { data: actors = [] } = useQuery({
    queryKey: ['activity-log-actors'],
    queryFn: activityLogsApi.actors,
  })
  const { data: categories = [] } = useQuery({
    queryKey: ['activity-log-categories'],
    queryFn: activityLogsApi.categories,
  })
  const { data, isLoading, isError } = useQuery({
    queryKey: ['activity-logs', debouncedSearch, actor, category, from, to, page],
    queryFn: () =>
      activityLogsApi.list({
        search: debouncedSearch || undefined,
        actorUserId: actor || undefined,
        category: category || undefined,
        from: from ? new Date(from).toISOString() : undefined,
        to: to ? new Date(`${to}T23:59:59`).toISOString() : undefined,
        page,
        perPage: 25,
      }),
  })

  const reset = (fn: () => void) => () => { fn(); setPage(1) }

  return (
    <>
      <Header>
        <div className='ms-auto flex items-center gap-2'>
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </Header>
      <Main>
        <h1 className='text-lg font-semibold'>Activity Logs</h1>
        <div className='mt-3 flex flex-wrap items-center gap-2'>
          <Input
            className='h-8 w-56'
            placeholder='Search who or what…'
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1) }}
          />
          <SearchableSelect
            options={[{ id: '', label: 'All users' }, ...actors.map((a) => ({
              id: a.userId, label: a.name, subLabel: a.email ?? undefined,
            }))]}
            value={actor}
            onChange={(v) => reset(() => setActor(v))()}
            placeholder='All users'
            searchPlaceholder='Search users…'
            triggerClassName='h-8 w-44'
          />
          <SearchableSelect
            options={[{ id: '', label: 'All categories' }, ...categories.map((c) => ({
              id: c.category, label: c.category, subLabel: String(c.count),
            }))]}
            value={category}
            onChange={(v) => reset(() => setCategory(v))()}
            placeholder='All categories'
            searchPlaceholder='Search categories…'
            triggerClassName='h-8 w-44'
          />
          <Input type='date' className='h-8 w-36' value={from}
            onChange={(e) => { setFrom(e.target.value); setPage(1) }} aria-label='From date' />
          <Input type='date' className='h-8 w-36' value={to}
            onChange={(e) => { setTo(e.target.value); setPage(1) }} aria-label='To date' />
        </div>

        <div className='mt-3 overflow-x-auto rounded-md border'>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className='w-36'>When</TableHead>
                <TableHead className='w-44'>Who</TableHead>
                <TableHead>What</TableHead>
                <TableHead className='w-28'>Category</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading && (
                <TableRow><TableCell colSpan={4} className='text-muted-foreground'>Loading…</TableCell></TableRow>
              )}
              {isError && (
                <TableRow><TableCell colSpan={4} className='text-destructive'>Could not load activity logs.</TableCell></TableRow>
              )}
              {!isLoading && data?.items.length === 0 && (
                <TableRow><TableCell colSpan={4} className='text-muted-foreground'>No activity found.</TableCell></TableRow>
              )}
              {data?.items.map((item, index) => {
                const day = format(new Date(item.createdAt), 'dd MMM yyyy')
                const prev = data.items[index - 1]
                const prevDay = prev
                  ? format(new Date(prev.createdAt), 'dd MMM yyyy')
                  : null
                const showDay = day !== prevDay
                const showEmail =
                  !!item.actorEmail &&
                  (showDay || prev?.actorEmail !== item.actorEmail)
                return (
                <Fragment key={item.id}>
                  {showDay && (
                    <TableRow className='bg-muted/40 hover:bg-muted/40'>
                      <TableCell colSpan={4} className='py-1.5 text-xs font-semibold text-muted-foreground'>
                        {day}
                      </TableCell>
                    </TableRow>
                  )}
                  <TableRow
                    key={item.id}
                    className='cursor-pointer'
                    onClick={() => setOpenId(openId === item.id ? null : item.id)}
                  >
                    <TableCell className='whitespace-nowrap text-xs'>
                      {format(new Date(item.createdAt), 'dd MMM, h:mm a')}
                    </TableCell>
                    <TableCell>
                      <div className='flex items-center gap-2'>
                        <span
                          aria-hidden
                          className='flex size-7 shrink-0 items-center justify-center rounded-full bg-primary-soft text-[11px] font-semibold text-primary-ink'
                        >
                          {(item.actorName || '?').trim().charAt(0).toUpperCase()}
                        </span>
                        <div className='min-w-0'>
                          <div className='truncate text-sm'>{item.actorName}</div>
                          {showEmail && (
                            <div className='truncate text-xs text-muted-foreground'>{item.actorEmail}</div>
                          )}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className='text-sm'>
                      {item.summary}
                      {item.entityLabel && (
                        <span className='text-muted-foreground'> · {item.entityLabel}</span>
                      )}
                    </TableCell>
                    <TableCell><Badge variant='secondary'>{item.category}</Badge></TableCell>
                  </TableRow>
                  {openId === item.id && (
                    <TableRow key={`${item.id}-detail`}>
                      <TableCell colSpan={4} className='bg-muted/40 text-xs'>
                        <div>{item.action}{item.path ? ` · ${item.method ?? ''} ${item.path}` : ''}</div>
                        {item.entityId && <div>Entity: {item.entityType} {item.entityId}</div>}
                        {item.ipAddress && <div>IP: {item.ipAddress}</div>}
                        {item.metadata && (
                          <pre className='mt-1 overflow-x-auto whitespace-pre-wrap'>
                            {JSON.stringify(item.metadata, null, 2)}
                          </pre>
                        )}
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
                )
              })}
            </TableBody>
          </Table>
        </div>

        <div className='mt-3 flex items-center justify-between text-sm text-muted-foreground'>
          <span>{data ? `${data.total} events` : ''}</span>
          <div className='flex items-center gap-2'>
            <Button variant='outline' size='sm' disabled={page <= 1}
              onClick={() => setPage(page - 1)}>Previous</Button>
            <span>Page {page}{data ? ` of ${Math.max(1, data.totalPages)}` : ''}</span>
            <Button variant='outline' size='sm'
              disabled={!data || page >= data.totalPages}
              onClick={() => setPage(page + 1)}>Next</Button>
          </div>
        </div>
      </Main>
    </>
  )
}
