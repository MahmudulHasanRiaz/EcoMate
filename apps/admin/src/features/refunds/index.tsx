import { useState } from 'react'
import { PageInfo } from '@/components/page-info'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { refundsApi } from './api'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Download, Undo2 } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import { DataTablePagination } from '@/components/data-table-pagination'
import { classifyApiError } from '@/lib/api-error'
import { downloadCsv, toCsv } from '@/lib/csv'
import { formatDate, formatMoney, humanizeEnum } from '@/lib/format'
import { Checkbox } from '@/components/ui/checkbox'

interface RefundRow {
  id: string
  amount: number
  orderId: string
  reason?: string | null
  status: string
  createdAt?: string | null
  order?: { displayId?: string } | null
}

interface RefundsListResponse {
  data: RefundRow[]
  meta?: { total: number; page: number; perPage: number; totalPages: number }
}

/**
 * Refunds ledger (D-B: read-only). Refunds are recorded from the payment
 * ledger — select PAID rows there and hit Refund — so this menu never creates
 * rows itself. The deep-link below carries an optional order number (`?order=`)
 * that prefills the payment-list search.
 */
export function Refunds() {
  const queryClient = useQueryClient()
  const [orderPrefill, setOrderPrefill] = useState('')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<string[]>([])
  const perPage = 10

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['refunds', page],
    queryFn: () => refundsApi.list({ page, perPage }).then((r) => r.data as RefundsListResponse),
  })

  const statusMut = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) => refundsApi.updateStatus(id, status),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['refunds'] }); toast.success('Updated') },
    onError: (e: unknown) => toast.error((e as { response?: { data?: { message?: string } } })?.response?.data?.message || 'Failed to update refund'),
  })

  const refunds: RefundRow[] = data?.data || []
  const meta = data?.meta
  const deepLink = orderPrefill.trim()
    ? `/op/payments?order=${encodeURIComponent(orderPrefill.trim())}`
    : '/op/payments'

  return (
    <>
      <Header fixed><GlobalSearchBar className='me-auto' /><ThemeSwitch /><ProfileDropdown /></Header>
      <Main className='flex flex-1 flex-col gap-6'>
        <div className='flex items-end justify-between gap-4'>
          <h2 className='flex items-center gap-2 text-2xl font-bold tracking-tight'>Refunds<PageInfo text='Refund ledger — new refunds are recorded from the payment list.' /></h2>
          <div className='flex items-center gap-2'>
            <Input
              aria-label='Order number'
              value={orderPrefill}
              onChange={(e) => setOrderPrefill(e.target.value)}
              placeholder='Order number (optional)'
              className='h-8 w-48 text-xs'
            />
            <Button variant='outline' size='sm' disabled={refunds.length === 0}
              onClick={() => {
                const rows = selected.length ? refunds.filter((r) => selected.includes(r.id)) : refunds
                downloadCsv('refunds.csv', toCsv(
                  ['Order', 'Amount', 'Reason', 'Status', 'Date'],
                  rows.map((r) => [r.order?.displayId || r.orderId, r.amount, r.reason ?? '', r.status, String(r.createdAt ?? '').slice(0, 10)]),
                ))
              }}>
              <Download className='h-4 w-4 mr-1' aria-hidden /> Export
            </Button>
            <a href={deepLink}>
              <Button size='sm'><Undo2 className='h-4 w-4 mr-1' /> Refund from payment list</Button>
            </a>
          </div>
        </div>
        {isError && !!data && (
          <div className='flex items-center justify-between gap-3 rounded-[4px] border border-destructive/40 bg-destructive/5 px-3 py-2'>
            <p className='text-sm text-destructive'>{classifyApiError(error).message} Showing stale data.</p>
            <Button variant='outline' size='sm' onClick={() => refetch()}>Retry</Button>
          </div>
        )}
        {selected.length > 0 && (
          <div className='flex items-center gap-2 rounded-[4px] border border-border/60 bg-muted/30 px-3 py-2'>
            <span className='text-xs text-muted-foreground'>{selected.length} selected</span>
            <Button variant='ghost' size='sm' className='h-7 text-xs' aria-label='Clear selection' onClick={() => setSelected([])}>Clear</Button>
          </div>
        )}
        <Card><CardContent className='p-0'>
          <Table>
            <TableHeader><TableRow><TableHead className='w-10'>
              <Checkbox aria-label='Select all refunds' checked={refunds.length > 0 && selected.length === refunds.length}
                onCheckedChange={() => setSelected(selected.length === refunds.length ? [] : refunds.map((r) => r.id))} />
            </TableHead><TableHead>Amount</TableHead><TableHead>Order</TableHead><TableHead>Reason</TableHead><TableHead>Status</TableHead><TableHead>Date</TableHead><TableHead>Actions</TableHead></TableRow></TableHeader>
            <TableBody>
              {isLoading ? <TableRow><TableCell colSpan={7} className='text-center py-8'><EcoMateLoader size='md' className='mx-auto' /></TableCell></TableRow> :
               isError && !data ? <TableRow><TableCell colSpan={7} className='text-center py-8'>
                  <p className='text-sm text-destructive mb-2'>{classifyApiError(error).message}</p>
                  <Button variant='outline' size='sm' onClick={() => refetch()}>Retry</Button>
                </TableCell></TableRow> :
               refunds.length ? refunds.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>
                    <Checkbox aria-label={`Select refund for order ${r.order?.displayId || r.orderId}`}
                      checked={selected.includes(r.id)}
                      onCheckedChange={() => setSelected((prev) => prev.includes(r.id) ? prev.filter((i) => i !== r.id) : [...prev, r.id])} />
                  </TableCell>
                  <TableCell className='font-medium tabular-nums'>{formatMoney(Number(r.amount), 2)}</TableCell>
                  <TableCell className='font-mono text-sm'>{r.order?.displayId || r.orderId?.slice(0, 8) || '—'}</TableCell>
                  <TableCell className='text-sm max-w-48 truncate' title={r.reason || undefined}>{r.reason || '—'}</TableCell>
                  <TableCell>
                    <Badge className={r.status === 'approved' ? 'bg-green-500' : r.status === 'rejected' ? 'bg-destructive' : r.status === 'completed' ? 'bg-blue-500' : ''}>{humanizeEnum(r.status)}</Badge>
                  </TableCell>
                  <TableCell className='text-xs text-muted-foreground'>{r.createdAt ? formatDate(r.createdAt) : '—'}</TableCell>
                  <TableCell className='flex gap-1'>
                    {r.status === 'pending' && <Button variant='outline' size='sm' className='h-7 text-xs text-green-600' onClick={() => statusMut.mutate({ id: r.id, status: 'approved' })}>Approve</Button>}
                    {r.status === 'pending' && <Button variant='outline' size='sm' className='h-7 text-xs text-destructive' onClick={() => statusMut.mutate({ id: r.id, status: 'rejected' })}>Reject</Button>}
                    {r.status === 'approved' && <Button variant='outline' size='sm' className='h-7 text-xs' onClick={() => statusMut.mutate({ id: r.id, status: 'completed' })}>Complete</Button>}
                  </TableCell>
                </TableRow>
              )) : <TableRow><TableCell colSpan={7} className='text-center py-8 text-muted-foreground'>No refunds yet</TableCell></TableRow>}
            </TableBody>
          </Table>
        </CardContent></Card>
        {meta && (
          <DataTablePagination
            page={meta.page}
            totalPages={meta.totalPages}
            total={meta.total}
            onPageChange={setPage}
          />
        )}
      </Main>
    </>
  )
}
