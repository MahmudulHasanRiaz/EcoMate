import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Minus, Plus, ScanBarcode, Trash2 } from 'lucide-react'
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
import {
  clearOrderDraft,
  emptyOrderDraft,
  isDraftMeaningful,
  loadOrderDraft,
  saveOrderDraft,
  type OrderDraft,
  type OrderDraftLine,
} from './order-draft'

type VariantOption = NonNullable<ProductOption['variants']>[number]
type CartLine = OrderDraftLine

const SOURCE_SLUG: Record<string, string | undefined> = {
  MESSENGER: 'facebook',
  INSTAGRAM: 'instagram',
  WHATSAPP: 'whatsapp',
  TIKTOK: 'tiktok',
  WEBSITE: undefined,
}

/**
 * Create a real order from the chat, multi-step like the manual
 * flow: (1) products — search or scan (Enter on an exact SKU/barcode
 * adds it), variant pick, serial-numbered cart with quantities;
 * (2) checkout — linked customer prefilled and editable, saved
 * names/phones/addresses one tap away, delivery to someone else,
 * then submit through the same POST /orders as the manual form.
 *
 * The whole form is a persistent draft per conversation: leave and
 * return (even after reload) and it resumes; discard is one tap,
 * and an untouched/stale draft is dropped automatically.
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
  const customer = conversation.customer
  const defaultAddress =
    customer.addresses?.find((a) => a.isDefault) ?? customer.addresses?.[0]

  const prefill = useMemo(
    () =>
      emptyOrderDraft({
        name: customer.name ?? conversation.customerName ?? '',
        phone: customer.phone ?? conversation.customerPhone ?? '',
        address: defaultAddress?.addressLine ?? customer.address ?? '',
        addressId: defaultAddress?.id,
      }),
    // Prefill identity is the conversation; address list identity
    // changes per fetch, so key on the conversation + customer id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversation.id, customer.id],
  )

  const [draft, setDraft] = useState<OrderDraft>(prefill)
  const [restored, setRestored] = useState(false)
  const { search, setSearch, results, status } = useProductSearch(20, open)
  /** Product with several variants: pick one before it joins the cart. */
  const [pendingProduct, setPendingProduct] = useState<ProductOption | null>(null)

  // Open: resume this conversation's draft when one exists, else
  // start from the linked-customer prefill. A collected product
  // merges into the cart instead of replacing it.
  useEffect(() => {
    if (!open) return
    const saved = loadOrderDraft(conversation.id)
    let next = saved ?? prefill
    if (
      prefillProduct &&
      !next.lines.some((l) => l.productId === prefillProduct.productId)
    ) {
      next = {
        ...next,
        lines: [
          ...next.lines,
          {
            productId: prefillProduct.productId,
            name: prefillProduct.name,
            quantity: 1,
            price: prefillProduct.price,
          },
        ],
      }
    }
    setDraft(next)
    setRestored(!!saved && isDraftMeaningful(saved, prefill))
    setPendingProduct(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, conversation.id])

  // Persist every change while open (smart-discard inside).
  useEffect(() => {
    if (!open) return
    saveOrderDraft(conversation.id, draft, prefill)
  }, [open, conversation.id, draft, prefill])

  const patch = (part: Partial<OrderDraft>) =>
    setDraft((d) => ({ ...d, ...part }))
  const { lines } = draft

  const addProduct = (product: ProductOption, variant?: VariantOption) => {
    const chosen = variant ?? product.variants?.[0]
    const price = Number(
      chosen?.salePrice ?? chosen?.price ?? product.salePrice ??
        product.basePrice ?? product.price ?? 0,
    ) || 0
    setDraft((d) => {
      const existing = d.lines.findIndex(
        (l) => l.productId === product.id && l.variantId === chosen?.id,
      )
      if (existing >= 0) {
        const next = [...d.lines]
        next[existing] = { ...next[existing], quantity: next[existing].quantity + 1 }
        return { ...d, lines: next }
      }
      return {
        ...d,
        lines: [
          ...d.lines,
          {
            productId: product.id,
            variantId: chosen?.id,
            name: chosen?.name ? `${product.name} (${chosen.name})` : product.name,
            quantity: 1,
            price,
          },
        ],
      }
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

  /** Scan / exact SKU: Enter adds the exact product or variant the
   * scanner typed, same rule as the manual order form. */
  const handleScanEnter = () => {
    const q = search.trim().toLowerCase()
    if (!q) return
    for (const product of results) {
      const variant = product.variants?.find(
        (v) => v.sku?.toLowerCase() === q,
      )
      if (variant) {
        addProduct(product, variant)
        toast.success(`${product.name} (${variant.name || variant.sku}) added`)
        return
      }
      if (product.sku?.toLowerCase() === q || product.barcode?.toLowerCase() === q) {
        pickProduct(product)
        return
      }
    }
    if (results.length === 1) {
      pickProduct(results[0])
      return
    }
    toast.error('Product not found with this SKU/barcode')
  }

  const setLineQty = (index: number, quantity: number) =>
    setDraft((d) => ({
      ...d,
      lines: d.lines.map((l, i) =>
        i === index ? { ...l, quantity: Math.max(1, quantity || 1) } : l,
      ),
    }))

  const total =
    lines.reduce((sum, l) => sum + l.price * l.quantity, 0) +
    (Number(draft.shippingCharge) || 0)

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
      // Delivery to someone else: the customer stays the order
      // identity; the recipient rides in shippingAddress and is
      // saved as an additional address, never as the customer's
      // own phone. A new phone/name/address for the customer
      // themselves is saved as additional on the linked customer
      // (slight edit rewrites the same saved row, server-side).
      const shipName = draft.deliverToOther ? draft.recipientName : draft.name
      const shipPhone = draft.deliverToOther ? draft.recipientPhone : draft.phone
      const shipAddress = draft.deliverToOther
        ? draft.recipientAddress
        : draft.address
      const shipAddressId = draft.deliverToOther
        ? draft.recipientAddressId
        : draft.addressId
      return apiClient
        .post('/orders', {
          idempotencyKey: idempotencyKeyRef.current,
          ...(customer.id ? { customerId: customer.id } : {}),
          items: lines.map((l) => ({
            productId: l.productId,
            ...(l.variantId ? { variantId: l.variantId } : {}),
            quantity: l.quantity,
            price: l.price,
          })),
          shippingCharge: Number(draft.shippingCharge) || 0,
          discount: 0,
          discountType: 'flat',
          channel: channel === 'WEBSITE' ? 'WEBSITE' : 'MESSAGING',
          ...(entityName ? { channelEntity: entityName } : {}),
          ...(SOURCE_SLUG[channel] ? { sourceSlug: SOURCE_SLUG[channel] } : {}),
          guestName: draft.name.trim() || undefined,
          guestPhone: draft.phone.trim() || undefined,
          ...(shipAddress.trim()
            ? {
                shippingAddress: {
                  address: shipAddress.trim(),
                  ...(shipName.trim() ? { fullName: shipName.trim() } : {}),
                  ...(shipPhone.trim() ? { phone: shipPhone.trim() } : {}),
                  ...(shipAddressId ? { addressId: shipAddressId } : {}),
                },
              }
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
      clearOrderDraft(conversation.id)
      setDraft(prefill)
      setRestored(false)
      setOpen(false)
      queryClient.invalidateQueries({
        queryKey: ['inbox-conversation', conversation.id],
      })
    },
    onError: () => toast.error('Could not create the order. Check the details and try again.'),
  })

  const checkoutValid =
    draft.name.trim().length > 0 &&
    draft.phone.trim().length > 0 &&
    (!draft.deliverToOther ||
      (draft.recipientName.trim().length > 0 &&
        draft.recipientPhone.trim().length > 0 &&
        draft.recipientAddress.trim().length > 0))
  const canSubmit = lines.length > 0 && checkoutValid
  const meaningful = isDraftMeaningful(draft, prefill)

  const discardDraft = () => {
    clearOrderDraft(conversation.id)
    setDraft(prefill)
    setRestored(false)
    setPendingProduct(null)
  }

  const chipRow = (
    label: string,
    values: string[],
    current: string,
    onPick: (value: string) => void,
  ) =>
    values.length > 1 ? (
      <div className='flex flex-wrap items-center gap-1.5'>
        <span className='text-[11px] text-muted-foreground'>{label}</span>
        {values.map((value) => (
          <Button
            key={value}
            size='sm'
            variant={value === current ? 'secondary' : 'outline'}
            className='h-6 px-2 text-[11px]'
            onClick={() => onPick(value)}
          >
            {value}
          </Button>
        ))}
      </div>
    ) : null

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
            {customer.totalOrders !== undefined && (
              <> · {customer.totalOrders} past orders</>
            )}
          </p>

          {/* Step indicator */}
          <div className='flex items-center gap-2 text-xs font-medium' aria-label='Order steps'>
            <span className={draft.step === 1 ? 'text-foreground' : 'text-muted-foreground'}>
              1 · Products{lines.length > 0 ? ` (${lines.length})` : ''}
            </span>
            <span className='text-muted-foreground'>→</span>
            <span className={draft.step === 2 ? 'text-foreground' : 'text-muted-foreground'}>
              2 · Checkout
            </span>
            <span className='flex-1' />
            {meaningful && (
              <Button
                size='sm'
                variant='ghost'
                className='h-6 px-2 text-[11px] text-muted-foreground'
                onClick={discardDraft}
              >
                Discard draft
              </Button>
            )}
          </div>
          {restored && meaningful && (
            <p className='text-[11px] text-muted-foreground' role='status'>
              Draft restored — continue where you left off, or discard it.
            </p>
          )}

          {draft.step === 1 && (
            <>
              <label className='flex flex-col gap-1 text-xs font-medium'>
                Add product
                <span className='relative'>
                  <ScanBarcode className='pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground' aria-hidden />
                  <Input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        handleScanEnter()
                      }
                    }}
                    className='h-8 pl-7'
                    aria-label='Search products or scan barcode'
                    placeholder='Search by name, SKU or scan barcode…'
                  />
                </span>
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
                <ul className='flex flex-col gap-1.5' aria-label='Cart'>
                  {lines.map((line, index) => (
                    <li key={`${line.productId}-${line.variantId ?? ''}`} className='flex items-center gap-2 rounded-[4px] border px-2 py-1.5'>
                      <span className='w-5 shrink-0 text-center text-xs font-semibold text-muted-foreground'>
                        {index + 1}
                      </span>
                      <span className='min-w-0 flex-1 truncate text-sm'>{line.name}</span>
                      <span className='flex shrink-0 items-center gap-0.5'>
                        <Button
                          size='sm'
                          variant='ghost'
                          className='h-7 w-7 p-0'
                          aria-label={`Decrease quantity for ${line.name}`}
                          onClick={() => setLineQty(index, line.quantity - 1)}
                        >
                          <Minus className='size-3.5' aria-hidden />
                        </Button>
                        <Input
                          type='number'
                          min={1}
                          value={line.quantity}
                          aria-label={`Quantity for ${line.name}`}
                          className='h-7 w-14 text-center text-xs'
                          onChange={(e) => setLineQty(index, Number(e.target.value))}
                        />
                        <Button
                          size='sm'
                          variant='ghost'
                          className='h-7 w-7 p-0'
                          aria-label={`Increase quantity for ${line.name}`}
                          onClick={() => setLineQty(index, line.quantity + 1)}
                        >
                          <Plus className='size-3.5' aria-hidden />
                        </Button>
                      </span>
                      <Input
                        type='number'
                        min={0}
                        value={line.price}
                        aria-label={`Price for ${line.name}`}
                        className='h-7 w-20 text-xs'
                        onChange={(e) =>
                          setDraft((d) => ({
                            ...d,
                            lines: d.lines.map((l, i) =>
                              i === index ? { ...l, price: Number(e.target.value) || 0 } : l,
                            ),
                          }))
                        }
                      />
                      <span className='w-16 shrink-0 text-right text-xs font-medium'>
                        {(line.price * line.quantity).toLocaleString()}
                      </span>
                      <Button
                        size='sm'
                        variant='ghost'
                        className='h-7 px-1.5'
                        aria-label={`Remove ${line.name}`}
                        onClick={() =>
                          setDraft((d) => ({
                            ...d,
                            lines: d.lines.filter((_, i) => i !== index),
                          }))
                        }
                      >
                        <Trash2 className='size-3.5' aria-hidden />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}

              <div className='flex items-center justify-between gap-3'>
                <p className='text-sm font-semibold'>
                  Subtotal {lines.reduce((s, l) => s + l.price * l.quantity, 0).toLocaleString()}
                </p>
                <Button
                  disabled={lines.length === 0}
                  onClick={() => patch({ step: 2 })}
                >
                  Checkout →
                </Button>
              </div>
            </>
          )}

          {draft.step === 2 && (
            <>
              <div className='grid grid-cols-1 gap-2 sm:grid-cols-2'>
                <label className='flex flex-col gap-1 text-xs font-medium'>
                  Customer name
                  <Input value={draft.name} onChange={(e) => patch({ name: e.target.value })} className='h-8' aria-label='Customer name' />
                </label>
                <label className='flex flex-col gap-1 text-xs font-medium'>
                  Phone
                  <Input value={draft.phone} onChange={(e) => patch({ phone: e.target.value })} className='h-8' aria-label='Customer phone' />
                </label>
              </div>
              {chipRow('Saved names', customer.names ?? [], draft.name, (v) => patch({ name: v }))}
              {chipRow('Saved phones', customer.phones ?? [], draft.phone, (v) => patch({ phone: v }))}
              <label className='flex flex-col gap-1 text-xs font-medium'>
                Delivery address
                <Input
                  value={draft.address}
                  onChange={(e) => patch({ address: e.target.value, addressId: undefined })}
                  className='h-8'
                  aria-label='Delivery address'
                  placeholder='Address (optional)'
                />
                <span className='text-[11px] font-normal text-muted-foreground'>
                  Prefilled from the linked customer — edit freely. A new
                  phone, name or address is saved as additional; a small
                  correction rewrites the saved one.
                </span>
              </label>
              {(customer.addresses?.length ?? 0) > 1 && (
                <div className='flex flex-wrap items-center gap-1.5'>
                  <span className='text-[11px] text-muted-foreground'>Saved addresses</span>
                  {customer.addresses!.map((a) => (
                    <Button
                      key={a.id}
                      size='sm'
                      variant={a.id === draft.addressId ? 'secondary' : 'outline'}
                      className='h-6 max-w-full px-2 text-[11px]'
                      title={a.addressLine}
                      onClick={() =>
                        patch({
                          address: a.addressLine,
                          addressId: a.id,
                          ...(a.fullName ? { name: a.fullName } : {}),
                          ...(a.phone ? { phone: a.phone } : {}),
                        })
                      }
                    >
                      <span className='truncate'>
                        {a.fullName ? `${a.fullName} · ` : ''}{a.addressLine}
                      </span>
                    </Button>
                  ))}
                </div>
              )}

              <label className='flex items-center gap-2 text-xs font-medium'>
                <input
                  type='checkbox'
                  checked={draft.deliverToOther}
                  onChange={(e) => patch({ deliverToOther: e.target.checked })}
                  aria-label='Deliver to someone else'
                />
                Deliver to someone else
              </label>
              {draft.deliverToOther && (
                <div className='flex flex-col gap-2 rounded-[4px] border p-2.5'>
                  <div className='grid grid-cols-1 gap-2 sm:grid-cols-2'>
                    <label className='flex flex-col gap-1 text-xs font-medium'>
                      Recipient name
                      <Input value={draft.recipientName} onChange={(e) => patch({ recipientName: e.target.value })} className='h-8' aria-label='Recipient name' />
                    </label>
                    <label className='flex flex-col gap-1 text-xs font-medium'>
                      Recipient phone
                      <Input value={draft.recipientPhone} onChange={(e) => patch({ recipientPhone: e.target.value })} className='h-8' aria-label='Recipient phone' />
                    </label>
                  </div>
                  <label className='flex flex-col gap-1 text-xs font-medium'>
                    Recipient address
                    <Input
                      value={draft.recipientAddress}
                      onChange={(e) => patch({ recipientAddress: e.target.value, recipientAddressId: undefined })}
                      className='h-8'
                      aria-label='Recipient address'
                    />
                  </label>
                  {(customer.addresses?.length ?? 0) > 0 && (
                    <div className='flex flex-wrap items-center gap-1.5'>
                      <span className='text-[11px] text-muted-foreground'>Saved recipients</span>
                      {customer.addresses!.map((a) => (
                        <Button
                          key={a.id}
                          size='sm'
                          variant={a.id === draft.recipientAddressId ? 'secondary' : 'outline'}
                          className='h-6 max-w-full px-2 text-[11px]'
                          title={a.addressLine}
                          onClick={() =>
                            patch({
                              recipientAddress: a.addressLine,
                              recipientAddressId: a.id,
                              recipientName: a.fullName ?? draft.recipientName,
                              recipientPhone: a.phone ?? draft.recipientPhone,
                            })
                          }
                        >
                          <span className='truncate'>
                            {a.fullName ? `${a.fullName} · ` : ''}{a.addressLine}
                          </span>
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className='flex items-end justify-between gap-3'>
                <label className='flex flex-col gap-1 text-xs font-medium'>
                  Shipping charge
                  <Input
                    type='number'
                    min={0}
                    value={draft.shippingCharge}
                    onChange={(e) => patch({ shippingCharge: e.target.value })}
                    className='h-8 w-28'
                    aria-label='Shipping charge'
                  />
                </label>
                <p className='text-sm font-semibold'>Total {total.toLocaleString()}</p>
              </div>

              <div className='flex items-center gap-2'>
                <Button variant='outline' onClick={() => patch({ step: 1 })}>
                  ← Products
                </Button>
                <Button
                  className='flex-1'
                  disabled={!canSubmit || createMutation.isPending}
                  onClick={() => createMutation.mutate()}
                >
                  {createMutation.isPending ? 'Creating…' : 'Create order'}
                </Button>
              </div>
              {!canSubmit && (
                <p className='text-[11px] text-muted-foreground'>
                  {draft.deliverToOther
                    ? 'Customer name and phone, plus recipient name, phone and address, are required.'
                    : 'Customer name and phone are required.'}
                </p>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
