import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Plus, Search } from 'lucide-react'
import { apiClient } from '@/lib/api-client'
import { invalidateInventoryStockQueries } from './utils/invalidate-inventory'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { EcoMateLoader } from '@/assets/ecomate-loader'

interface ProductHit {
  id: string
  name: string
  sku?: string | null
  type?: string | null
}
interface VariantHit {
  id: string
  sku?: string | null
  attributeValues?: Array<{ attributeValue?: { value?: string } }>
}
interface PhysicalRow {
  variantId?: string | null
  quantity: number
  reservedQuantity: number
}

/** Available to reserve = on hand − already reserved, floored at 0. */
export function availableToReserve(rows: PhysicalRow[] | null | undefined): number {
  return (rows ?? []).reduce(
    (sum, r) => sum + Math.max(0, Number(r.quantity ?? 0) - Number(r.reservedQuantity ?? 0)),
    0,
  )
}

export function reservationError(input: {
  productId: string | null
  needsVariant: boolean
  variantId: string | null
  warehouseId: string
  quantity: string
  available: number | null
}): string {
  if (!input.productId) return 'Pick a product.'
  if (input.needsVariant && !input.variantId) return 'Pick a variant.'
  if (!input.warehouseId) return 'Pick a warehouse.'
  const qty = Number(input.quantity)
  if (!input.quantity.trim() || !Number.isInteger(qty) || qty < 1)
    return 'Quantity must be a whole number of at least 1.'
  if (input.available != null && qty > input.available)
    return `Only ${input.available} available in this warehouse.`
  return ''
}

function variantLabel(v: VariantHit): string {
  const attrs = (v.attributeValues ?? [])
    .map((av) => av.attributeValue?.value)
    .filter(Boolean)
    .join(' / ')
  return [attrs, v.sku].filter(Boolean).join(' · ') || v.id
}

/**
 * Manual reservation create: product (+variant) → warehouse → quantity,
 * capped live at available physical stock. One idempotency key per
 * dialog session + pending-disable, so double-clicks/retries reserve once.
 */
