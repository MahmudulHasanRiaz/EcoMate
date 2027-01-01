import { useRef, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import {
  Check,
  CornerUpLeft,
  FileText,
  MapPin,
  Pause,
  Play,
  Plus,
  ShoppingBag,
  UserRound,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useAdminLanguage } from '@/lib/language'
import { normalizePhone } from '@/lib/phone-utils'
import { cn, mediaUrl } from '@/lib/utils'
import { toast } from 'sonner'
import { inboxApi, type CatalogItem, type CustomerPanelData, type InboxMessage } from './api'
import { splitCollectableText, type Collectable } from './collectable'

function money(value: number): string {
  return `৳${Number(value || 0).toLocaleString()}`
}

/**
 * Provider webhooks store a placeholder body ('[image]', '[video]', …)
 * when the customer sent media with no caption. That placeholder is
 * bookkeeping, never customer words — rendering it under the photo
 * was the ugly extra text Boss flagged (2026-12-16). A real caption
 * (any other body) still renders.
 */
const PLACEHOLDER_BODY =
  /^\[(image|video|voice|audio|file|document|sticker|location|contact|contacts|message)\]$/i

export function isPlaceholderBody(message: InboxMessage): boolean {
  return Boolean(message.attachment) && PLACEHOLDER_BODY.test((message.body ?? '').trim())
}

/** Real words of a message, for Copy: never the '[image]' placeholder. */
export function copyableMessageText(message: InboxMessage): string {
  return isPlaceholderBody(message) ? '' : (message.body ?? '').trim()
}

/**
 * Photo/sticker with nothing else to say: the image IS the bubble
 * (Messenger-like, Boss 2026-12-16) — no bubble padding/background
 * frame around it, no caption text hanging below.
 */
export function isImageOnlyMessage(message: InboxMessage): boolean {
  const a = message.attachment
  return Boolean(
    a &&
      (a.kind === 'image' || a.kind === 'sticker') &&
      a.url &&
      a.status !== 'expired' &&
      a.status !== 'blocked' &&
      !message.quoted &&
      !message.catalog?.products.length &&
      !message.catalogOrder &&
      !copyableMessageText(message),
  )
}

/** Clean placeholder for expired/deleted/blocked media — never a broken link. */
function formatBytes(bytes?: number | null): string | null {
  if (!bytes || bytes <= 0) return null
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function MediaUnavailable({ kind, blocked }: { kind: string; blocked: boolean }) {
  const label =
    kind === 'voice' || kind === 'audio'
      ? 'voice message'
      : kind === 'video'
        ? 'video'
        : kind === 'file' || kind === 'document'
          ? 'file'
          : kind === 'sticker'
            ? 'sticker'
            : 'photo'
  return (
    <span className='mb-1 block rounded-[4px] bg-muted px-2 py-1.5 text-xs text-muted-foreground'>
      {blocked ? `This ${label} was removed by the store.` : `This ${label} is no longer available.`}
    </span>
  )
}

function formatVoiceTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--'
  const total = Math.floor(seconds)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

const VOICE_SPEEDS = [1, 1.5, 2] as const

/**
 * Custom voice player (Boss 2026-12-16): the native <audio controls>
 * looked foreign in the bubble and its download affordance hijacked
 * taps. Play/pause, drag-to-seek, current/duration and a 1×/1.5×/2×
 * speed cycle — every control stops propagation so the bubble's
 * details/long-press handlers never fire from the player. Exported
 * for the recorder preview in thread-view (same player, object URL).
 */
export function VoicePlayer({ src }: { src: string }) {
  const bn = useAdminLanguage().language === 'bn'
  const audioRef = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [current, setCurrent] = useState(0)
  const [duration, setDuration] = useState<number | null>(null)
  const [speedIndex, setSpeedIndex] = useState(0)
  const [error, setError] = useState(false)
  const speed = VOICE_SPEEDS[speedIndex]
  const seekMax = duration != null && duration > 0 ? duration : Math.max(current, 1)

  const toggle = () => {
    const audio = audioRef.current
    if (!audio || error) return
    if (playing) {
      audio.pause()
      return
    }
    // Replay from the start after a finished play.
    if (duration != null && current >= duration - 0.05) audio.currentTime = 0
    audio.playbackRate = speed
    void audio.play().catch(() => {
      setPlaying(false)
      setError(true)
    })
  }

  const cycleSpeed = () => {
    const next = (speedIndex + 1) % VOICE_SPEEDS.length
    setSpeedIndex(next)
    if (audioRef.current) audioRef.current.playbackRate = VOICE_SPEEDS[next]
  }

  return (
    <span
      className='flex w-60 max-w-full items-center gap-1.5 rounded-[4px] bg-background/70 px-1.5 py-1 text-xs text-foreground'
      onClick={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    >
      <audio
        ref={audioRef}
        src={src}
        preload='metadata'
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration
          setDuration(Number.isFinite(d) && d > 0 ? d : null)
        }}
        onDurationChange={(e) => {
          const d = e.currentTarget.duration
          if (Number.isFinite(d) && d > 0) setDuration(d)
        }}
        onError={() => {
          setPlaying(false)
          setError(true)
        }}
      />
      <button
        type='button'
        onClick={toggle}
        disabled={error}
        aria-label={
          error
            ? bn
              ? 'ভয়েস মেসেজ চালানো যাচ্ছে না'
              : 'Voice message cannot be played'
            : playing
              ? bn
                ? 'ভয়েস মেসেজ থামান'
                : 'Pause voice message'
              : bn
                ? 'ভয়েস মেসেজ চালান'
                : 'Play voice message'
        }
        className='flex size-7 shrink-0 items-center justify-center rounded-[4px] bg-primary text-primary-foreground disabled:opacity-50'
      >
        {playing ? (
          <Pause className='size-3.5' aria-hidden />
        ) : (
          <Play className='size-3.5' aria-hidden />
        )}
      </button>
      {error ? (
        <span role='alert' className='min-w-0 flex-1 text-destructive'>
          {bn ? 'ভয়েস মেসেজটা চালানো যায়নি' : 'This voice message could not be played.'}
        </span>
      ) : (
        <>
          <input
            type='range'
            min={0}
            max={seekMax}
            step={0.1}
            value={Math.min(current, seekMax)}
            aria-label={bn ? 'ভয়েস মেসেজ সিক করুন' : 'Seek voice message'}
            onChange={(e) => {
              const next = Number(e.target.value)
              setCurrent(next)
              if (audioRef.current) audioRef.current.currentTime = next
            }}
            className='h-1 min-w-0 flex-1 accent-primary'
          />
          <span className='shrink-0 tabular-nums text-muted-foreground'>
            {formatVoiceTime(current)} / {duration != null ? formatVoiceTime(duration) : '--:--'}
          </span>
          <button
            type='button'
            onClick={cycleSpeed}
            aria-label={bn ? `প্লেব্যাক স্পিড ${speed}×` : `Playback speed ${speed}×`}
            className='shrink-0 rounded-[4px] px-1 py-0.5 font-medium tabular-nums hover:bg-muted'
          >
            {speed}×
          </button>
        </>
      )}
    </span>
  )
}

function AttachmentView({ message }: { message: InboxMessage }) {
  const [failed, setFailed] = useState(false)
  const attachment = message.attachment
  if (!attachment) return null
  const kind = attachment.kind
  const unavailable =
    attachment.status === 'expired' || attachment.status === 'blocked' || failed
  // Stored URLs are relative (/uploads/…) and only resolve on the API
  // origin — the admin host itself does not serve /uploads, so the raw
  // URL paints nothing here (the visitor widget works because it runs
  // on the storefront origin, which does serve them). Resolve exactly
  // like every other admin media surface (mediaUrl).
  const src = attachment.url ? mediaUrl(attachment.url) : ''
  const cardClass =
    'flex max-w-64 items-center gap-2 rounded-[4px] bg-background/70 px-2 py-1.5 text-xs text-foreground'
  let content: ReactNode = null
  if (kind === 'location') {
    const hasCoords = attachment.latitude != null && attachment.longitude != null
    const label = attachment.label || attachment.address || 'Shared location'
    const mapsUrl = hasCoords
      ? `https://www.google.com/maps/search/?api=1&query=${attachment.latitude},${attachment.longitude}`
      : attachment.address
        ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(attachment.address)}`
        : src || null
    const inner = (
      <>
        <MapPin className='size-4 shrink-0 text-primary-ink' aria-hidden />
        <span className='min-w-0'>
          <span className='block truncate font-medium'>{label}</span>
          {attachment.address && attachment.address !== label && (
            <span className='block truncate text-muted-foreground'>{attachment.address}</span>
          )}
          {hasCoords && (
            <span className='block text-muted-foreground'>
              {attachment.latitude!.toFixed(5)}, {attachment.longitude!.toFixed(5)}
            </span>
          )}
        </span>
      </>
    )
    content = mapsUrl ? (
      <a
        href={mapsUrl}
        target='_blank'
        rel='noreferrer'
        onClick={(e) => e.stopPropagation()}
        className={`${cardClass} hover:underline`}
        aria-label={`Open location ${label} in Maps`}
      >
        {inner}
      </a>
    ) : (
      <span className={cardClass}>{inner}</span>
    )
  } else if (kind === 'contact') {
    const name = attachment.contactName || attachment.name || 'Shared contact'
    content = (
      <span className={cardClass}>
        <UserRound className='size-4 shrink-0 text-primary-ink' aria-hidden />
        <span className='min-w-0'>
          <span className='block truncate font-medium'>{name}</span>
          {attachment.contactPhone && (
            <a
              href={`tel:${attachment.contactPhone}`}
              onClick={(e) => e.stopPropagation()}
              className='block truncate text-primary-ink hover:underline'
            >
              {attachment.contactPhone}
            </a>
          )}
          {attachment.contactEmail && (
            <a
              href={`mailto:${attachment.contactEmail}`}
              onClick={(e) => e.stopPropagation()}
              className='block truncate text-primary-ink hover:underline'
            >
              {attachment.contactEmail}
            </a>
          )}
        </span>
      </span>
    )
  } else if (!src || unavailable) {
    content = <MediaUnavailable kind={kind} blocked={attachment.status === 'blocked'} />
  } else if (kind === 'image' || kind === 'sticker') {
    // No link wrapper: the bubble itself is the message-details
    // control, and a link covering the image hijacks that click
    // (opens a new tab instead of the details popover). The full
    // image opens from the details popover instead.
    // bg-muted + a fixed paint box (w-full, capped 256px) so the
    // thumbnail never shows the bubble's blue background through
    // while loading — or if the bytes fail to decode. Stickers keep
    // their natural shape, smaller, without the photo paint box.
    content = (
      <img
        src={src}
        alt={attachment.name ?? (kind === 'sticker' ? 'Sticker' : 'Photo')}
        draggable={false}
        className={
          kind === 'sticker'
            ? 'block h-auto max-h-20 w-auto max-w-20 rounded-[4px] object-contain'
            : 'block h-auto max-h-56 w-full max-w-64 rounded-[4px] bg-muted object-cover'
        }
        loading='lazy'
        onError={() => setFailed(true)}
      />
    )
  } else if (kind === 'video') {
    content = (
      <video src={src} controls preload='metadata' className='max-h-56 max-w-full rounded-[4px]' onError={() => setFailed(true)}>
        Your browser cannot play this video.
      </video>
    )
  } else if (
    kind === 'voice' ||
    // Legacy rows stored the provider word 'audio' with no mime
    // (Meta webhook, fixed 2026-12-16) — still a voice note, never
    // a file-download card.
    kind === 'audio' ||
    attachment.mimeType?.startsWith('audio/')
  ) {
    content = <VoicePlayer src={src} />
  } else {
    // file / document (PDF) and any unknown kind with a URL: a clean
    // file card that opens the document — never an <audio> fallback.
    const size = formatBytes(attachment.sizeBytes)
    content = (
      <a
        href={src}
        target='_blank'
        rel='noreferrer'
        onClick={(e) => e.stopPropagation()}
        className={`${cardClass} hover:underline`}
        aria-label={`Open file ${attachment.name ?? 'Document'}`}
      >
        <FileText className='size-4 shrink-0 text-primary-ink' aria-hidden />
        <span className='min-w-0'>
          <span className='block truncate font-medium'>{attachment.name ?? 'Document'}</span>
          <span className='block text-muted-foreground'>
            {attachment.mimeType === 'application/pdf' ? 'PDF' : 'File'}
            {size ? ` · ${size}` : ''}
          </span>
        </span>
      </a>
    )
  }
  // No 'Remove media' text under the media (Boss 2026-12-16: the
  // image itself is the bubble). Moderation lives in the message
  // detail popover (tap the bubble) instead.
  return <span className='block'>{content}</span>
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
    <span className='my-1 block rounded-[4px] border border-border bg-background px-2 py-1.5 text-xs text-foreground shadow-sm select-text [-webkit-touch-callout:default]'>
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
  if (!message.body || isPlaceholderBody(message)) return null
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
      <span className='line-clamp-2 block'>
        {PLACEHOLDER_BODY.test((message.quoted.body ?? '').trim())
          ? 'Media message'
          : message.quoted.body || 'Media message'}
      </span>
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
      className='flex w-56 shrink-0 flex-col overflow-hidden rounded-[4px] border bg-background text-foreground'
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
            className='h-7 w-full rounded-[4px] border border-input bg-background px-1.5 text-xs outline-none'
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
            <span className='flex items-center rounded-[4px] border'>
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
  onLongPress,
  onCatalogOrder,
  orderingMessageId,
  orderedMessageIds,
  conversationId,
  customer,
  onCollected,
  onAddProduct,
  onJumpToMessage,
}: {
  message: InboxMessage
  onReply?: (message: InboxMessage) => void
  /** Mobile long-press: open the reaction picker (Messenger/IG app gesture). Swipe = mention reply. */
  onLongPress?: (message: InboxMessage) => void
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
}) {
  const isCatalog = Boolean(message.catalog?.products.length)
  const touchStart = useRef<{ x: number; y: number } | null>(null)
  const longPress = useRef<ReturnType<typeof setTimeout> | null>(null)
  // A long-press that opened our menu must not also fire the bubble
  // click (detail popover) when the finger lifts.
  const suppressClick = useRef(false)
  const [swipeX, setSwipeX] = useState(0)
  const canReply = Boolean(onReply && message.kind !== 'note' && !message.deletedAt)
  const canLongPress = Boolean(onLongPress && !message.deletedAt)
  const clearLongPress = () => { if (longPress.current) clearTimeout(longPress.current); longPress.current = null }
  if (message.deletedAt) {
    return (
      <span className='block text-muted-foreground italic'>
        This message was deleted
      </span>
    )
  }
  return (
    <span
      // Boss 2026-12-16: the browser's text-selection / copy callout
      // must never win the long-press — our menu (react + Copy +
      // Reply) is the long-press result, like Messenger. Selection
      // is off on the bubble; Copy in the menu/hover actions is how
      // text is copied. Inputs inside (collect chip) opt back in.
      className='group relative block touch-pan-y select-none [-webkit-touch-callout:none]'
      style={swipeX ? { transform: `translateX(${swipeX}px)` } : undefined}
      onContextMenu={(e) => {
        if (!canLongPress) return
        e.preventDefault()
        onLongPress?.(message)
      }}
      onClickCapture={(e) => {
        if (!suppressClick.current) return
        suppressClick.current = false
        e.preventDefault()
        e.stopPropagation()
      }}
      onTouchStart={(e) => {
        if (!canReply && !canLongPress) return
        const t = e.touches[0]
        touchStart.current = { x: t.clientX, y: t.clientY }
        clearLongPress()
        if (canLongPress) {
          longPress.current = setTimeout(() => {
            suppressClick.current = true
            onLongPress?.(message)
          }, 450)
        }
      }}
      onTouchMove={(e) => {
        if (!touchStart.current) return
        const t = e.touches[0]
        const dx = t.clientX - touchStart.current.x
        const dy = Math.abs(t.clientY - touchStart.current.y)
        if (Math.abs(dx) > 8 || dy > 8) clearLongPress()
        if (canReply && dx > 0 && dy < 40) setSwipeX(Math.min(dx, 72))
      }}
      onTouchEnd={() => {
        clearLongPress()
        if (canReply && swipeX >= 56) onReply?.(message)
        setSwipeX(0)
        touchStart.current = null
      }}
      onTouchCancel={() => { clearLongPress(); setSwipeX(0); touchStart.current = null }}
    >
      <QuoteView message={message} onJumpToMessage={onJumpToMessage} />
      {message.attachment && <AttachmentView message={message} />}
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
        <span className='block rounded-[4px] bg-success/15 px-2 py-1 text-xs font-medium'>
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
      {message.editedAt && (
        <span className='block text-[10px] opacity-70'>edited</span>
      )}
      {onReply && message.kind !== 'note' && (
        <button
          type='button'
          aria-label='Reply to this message'
          title='Reply'
          className={cn(
            // Desktop hover only — mobile stays clean like Messenger:
            // swipe = mention reply, long-press = react. No big icon
            // sitting on every bubble (Boss 2026-12-15).
            'absolute -top-2 right-0 hidden rounded-full border bg-background p-1 text-muted-foreground shadow-sm hover:text-foreground md:block',
            'md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100',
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
