import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { apiClient } from '@/lib/api-client'
import { classifyApiError } from '@/lib/api-error'
import { ALL_COURIERS } from '@/features/dispatch/data/data'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { GlobalSearchBar } from '@/components/global-search-bar'
import { ThemeSwitch } from '@/components/theme-switch'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { DataTablePagination } from '@/components/data-table-pagination'
import { Pencil } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import type { PaginationState } from '@tanstack/react-table'

const shipmentsApi = {
  list: (q: any) => apiClient.get('/shipments', { params: q }),
  upsert: (orderId: string, d: any) => apiClient.put(`/shipments/order/${orderId}`, d),
}

const SHIPMENT_STATUS_LABELS: Record<string, string> = {
  pending: 'Pending',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
}

// The API returns `allowedTransitions` per shipment (derived from the
// same transition table the backend enforces), so the dialog renders
// [current, ...allowed] and never offers a status the API would 400.
interface ShipmentRow {
  id: string
  orderId: string
  order?: { displayId?: string } | null
  courier?: string | null
  trackingNo?: string | null
  status?: string | null
  allowedTransitions?: string[]
}

function statusOptionsFor(row: ShipmentRow): string[] {
  const options = [row.status || 'pending', ...(row.allowedTransitions ?? [])]
  return [...new Set(options)]
}

function shipmentStatusLabel(status?: string | null): string {
  if (!status) return '—'
  return SHIPMENT_STATUS_LABELS[status] ?? status.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

interface ShipmentMeta {
  total: number
  page: number
  perPage: number
  totalPages: number
}

export function Shipments() {
  const queryClient = useQueryClient()
  const [pagination, setPagination] = useState<PaginationState>({ pageIndex: 0, pageSize: 10 })
  const [editShipment, setEditShipment] = useState<ShipmentRow | null>(null)
  const [form, setForm] = useState({ trackingNo: '', courier: '', status: '' })

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['shipments', pagination],
    queryFn: () => shipmentsApi.list({ page: pagination.pageIndex + 1, perPage: pagination.pageSize }).then(r => r.data),
  })

  const upsertMut = useMutation({
    mutationFn: ({ orderId, data }: { orderId: string; data: any }) => shipmentsApi.upsert(orderId, data),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['shipments'] }); setEditShipment(null); toast.success('Saved') },
    onError: (e: unknown) => toast.error(classifyApiError(e).message),
  })

  const shipments = (data as any)?.data || []
  const meta = (data as any)?.meta as ShipmentMeta | undefined

  // Fixed courier list (same as dispatch); keep a stored legacy free-text
  // courier selectable so existing rows stay editable.
  const courierOptions = [
    ...ALL_COURIERS,
    ...(editShipment?.courier && !ALL_COURIERS.some(c => c.value === editShipment.courier)
      ? [{ value: editShipment.courier as string, label: editShipment.courier, color: '' }]
      : []),
  ]

  return (
    <>
      <Header fixed><GlobalSearchBar className='me-auto' /><ThemeSwitch /><ProfileDropdown /></Header>
      <Main className='flex flex-1 flex-col gap-6'>
        <div><h2 className='text-2xl font-bold tracking-tight'>Shipments</h2><p className='text-muted-foreground'>Manage order shipments.</p></div>
        <Card><CardContent className='p-0'>
          <Table>
            <TableHeader><TableRow><TableHead>Order</TableHead><TableHead>Courier</TableHead><TableHead>Tracking #</TableHead><TableHead>Status</TableHead><TableHead>Actions</TableHead></TableRow></TableHeader>
            <TableBody>
              {isLoading ? <TableRow><TableCell colSpan={5} className='text-center py-8'><EcoMateLoader size='md' className='mx-auto' /></TableCell></TableRow> :
               isError && !data ? <TableRow><TableCell colSpan={5} className='text-center py-8'><p className='text-sm text-destructive mb-2'>{classifyApiError(error).message}</p><Button variant='outline' size='sm' onClick={() => refetch()}>Retry</Button></TableCell></TableRow> :
               shipments.length ? shipments.map((s: ShipmentRow) => (
                <TableRow key={s.id}>
                  <TableCell className='font-mono text-sm'>{s.order?.displayId || s.orderId?.slice(0,8) || '—'}</TableCell>
                  <TableCell>{s.courier || '—'}</TableCell>
                  <TableCell className='font-mono text-sm'>{s.trackingNo || '—'}</TableCell>
                  <TableCell><Badge variant='outline'>{shipmentStatusLabel(s.status)}</Badge></TableCell>
                  <TableCell>
                    <Button variant='ghost' size='icon' className='h-7 w-7' aria-label='Edit shipment' onClick={() => { setEditShipment(s); setForm({ trackingNo: s.trackingNo || '', courier: s.courier || '', status: s.status || 'pending' }) }}>
                      <Pencil className='h-3.5 w-3.5' />
                    </Button>
                  </TableCell>
                </TableRow>
              )) : <TableRow><TableCell colSpan={5} className='text-center py-8 text-muted-foreground'>No shipments yet</TableCell></TableRow>}
            </TableBody>
          </Table>
          <DataTablePagination
            page={pagination.pageIndex + 1}
            totalPages={meta?.totalPages ?? 1}
            total={meta?.total ?? 0}
            onPageChange={(page) => setPagination((prev) => ({ ...prev, pageIndex: page - 1 }))}
          />
        </CardContent></Card>
      </Main>

      <Dialog open={!!editShipment} onOpenChange={() => setEditShipment(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Update Shipment</DialogTitle></DialogHeader>
          <div className='space-y-3 py-2'>
            <div>
              <Label>Courier</Label>
              <Select value={form.courier || 'none'} onValueChange={(v) => setForm({ ...form, courier: v === 'none' ? '' : v })}>
                <SelectTrigger><SelectValue placeholder='Select courier' /></SelectTrigger>
                <SelectContent>
                  <SelectItem value='none'>— None —</SelectItem>
                  {courierOptions.map((c) => (
                    <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div><Label>Tracking Number</Label><Input value={form.trackingNo} onChange={e => setForm({ ...form, trackingNo: e.target.value })} placeholder='TRK123456' /></div>
            <div><Label>Status</Label><select className='w-full rounded-md border px-3 py-2 text-sm bg-background' value={form.status} onChange={e => setForm({ ...form, status: e.target.value })}>
              {editShipment && statusOptionsFor(editShipment).map((status) => (
                <option key={status} value={status}>{shipmentStatusLabel(status)}</option>
              ))}
            </select></div>
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => setEditShipment(null)}>Cancel</Button>
            <Button onClick={() => {
              if (!editShipment) return
              // Omit `status` when unchanged — the backend rejects
              // same-status updates (400), so an untouched status must
              // never be resubmitted.
              const payload: { trackingNo: string; courier: string; status?: string } = {
                trackingNo: form.trackingNo,
                courier: form.courier,
              }
              if (form.status !== (editShipment.status || 'pending')) payload.status = form.status
              upsertMut.mutate({ orderId: editShipment.orderId, data: payload })
            }}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
