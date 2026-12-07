import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import { Check, CornerUpLeft, Plus, ShoppingBag, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { normalizePhone } from '@/lib/phone-utils'
import { cn, mediaUrl } from '@/lib/utils'
import { toast } from 'sonner'
import { inboxApi, type CatalogItem, type CustomerPanelData, type InboxMessage } from './api'
import { splitCollectableText, type Collectable } from './collectable'

function money(value: number): string {
  return `৳${Number(value || 0).toLocaleString()}`
}

/** Clean placeholder for expired/deleted/blocked media — never a broken link. */
function MediaUnavailable({ kind, blocked }: { kind: string; blocked: boolean }) {
  const label = kind === 'voice' ? 'voice message' : kind === 'video' ? 'video' : 'photo'
  return (
    <span className='mb-1 block rounded-md bg-muted px-2 py-1.5 text-xs text-muted-foreground'>
      {blocked ? `This ${label} was removed by the store.` : `This ${label} is no longer available.`}
    </span>
  )
}

function AttachmentView({
  message,
  onRemoveMedia,
}: {
  message: InboxMessage
  onRemoveMedia?: (message: InboxMessage) => void
}) {
  const [failed, setFailed] = useState(false)
  const attachment = message.attachment
  if (!attachment?.url) return null
  const unavailable = attachment.status === 'expired' || attachment.status === 'blocked' || failed
  // Stored URLs are relative (/uploads/…) and only resolve on the API
  // origin — the admin host itself does not serve /uploads, so the raw
  // URL paints nothing here (the visitor widget works because it runs
  // on the storefront origin, which does serve them). Resolve exactly
  // like every other admin media surface (mediaUrl).
  const src = mediaUrl(attachment.url)
  return (
    <span className='block'>
      {unavailable ? (
        <MediaUnavailable kind={attachment.kind} blocked={attachment.status === 'blocked'} />
      ) : attachment.kind === 'image' ? (
        // No link wrapper: the bubble itself is the message-details
        // control, and a link covering the image hijacks that click
        // (opens a new tab instead of the details popover). The full
        // image opens from the details popover instead.
        // bg-muted + a fixed paint box (w-full, capped 256px) so the
        // thumbnail never shows the bubble's blue background through
        // while loading — or if the bytes fail to decode.
        <img
          src={src}
          alt={attachment.name ?? 'Photo'}
          className='block h-auto max-h-56 w-full max-w-64 rounded-md bg-muted object-cover'
          loading='lazy'
          onError={() => setFailed(true)}
        />
      ) : attachment.kind === 'video' ? (
        <video src={src} controls preload='metadata' className='max-h-56 max-w-full rounded-md' onError={() => setFailed(true)}>
          Your browser cannot play this video.
        </video>
      ) : (
        <audio src={src} controls preload='metadata' className='h-9 w-56 max-w-full' onError={() => setFailed(true)}>
          Your browser cannot play this voice message.
        </audio>
      )}
      {onRemoveMedia && !unavailable && (
        <button
          type='button'
          onClick={(e) => {
            e.stopPropagation()
            onRemoveMedia(message)
          }}
          className='mt-0.5 text-[11px] font-medium text-muted-foreground hover:text-destructive hover:underline'
        >
          Remove media
        </button>
      )}
    </span>
  )
}

const WRITE_KINDS = new Set(['email', 'phone', 'address', 'birthday', 'company'])

function alreadySaved(item: Collectable, customer?: CustomerPanelData | null): boolean {
  if (!customer) return false
  switch (item.kind) {
    case 'email':
      return customer.email?.toLowerCase() === item.value.toLowerCase()
    case 'phone':
      return normalizePhone(customer.phone ?? '') === item.value
    case 'birthday':
      return (customer.dateOfBirth ?? '').slice(0, 10) === item.value
    case 'company':
      return customer.company?.toLowerCase() === item.value.toLowerCase()
    default:
      return false
  }
}

/**
 * One-click collect chip: a value the customer wrote (email, phone,
 * address, birthday, company, order/tracking id, payment txn id, SKU)
 * renders as a tappable chip. Tap → a tiny inline suggestion with the
 * value editable in place → Save. Write kinds save to the profile
 * (audited, deduped); order/payment/product only look up and show the
 * match — never a guess. No bulky dialog.
 */
function CollectChip({
  item,
  messageId,
  conversationId,
  customer,
  onCollected,
  onAddProduct,
}: {
  item: Collectable
  messageId: string
  conversationId: string
  customer?: CustomerPanelData | null
  onCollected?: () => void
  onAddProduct?: (product: { productId: string; name: string; price: number }) => void
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(item.value)
  const [saving, setSaving] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const [match, setMatch] = useState<{
    orderId?: string
    displayId?: string | null
    total?: number
    paymentStatus?: string | null
    status?: string | null
    amount?: number
    gatewayCode?: string
    productId?: string
    name?: string
    price?: number
    url?: string | null
  } | null>(null)
  const [noMatch, setNoMatch] = useState(false)
  const saved = alreadySaved(item, customer) || done !== null

  if (saved && !open) {
    return (
      <span className='inline-flex items-center gap-0.5 font-medium text-success'>
        {item.display}
        <Check className='size-3' aria-hidden />
      </span>
    )
  }

  if (!open) {
    return (
      <button
        type='button'
        title={item.suggestion}
        aria-label={`${item.suggestion} ${item.display}`}
        onClick={(e) => {
          e.stopPropagation()
          setDraft(item.value)
          setOpen(true)
        }}
        className='inline-flex items-center gap-0.5 underline decoration-dotted underline-offset-2 hover:opacity-80'
      >
        {item.display}
        <Plus className='size-3 shrink-0' aria-hidden />
      </button>
    )
  }

  const save = async () => {
    const value = draft.trim()
    if (!value) return
    setSaving(true)
    try {
      const res = await inboxApi.collectFromMessage(conversationId, {
        kind: item.kind,
        value,
        messageId,
        sourceText: item.sourceText,
      })
      if (WRITE_KINDS.has(item.kind)) {
        setDone(res.duplicate ? 'Already saved' : 'Saved')
        if (!res.duplicate) onCollected?.()
      } else if (res.match) {
        setMatch(res.match)
      } else {
        setNoMatch(true)
      }
    } catch {
      toast.error('Could not collect that. Check the value and try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <span className='my-1 block rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground shadow-sm'>
      <span className='block font-medium'>{item.suggestion}</span>
      <span className='mt-1 flex items-center gap-1'>
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-label={`Edit ${item.kind} before saving`}
          className='h-7 min-w-0 flex-1 text-xs'
          autoFocus
        />
        <Button size='sm' className='h-7 px-2 text-xs' disabled={saving || !draft.trim()} onClick={save}>
          {saving ? 'Saving…' : WRITE_KINDS.has(item.kind) ? 'Save' : 'Look up'}
        </Button>
        <Button
          size='sm'
          variant='ghost'
          className='h-7 px-1.5'
          aria-label='Cancel'
          onClick={() => setOpen(false)}
        >
          <X className='size-3.5' aria-hidden />
        </Button>
      </span>
      {done && (
        <span className='mt-1 flex items-center gap-1 font-medium text-success'>
          <Check className='size-3' aria-hidden /> {done}
        </span>
      )}
      {noMatch && (
        <span className='mt-1 block text-muted-foreground'>
          No matching {item.kind === 'order' ? 'order' : item.kind === 'payment' ? 'payment' : 'product'} found — nothing saved.
        </span>
      )}
      {match && item.kind === 'order' && (
        <span className='mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5'>
          <span className='font-medium'>
            Order {match.displayId ?? ''} · {money(match.total ?? 0)}
            {match.status ? ` · ${match.status}` : ''}
          </span>
          {match.orderId && (
            <Link to='/op/orders/$id' params={{ id: match.orderId }} className='font-medium text-primary-ink hover:underline'>
              View order
            </Link>
          )}
        </span>
      )}
      {match && item.kind === 'payment' && (
        <span className='mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5'>
          <span className='font-medium'>
            Payment {money(match.amount ?? 0)}
            {match.gatewayCode ? ` · ${match.gatewayCode}` : ''}
            {match.displayId ? ` on order ${match.displayId}` : ''}
          </span>
          {match.orderId && (
            <Link to='/op/orders/$id' params={{ id: match.orderId }} className='font-medium text-primary-ink hover:underline'>
              View order
            </Link>
          )}
        </span>
      )}
      {match && item.kind === 'product' && match.productId && (
        <span className='mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5'>
          <span className='font-medium'>
            {match.name ?? 'Product'} · {money(match.price ?? 0)}
          </span>
          <Button
            size='sm'
            variant='outline'
            className='h-6 px-2 text-xs'
            onClick={() =>
              onAddProduct?.({
                productId: match.productId!,
                name: match.name ?? 'Product',
                price: match.price ?? 0,
              })
            }
          >
            Add to order
          </Button>
        </span>
      )}
    </span>
  )
}

function MessageText({
  message,
  conversationId,
  customer,
  onCollected,
  onAddProduct,
}: {
  message: InboxMessage
  conversationId?: string
  customer?: CustomerPanelData | null
  onCollected?: () => void
  onAddProduct?: (product: { productId: string; name: string; price: number }) => void
}) {
  if (!message.body) return null
  // Collect chips only on the customer's own words — staff text is not collected.
  if (message.kind !== 'inbound' || !conversationId) {
    return <span className='block'>{message.body}</span>
  }
  return (
    <span className='block'>
      {splitCollectableText(message.body).map((segment, i) =>
        'text' in segment ? (
          <span key={i}>{segment.text}</span>
        ) : (
          <CollectChip
            key={`${segment.collectable.kind}-${segment.collectable.start}`}
            item={segment.collectable}
            messageId={message.id}
            conversationId={conversationId}
            customer={customer}
            onCollected={onCollected}
            onAddProduct={onAddProduct}
          />
        ),
      )}
    </span>
  )
}

function QuoteView({
  message,
  onJumpToMessage,
}: {
  message: InboxMessage
  onJumpToMessage?: (messageId: string) => void
}) {
  if (!message.quoted) return null
  const quotedId = message.quoted.messageId
  const inner = (
    <>
      <span className='block font-semibold'>
        {message.quoted.senderLabel || 'Reply'}
      </span>
      <span className='line-clamp-2 block'>{message.quoted.body}</span>
    </>
  )
  // Tap the quote to jump to the original message in the thread.
  if (onJumpToMessage && quotedId) {
    return (
      <button
        type='button'
        onClick={(e) => {
          e.stopPropagation()
          onJumpToMessage(quotedId)
        }}
        className='mb-1 block w-full rounded border-l-2 border-current/40 pl-2 text-left text-xs opacity-80 hover:opacity-100'
      >
        {inner}
      </button>
    )
  }
  return (
    <span className='mb-1 block rounded border-l-2 border-current/40 pl-2 text-xs opacity-80'>
      {inner}
    </span>
  )
}

/**
 * One catalog card in chat: image, name, variant picker, quantity and a
 * compact order control. The visitor orders from here; staff see the
 * same card plus the placed-order state.
 */
export function CatalogCard({
  item,
  messageId,
  onOrder,
  ordering,
  ordered,
}: {
  item: CatalogItem
  messageId: string
  onOrder?: (input: {
    messageId: string
    productId: string
    variantId?: string | null
    quantity: number
  }) => void
  ordering?: boolean
  ordered?: boolean
}) {
  const variants = item.variants ?? []
  const [variantId, setVariantId] = useState<string | null>(
    item.variantId ?? variants[0]?.variantId ?? null,
  )
  const [quantity, setQuantity] = useState(1)
  const selected =
    variants.find((v) => v.variantId === variantId) ?? variants[0]
  const price = selected?.price ?? item.price
  return (
    <span
      className='flex w-56 shrink-0 flex-col overflow-hidden rounded-md border bg-background text-foreground'
      onClick={(e) => e.stopPropagation()}
    >
      {item.imageUrl ? (
        <img src={item.imageUrl} alt='' className='h-28 w-full object-cover' loading='lazy' />
      ) : (
        <span className='flex h-16 items-center justify-center bg-muted text-muted-foreground'>
          <ShoppingBag className='size-5' aria-hidden />
        </span>
      )}
      <span className='flex flex-col gap-1 p-2'>
        <span className='line-clamp-2 text-xs leading-snug font-medium'>{item.name}</span>
        <span className='text-xs font-semibold'>{money(price)}</span>
        {variants.length > 1 && (
          <select
            aria-label={`Variant for ${item.name}`}
            className='h-7 w-full rounded-md border border-input bg-background px-1.5 text-xs outline-none'
            value={variantId ?? ''}
            onChange={(e) => setVariantId(e.target.value || null)}
          >
            {variants.map((v) => (
              <option key={v.variantId} value={v.variantId}>
                {v.variantName || 'Default'} · {money(v.price)}
              </option>
            ))}
          </select>
        )}
        {onOrder && !ordered ? (
          <span className='flex items-center gap-1.5'>
            <span className='flex items-center rounded-md border'>
              <button
                type='button'
                aria-label='Decrease quantity'
                className='px-2 py-1 text-xs'
                onClick={() => setQuantity((q) => Math.max(1, q - 1))}
              >
                −
              </button>
              <span className='min-w-6 text-center text-xs font-medium'>{quantity}</span>
              <button
                type='button'
                aria-label='Increase quantity'
                className='px-2 py-1 text-xs'
                onClick={() => setQuantity((q) => Math.min(99, q + 1))}
              >
                +
              </button>
            </span>
            <Button
              size='sm'
              className='h-7 flex-1 px-2 text-xs'
              disabled={ordering}
              onClick={() =>
                onOrder({ messageId, productId: item.productId, variantId, quantity })
              }
            >
              {ordering ? 'Ordering…' : `Order · ${money(price * quantity)}`}
            </Button>
          </span>
        ) : ordered ? (
          <span className='text-[11px] font-medium text-muted-foreground'>Ordered</span>
        ) : null}
        {item.url && (
          <a
            href={item.url}
            target='_blank'
            rel='noreferrer'
            className='text-[11px] font-medium text-primary-ink hover:underline'
          >
            View product
          </a>
        )}
      </span>
    </span>
  )
}

/** Rich bubble content: quote, media, catalog, order confirmation, text. */
export function MessageBody({
  message,
  onReply,
  onCatalogOrder,
  orderingMessageId,
  orderedMessageIds,
  conversationId,
  customer,
  onCollected,
  onAddProduct,
  onJumpToMessage,
  onRemoveMedia,
}: {
  message: InboxMessage
  onReply?: (message: InboxMessage) => void
  onCatalogOrder?: (input: {
    messageId: string
    productId: string
    variantId?: string | null
    quantity: number
  }) => void
  orderingMessageId?: string | null
  orderedMessageIds?: Set<string>
  conversationId?: string
  customer?: CustomerPanelData | null
  onCollected?: () => void
  onAddProduct?: (product: { productId: string; name: string; price: number }) => void
  onJumpToMessage?: (messageId: string) => void
  /** Staff moderation: block the media on this message. */
  onRemoveMedia?: (message: InboxMessage) => void
}) {
  const isCatalog = Boolean(message.catalog?.products.length)
  return (
    <span className='group relative block'>
      <QuoteView message={message} onJumpToMessage={onJumpToMessage} />
      {message.attachment && <AttachmentView message={message} onRemoveMedia={onRemoveMedia} />}
      {isCatalog && (
        <span className='-mx-0.5 flex gap-2 overflow-x-auto py-0.5'>
          {message.catalog!.products.map((item) => (
            <CatalogCard
              key={`${item.productId}-${item.variantId ?? ''}`}
              item={item}
              messageId={message.id}
              onOrder={onCatalogOrder}
              ordering={orderingMessageId === message.id}
              ordered={orderedMessageIds?.has(message.id)}
            />
          ))}
        </span>
      )}
      {message.catalogOrder && (
        <span className='block rounded-md bg-success/15 px-2 py-1 text-xs font-medium'>
          Order {message.catalogOrder.displayId ?? ''} placed ·{' '}
          {money(message.catalogOrder.total)}
        </span>
      )}
      <MessageText
        message={message}
        conversationId={conversationId}
        customer={customer}
        onCollected={onCollected}
        onAddProduct={onAddProduct}
      />
      {onReply && message.kind !== 'note' && (
        <button
          type='button'
          aria-label='Reply to this message'
          title='Reply'
          className={cn(
            'absolute -top-2 right-0 hidden rounded-full border bg-background p-1 text-muted-foreground shadow-sm hover:text-foreground',
            'group-hover:block',
          )}
          onClick={(e) => {
            e.stopPropagation()
            onReply(message)
          }}
        >
          <CornerUpLeft className='size-3.5' aria-hidden />
        </button>
      )}
    </span>
  )
}
