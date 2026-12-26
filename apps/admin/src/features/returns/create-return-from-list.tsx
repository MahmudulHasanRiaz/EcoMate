import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Plus, Search } from 'lucide-react'
import { ordersApi } from '@/features/orders/api'
import { CreateReturnDialog } from '@/features/orders/components/create-return-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { EcoMateLoader } from '@/assets/ecomate-loader'

export interface PickableOrder {
  id: string
  displayId: string
  kind?: string | null
  total?: number | string | null
  customerFirstName?: string | null
  customerLastName?: string | null
  guestName?: string | null
  customerPhone?: string | null
  guestPhone?: string | null
  status?: { name?: string } | null
  items?: unknown[] | null
  hasActiveReturn?: boolean
}

/** Only sale orders can spawn a staff return — never a return/exchange leg. */
export function eligibleOrders(rows: PickableOrder[] | null | undefined): PickableOrder[] {
  return (rows ?? []).filter((o) => o?.id && (!o.kind || o.kind === 'SALE'))
}

export function orderPickerError(search: string, pickedId: string | null): string {
  if (!search.trim()) return 'Search by order ID, name or phone.'
  if (search.trim().length < 2) return 'Type at least 2 characters.'
  if (!pickedId) return 'Pick an order to continue.'
  return ''
}

function customerLabel(o: PickableOrder): string {
  const name =
    [o.customerFirstName, o.customerLastName].filter(Boolean).join(' ') || o.guestName || ''
  const phone = o.customerPhone || o.guestPhone || ''
  return [name, phone].filter(Boolean).join(' · ')
}

/**
 * List-level return creation: search → pick order → the ONE staff
 * CreateReturnDialog (same guards/idempotency as the order page).
 * Picking loads the full order first (items/prices the dialog needs);
 * rows disable while that load is in flight so a double-click cannot
 * open two dialogs or double-submit.
 */
export function CreateReturnFromList() {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [debounced, setDebounced] = useState('')
  const [picked, setPicked] = useState<PickableOrder | null>(null)
  const [touched, setTouched] = useState(false)

  useEffect(() => {
    const t = setTimeout(() => setDebounced(search.trim()), 300)
    return () => clearTimeout(t)
  }, [search])

  const searching = open && !picked && debounced.length >= 2
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['return-order-picker', debounced],
    queryFn: () =>
      ordersApi.list({ search: debounced, kind: 'SALE', page: 1, perPage: 10 }).then((r) => r.data),
    enabled: searching,
    staleTime: 15_000,
  })
  const rows = eligibleOrders(data?.data as PickableOrder[] | undefined)

  const detail = useQuery({
    queryKey: ['return-order-detail', picked?.id],
    queryFn: () => ordersApi.get(picked!.id).then((r) => r.data),
    enabled: !!picked,
    staleTime: 15_000,
  })

  const closeAll = () => {
    setOpen(false)
    setPicked(null)
    setSearch('')
    setDebounced('')
    setTouched(false)
  }

  const error = touched ? orderPickerError(search, picked?.id ?? null) : ''

  return (
    <>
      <Button size='sm' className='rounded-[4px]' onClick={() => setOpen(true)}>
        <Plus className='h-4 w-4 mr-1' /> New return
      </Button>

      <Dialog open={open && !picked} onOpenChange={(o) => { if (!o) closeAll() }}>
        <DialogContent className='max-w-lg rounded-[6px]'>
          <DialogHeader>
            <DialogTitle>Create return</DialogTitle>
          </DialogHeader>
          <div className='space-y-3'>
            <div className='relative'>
              <Search className='absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground' />
              <Input
                autoFocus
                aria-label='Search orders'
                placeholder='Order ID, name or phone…'
                value={search}
                onChange={(e) => { setSearch(e.target.value); setTouched(true) }}
                className='h-9 pl-8 text-sm rounded-[4px]'
              />
            </div>
            {error && debounced.length < 2 ? (
              <p className='text-xs text-muted-foreground'>{error}</p>
            ) : null}

            {searching && isLoading ? (
              <div className='py-6'><EcoMateLoader size='md' className='mx-auto' /></div>
            ) : searching && isError ? (
              <div className='py-4 text-center space-y-2'>
                <p className='text-sm text-destructive'>Could not search orders.</p>
                <Button variant='outline' size='sm' onClick={() => refetch()}>Retry</Button>
              </div>
            ) : searching && rows.length === 0 ? (
              <p className='py-4 text-center text-sm text-muted-foreground'>No sale orders match.</p>
            ) : (
              <div className='max-h-80 overflow-y-auto space-y-1'>
                {rows.map((o) => (
                  <button
                    key={o.id}
                    type='button'
                    disabled={detail.isFetching}
                    onClick={() => setPicked(o)}
                    className='flex w-full items-center justify-between gap-2 rounded-[4px] border border-border/60 px-2.5 py-2 text-left hover:bg-muted/40 disabled:opacity-50'
                  >
                    <span className='min-w-0'>
                      <span className='block font-mono text-xs font-bold'>{o.displayId}</span>
                      <span className='block truncate text-xs text-muted-foreground'>
                        {customerLabel(o) || '—'}
                        {o.hasActiveReturn ? ' · return in progress' : ''}
                      </span>
                    </span>
                    <span className='shrink-0 text-xs text-muted-foreground'>
                      {o.status?.name ?? ''}
                      {o.total != null ? ` · ৳${Number(o.total).toFixed(0)}` : ''}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {picked && detail.isLoading ? (
        <Dialog open onOpenChange={(o) => { if (!o) closeAll() }}>
          <DialogContent className='max-w-sm rounded-[6px]'>
            <DialogHeader><DialogTitle>{picked.displayId}</DialogTitle></DialogHeader>
            <div className='py-6'><EcoMateLoader size='md' className='mx-auto' /></div>
          </DialogContent>
        </Dialog>
      ) : picked && detail.isError ? (
        <Dialog open onOpenChange={(o) => { if (!o) closeAll() }}>
          <DialogContent className='max-w-sm rounded-[6px]'>
            <DialogHeader><DialogTitle>{picked.displayId}</DialogTitle></DialogHeader>
            <div className='py-4 text-center space-y-2'>
              <p className='text-sm text-destructive'>Could not load this order.</p>
              <div className='flex justify-center gap-2'>
                <Button variant='outline' size='sm' onClick={() => setPicked(null)}>Back</Button>
                <Button size='sm' onClick={() => detail.refetch()}>Retry</Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      ) : picked && detail.data ? (
        <CreateReturnDialog
          order={detail.data}
          open
          onClose={() => setPicked(null)}
          onCreated={closeAll}
        />
      ) : null}
    </>
  )
}
