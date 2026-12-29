import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ShoppingCart, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { ShoppingBag } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { apiClient } from '@/lib/api-client'
import { CHANNEL_LABELS, type ConversationDetail, type InboxChannel } from './api'
import { channelIdentityLabel } from './shared'
import {
  useProductSearch,
  type ProductOption,
} from './product-search'

type VariantOption = NonNullable<ProductOption['variants']>[number]

interface CartLine {
  productId: string
  variantId?: string
  name: string
  quantity: number
  price: number
}

const SOURCE_SLUG: Record<string, string | undefined> = {
  MESSENGER: 'facebook',
  INSTAGRAM: 'instagram',
  WHATSAPP: 'whatsapp',
  TIKTOK: 'tiktok',
  WEBSITE: undefined,
}

/**
 * Create a real order from the chat through the same POST /orders API
 * as the manual order form, attributed to this conversation's channel
 * and linked Sales Channels entity/account. Customer name/phone are
 * prefilled from the conversation; nothing is invented.
 */
export function CreateOrderDialog({
  conversation,
  open: controlledOpen,
  onOpenChange,
  prefillProduct,
}: {
  conversation: ConversationDetail
  /** Controlled open (used when opened from a collected product in chat). */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Product collected from the chat (SKU) — starts as the first line. */
  prefillProduct?: { productId: string; name: string; price: number } | null
}) {
  const queryClient = useQueryClient()
  const [internalOpen, setInternalOpen] = useState(false)
  const open = controlledOpen ?? internalOpen
  const setOpen = onOpenChange ?? setInternalOpen
  const [name, setName] = useState(conversation.customer.name ?? '')
  const [phone, setPhone] = useState(conversation.customer.phone ?? '')
  const [address, setAddress] = useState(conversation.customer.address ?? '')
  const [shippingCharge, setShippingCharge] = useState('0')
  const { search, setSearch, results, status } = useProductSearch(20, open)
  const [lines, setLines] = useState<CartLine[]>([])
  /** Product with several variants: pick one before it joins the cart. */
  const [pendingProduct, setPendingProduct] = useState<ProductOption | null>(null)

  useEffect(() => {
    if (!open) return
    setName(conversation.customer.name ?? conversation.customerName ?? '')
    setPhone(conversation.customer.phone ?? conversation.customerPhone ?? '')
    // Auto-fill what the conversation already knows: the delivery
    // address from the customer profile / last order. Staff can edit it.
    setAddress(conversation.customer.address ?? '')
    setLines(
      prefillProduct
        ? [
            {
              productId: prefillProduct.productId,
              name: prefillProduct.name,
              quantity: 1,
              price: prefillProduct.price,
            },
          ]
        : [],
    )
    setPendingProduct(null)
  }, [open, conversation])

  const addProduct = (product: ProductOption, variant?: VariantOption) => {
    const chosen = variant ?? product.variants?.[0]
    const price = Number(
      chosen?.salePrice ?? chosen?.price ?? product.salePrice ??
        product.basePrice ?? product.price ?? 0,
    ) || 0
    setLines((current) => {
      const existing = current.findIndex(
        (l) => l.productId === product.id && l.variantId === chosen?.id,
      )
      if (existing >= 0) {
        const next = [...current]
        next[existing] = { ...next[existing], quantity: next[existing].quantity + 1 }
        return next
      }
      return [
        ...current,
        {
          productId: product.id,
          variantId: chosen?.id,
          name: chosen?.name ? `${product.name} (${chosen.name})` : product.name,
          quantity: 1,
          price,
        },
      ]
    })
    setSearch('')
    setPendingProduct(null)
  }

  /** Tap a product: single variant (or none) joins at once; several
   * variants ask which one — never silently the first. */
  const pickProduct = (product: ProductOption) => {
    if ((product.variants?.length ?? 0) > 1) {
      setPendingProduct(product)
      return
    }
    addProduct(product)
  }

  const total =
    lines.reduce((sum, l) => sum + l.price * l.quantity, 0) +
    (Number(shippingCharge) || 0)

  // One idempotency key per create attempt (retry-safe);
  // rotated after a successful create.
  const idempotencyKeyRef = useRef<string | null>(null)
  const createMutation = useMutation({
    mutationFn: () => {
      const channel = conversation.channel as InboxChannel
      const entityName =
        conversation.salesChannelEntityName ?? conversation.accountName
      idempotencyKeyRef.current ??=
        globalThis.crypto?.randomUUID?.() ??
        `inbox-${Date.now()}-${Math.random().toString(36).slice(2)}`
      return apiClient
        .post('/orders', {
          idempotencyKey: idempotencyKeyRef.current,
          items: lines.map((l) => ({
            productId: l.productId,
            ...(l.variantId ? { variantId: l.variantId } : {}),
            quantity: l.quantity,
            price: l.price,
          })),
          shippingCharge: Number(shippingCharge) || 0,
          discount: 0,
          discountType: 'flat',
          channel: channel === 'WEBSITE' ? 'WEBSITE' : 'MESSAGING',
          ...(entityName ? { channelEntity: entityName } : {}),
          ...(SOURCE_SLUG[channel] ? { sourceSlug: SOURCE_SLUG[channel] } : {}),
          guestName: name.trim() || undefined,
          guestPhone: phone.trim() || undefined,
          ...(address.trim()
            ? { shippingAddress: { address: address.trim() } }
            : {}),
          paymentOptionType: 'CASH_ON_DELIVERY',
          officeNotes: `Created from Unified Inbox (${CHANNEL_LABELS[channel] ?? channel}${entityName ? ` · ${entityName}` : ''})`,
        })
        .then((r) => r.data as { id?: string; displayId?: string })
    },
    onSuccess: (order) => {
      idempotencyKeyRef.current = null
      toast.success(
        order.displayId ? `Order ${order.displayId} created.` : 'Order created.',
      )
      setOpen(false)
      setLines([])
      queryClient.invalidateQueries({
        queryKey: ['inbox-conversation', conversation.id],
      })
    },
    onError: () => toast.error('Could not create the order. Check the details and try again.'),
  })

  const canSubmit =
    lines.length > 0 && name.trim().length > 0 && phone.trim().length > 0

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size='sm' className='h-8 shrink-0 px-2' aria-label='Create order' title='Create order'><ShoppingBag className='size-3.5' aria-hidden /><span className='hidden lg:inline'>Create order</span></Button>
      </DialogTrigger>
      <DialogContent className='max-h-[90dvh] overflow-y-auto sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle>Create order from chat</DialogTitle>
        </DialogHeader>
        <div className='flex flex-col gap-3'>
          <p className='text-xs text-muted-foreground'>
            {channelIdentityLabel({
              channel: conversation.channel,
              entityName: conversation.salesChannelEntityName,
              entityUsername: conversation.salesChannelEntityUsername,
              entityPhone: conversation.salesChannelEntityPhone,
              accountName: conversation.accountName,
            })}
            {' · Cash on delivery'}
            {conversation.customer.totalOrders !== undefined && (
              <> · {conversation.customer.totalOrders} past orders</>
            )}
          </p>
          <div className='grid grid-cols-1 gap-2 sm:grid-cols-2'>
            <label className='flex flex-col gap-1 text-xs font-medium'>
              Customer name
              <Input value={name} onChange={(e) => setName(e.target.value)} className='h-8' aria-label='Customer name' />
            </label>
            <label className='flex flex-col gap-1 text-xs font-medium'>
              Phone
              <Input value={phone} onChange={(e) => setPhone(e.target.value)} className='h-8' aria-label='Customer phone' />
            </label>
          </div>
          <label className='flex flex-col gap-1 text-xs font-medium'>
            Delivery address
            <Input value={address} onChange={(e) => setAddress(e.target.value)} className='h-8' aria-label='Delivery address' placeholder='Address (optional)' />
            {conversation.customer.address && (
              <span className='text-[11px] font-normal text-muted-foreground'>
                Filled from the customer&apos;s saved address — edit if needed.
              </span>
            )}
          </label>

          <label className='flex flex-col gap-1 text-xs font-medium'>
            Add product
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className='h-8'
              aria-label='Search products'
              placeholder='Search products…'
            />
          </label>
          {status === 'loading' && (
            <p className='text-xs text-muted-foreground' role='status'>
              Loading products…
            </p>
          )}
          {status === 'error' && (
            <p className='text-xs text-destructive' role='alert'>
              Could not load products. Check your connection and try again.
            </p>
          )}
          {status === 'ready' && results.length === 0 && (
            <p className='text-xs text-muted-foreground'>
              {search.trim()
                ? `No products match "${search.trim()}".`
                : 'No products yet.'}
            </p>
          )}
          {results.length > 0 && (
            <ul className='max-h-44 overflow-y-auto rounded-[4px] border'>
              {results.map((product) => (
                <li key={product.id}>
                  <button
                    type='button'
                    className='flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-sm hover:bg-muted'
                    onClick={() => pickProduct(product)}
                  >
                    <span className='min-w-0 truncate'>{product.name}</span>
                    <span className='flex shrink-0 items-center gap-2 text-xs text-muted-foreground'>
                      {(product.variants?.length ?? 0) > 1 && (
                        <span>{product.variants?.length} variants</span>
                      )}
                      <span>{Number(product.salePrice ?? product.basePrice ?? product.price ?? 0) || ''}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          {pendingProduct && (
            <div className='rounded-[4px] border p-2'>
              <p className='mb-1.5 text-xs font-medium'>
                Choose a variant — {pendingProduct.name}
              </p>
              <div className='flex flex-wrap gap-1.5'>
                {pendingProduct.variants?.map((variant) => (
                  <Button
                    key={variant.id}
                    size='sm'
                    variant='outline'
                    className='h-7 px-2 text-xs'
                    onClick={() => addProduct(pendingProduct, variant)}
                  >
                    {variant.name ?? variant.sku ?? 'Default'} ·{' '}
                    {Number(variant.salePrice ?? variant.price ?? 0)}
                  </Button>
                ))}
              </div>
            </div>
          )}

          {lines.length === 0 ? (
            <p className='text-xs text-muted-foreground'>No products added yet.</p>
          ) : (
            <ul className='flex flex-col gap-1.5'>
              {lines.map((line, index) => (
                <li key={`${line.productId}-${line.variantId ?? ''}`} className='flex items-center gap-2 rounded-[4px] border px-2 py-1.5'>
                  <span className='min-w-0 flex-1 truncate text-sm'>{line.name}</span>
                  <Input
                    type='number'
                    min={1}
                    value={line.quantity}
                    aria-label={`Quantity for ${line.name}`}
                    className='h-7 w-16 text-xs'
                    onChange={(e) =>
                      setLines((current) =>
                        current.map((l, i) =>
                          i === index
                            ? { ...l, quantity: Math.max(1, Number(e.target.value) || 1) }
                            : l,
                        ),
                      )
                    }
                  />
                  <Input
                    type='number'
                    min={0}
                    value={line.price}
                    aria-label={`Price for ${line.name}`}
                    className='h-7 w-20 text-xs'
                    onChange={(e) =>
                      setLines((current) =>
                        current.map((l, i) =>
                          i === index ? { ...l, price: Number(e.target.value) || 0 } : l,
                        ),
                      )
                    }
                  />
                  <Button
                    size='sm'
                    variant='ghost'
                    className='h-7 px-1.5'
                    aria-label={`Remove ${line.name}`}
                    onClick={() => setLines((current) => current.filter((_, i) => i !== index))}
                  >
                    <Trash2 className='size-3.5' aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          )}

          <div className='flex items-end justify-between gap-3'>
            <label className='flex flex-col gap-1 text-xs font-medium'>
              Shipping charge
              <Input
                type='number'
                min={0}
                value={shippingCharge}
                onChange={(e) => setShippingCharge(e.target.value)}
                className='h-8 w-28'
                aria-label='Shipping charge'
              />
            </label>
            <p className='text-sm font-semibold'>Total {total.toLocaleString()}</p>
          </div>

          <Button
            disabled={!canSubmit || createMutation.isPending}
            onClick={() => createMutation.mutate()}
          >
            {createMutation.isPending ? 'Creating…' : 'Create order'}
          </Button>
          {!canSubmit && (
            <p className='text-[11px] text-muted-foreground'>
              Add at least one product, customer name and phone.
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