export function CreateReservationDialog({ warehouses }: { warehouses: Array<{ id: string; name: string }> }) {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [debounced, setDebounced] = useState('')
  const [product, setProduct] = useState<ProductHit | null>(null)
  const [variantId, setVariantId] = useState<string | null>(null)
  const [warehouseId, setWarehouseId] = useState('')
  const [quantity, setQuantity] = useState('')
  const [note, setNote] = useState('')
  const idempotencyKey = useRef('')

  useEffect(() => {
    const t = setTimeout(() => setDebounced(search.trim()), 300)
    return () => clearTimeout(t)
  }, [search])

  useEffect(() => {
    if (open && !warehouseId && warehouses.length === 1) setWarehouseId(warehouses[0].id)
  }, [open, warehouses, warehouseId])

  const { data: hits, isLoading: searching } = useQuery<ProductHit[]>({
    queryKey: ['reservation-product-search', debounced],
    queryFn: () =>
      apiClient
        .get('/products', { params: { search: debounced, perPage: 10 } })
        .then((r) => r.data?.data || r.data || []),
    enabled: open && !product && debounced.length >= 2,
    staleTime: 15_000,
  })

  const { data: detail } = useQuery({
    queryKey: ['reservation-product-detail', product?.id],
    queryFn: () => apiClient.get(`/products/${product!.id}`).then((r) => r.data),
    enabled: !!product,
    staleTime: 15_000,
  })
  const variants: VariantHit[] = detail?.variants ?? []
  const needsVariant = product?.type === 'variable' || variants.length > 1

  const { data: physical } = useQuery<PhysicalRow[]>({
    queryKey: ['reservation-physical', product?.id, variantId, warehouseId],
    queryFn: () =>
      apiClient
        .get('/inventory/physical', {
          params: { productId: product!.id, warehouseId },
        })
        .then((r) => r.data?.data || r.data || []),
    enabled: !!product && !!warehouseId && (!needsVariant || !!variantId),
    staleTime: 5_000,
  })
  const available = useMemo(() => {
    if (!physical) return null
    const rows = physical.filter((r) => (r.variantId ?? null) === (variantId ?? null))
    return availableToReserve(rows)
  }, [physical, variantId])

  const error = reservationError({
    productId: product?.id ?? null,
    needsVariant,
    variantId,
    warehouseId,
    quantity,
    available,
  })

  const mut = useMutation({
    mutationFn: () =>
      apiClient.post('/inventory/physical/reservations', {
        productId: product!.id,
        ...(variantId ? { variantId } : {}),
        warehouseId,
        quantity: Number(quantity),
        ...(note.trim() ? { note: note.trim() } : {}),
        idempotencyKey: idempotencyKey.current,
      }),
    onSuccess: () => {
      invalidateInventoryStockQueries(queryClient)
      toast.success('Reservation created')
      setOpen(false)
      reset()
    },
    onError: (e: any) =>
      toast.error(e?.response?.data?.message || 'Failed to create reservation'),
  })

  const reset = () => {
    setSearch('')
    setDebounced('')
    setProduct(null)
    setVariantId(null)
    setQuantity('')
    setNote('')
  }

  const openDialog = () => {
    idempotencyKey.current =
      globalThis.crypto?.randomUUID?.() ?? `res-${Date.now()}-${Math.random().toString(36).slice(2)}`
    setOpen(true)
  }

  return (
    <>
      <Button size='sm' className='rounded-[4px]' onClick={openDialog}>
        <Plus className='h-4 w-4 mr-1' /> New reservation
      </Button>
      <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) reset() }}>
        <DialogContent className='max-w-lg rounded-[6px]'>
          <DialogHeader>
            <DialogTitle>New reservation</DialogTitle>
          </DialogHeader>
          <div className='space-y-3'>
            {!product ? (
              <>
                <div className='relative'>
                  <Search className='absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground' />
                  <Input
                    autoFocus
                    aria-label='Search products'
                    placeholder='Product name or SKU…'
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    className='h-9 pl-8 text-sm rounded-[4px]'
                  />
                </div>
                {debounced.length < 2 ? (
                  <p className='text-xs text-muted-foreground'>Type at least 2 characters.</p>
                ) : searching ? (
                  <div className='py-4'><EcoMateLoader size='md' className='mx-auto' /></div>
                ) : (hits ?? []).length === 0 ? (
                  <p className='py-2 text-center text-sm text-muted-foreground'>No products match.</p>
                ) : (
                  <div className='max-h-64 overflow-y-auto space-y-1'>
                    {(hits ?? []).map((p) => (
                      <button
                        key={p.id}
                        type='button'
                        onClick={() => { setProduct(p); setVariantId(null) }}
                        className='flex w-full items-center justify-between gap-2 rounded-[4px] border border-border/60 px-2.5 py-2 text-left hover:bg-muted/40'
                      >
                        <span className='truncate text-sm font-medium'>{p.name}</span>
                        <span className='shrink-0 text-xs text-muted-foreground'>{p.sku ?? ''}</span>
                      </button>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <>
                <div className='flex items-center justify-between gap-2 rounded-[4px] border border-border/60 px-2.5 py-2'>
                  <span className='truncate text-sm font-medium'>
                    {product.name}
                    {product.sku ? <span className='text-muted-foreground'> · {product.sku}</span> : null}
                  </span>
                  <Button variant='ghost' size='sm' onClick={() => { setProduct(null); setVariantId(null) }}>
                    Change
                  </Button>
                </div>

                {needsVariant && (
                  <div className='space-y-1'>
                    <Label className='text-xs'>Variant</Label>
                    <Select value={variantId ?? ''} onValueChange={setVariantId}>
                      <SelectTrigger className='h-9 rounded-[4px]' aria-label='Variant'>
                        <SelectValue placeholder='Pick variant' />
                      </SelectTrigger>
                      <SelectContent>
                        {variants.map((v) => (
                          <SelectItem key={v.id} value={v.id}>{variantLabel(v)}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}

                <div className='grid grid-cols-2 gap-3'>
                  <div className='space-y-1'>
                    <Label className='text-xs'>Warehouse</Label>
                    <Select value={warehouseId} onValueChange={setWarehouseId}>
                      <SelectTrigger className='h-9 rounded-[4px]' aria-label='Warehouse'>
                        <SelectValue placeholder='Pick warehouse' />
                      </SelectTrigger>
                      <SelectContent>
                        {warehouses.map((w) => (
                          <SelectItem key={w.id} value={w.id}>{w.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className='space-y-1'>
                    <Label htmlFor='reservation-quantity' className='text-xs'>
                      Quantity{available != null ? ` · ${available} available` : ''}
                    </Label>
                    <Input
                      id='reservation-quantity'
                      type='number'
                      min={1}
                      step={1}
                      value={quantity}
                      onChange={(e) => setQuantity(e.target.value)}
                      className='h-9 rounded-[4px]'
                    />
                  </div>
                </div>

                <div className='space-y-1'>
                  <Label htmlFor='reservation-note' className='text-xs'>Note (optional)</Label>
                  <Input
                    id='reservation-note'
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    maxLength={200}
                    className='h-9 rounded-[4px]'
                  />
                </div>

                {error ? <p className='text-xs font-medium text-destructive'>{error}</p> : null}

                <div className='flex justify-end gap-2'>
                  <Button variant='outline' onClick={() => setOpen(false)}>Cancel</Button>
                  <Button
                    disabled={!!error || mut.isPending}
                    onClick={() => { if (!mut.isPending) mut.mutate() }}
                  >
                    {mut.isPending ? 'Reserving…' : 'Reserve'}
                  </Button>
                </div>
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
