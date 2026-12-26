import type { ReactNode } from 'react'
import { Bookmark, Lock, MessagesSquare, Plug, Settings, ShieldAlert, Timer, TrendingUp, Zap } from 'lucide-react'
import { Link } from '@tanstack/react-router'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Header } from '@/components/layout/header'
import { Main } from '@/components/layout/main'
import { Button } from '@/components/ui/button'
import { classifyApiError } from '@/lib/api-error'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { CHANNEL_LABELS, INBOX_FEATURE, type InboxChannel, type ResponseTimeStats } from './api'

/** Compact relative time ("5m", "3h", "2d", then a short date). */
export function relativeTime(iso?: string): string {
  if (!iso) return ''
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ''
  const diffMs = Date.now() - then
  const minutes = Math.floor(diffMs / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d`
  return new Date(iso).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    timeZone: 'Asia/Dhaka',
  })
}

import { Globe, MessageCircle } from 'lucide-react'
import { CHANNEL_BRAND, InstagramIcon, MessengerIcon, TikTokIcon, WhatsAppIcon } from './channel-icons'

/**
 * Staff-facing disconnect notice (EN/BN). Disconnect stops new
 * inbound/outbound only — history stays in the workspace until a
 * deletion request / account closure (Boss 2026-12-16).
 */
export function disconnectedNotice(channel: string, bn: boolean): string {
  if (channel === 'MESSENGER') {
    return bn
      ? 'এই পেজটি ডিসকানেক্ট করা আছে। এই কথোপকথন চালিয়ে যেতে পেজটি আবার কানেক্ট করুন।'
      : 'This Page is disconnected. Reconnect the Page to continue this conversation.'
  }
  return bn
    ? 'এই অ্যাকাউন্টটি ডিসকানেক্ট করা আছে। এই কথোপকথন চালিয়ে যেতে অ্যাকাউন্টটি আবার কানেক্ট করুন।'
    : 'This account is disconnected. Reconnect the account to continue this conversation.'
}

export function isDisconnectedConversation(conversation: {
  channel: string
  connectionStatus?: string | null
}): boolean {
  return (
    conversation.channel !== 'WEBSITE' &&
    Boolean(conversation.connectionStatus) &&
    conversation.connectionStatus !== 'CONNECTED'
  )
}

export function channelLabel(channel: string): string {
  return CHANNEL_LABELS[channel as InboxChannel] ?? channel
}

// Real platform brand marks — Messenger/Instagram/WhatsApp/TikTok
// each show their own icon, never a generic lookalike (Boss 2026-12-15).
const CHANNEL_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  MESSENGER: MessengerIcon,
  INSTAGRAM: InstagramIcon,
  WHATSAPP: WhatsAppIcon,
  TIKTOK: TikTokIcon,
  WEBSITE: Globe,
}

/**
 * Single compact channel indicator: icon + WHICH source it came from.
 * Website shows the store domain, WhatsApp the account name/number,
 * Facebook the Page name, Instagram the handle, TikTok the account.
 * One badge carries both facts — never a generic badge plus a second
 * text label repeating it.
 */
export interface ChannelIdentity {
  channel: string
  entityName?: string | null
  entityUsername?: string | null
  entityPhone?: string | null
  accountName?: string | null
  /** Website source: the store domain. Defaults to the admin host. */
  storeDomain?: string | null
}

const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')

/** Generic label text that carries no identity (e.g. "Website chat"). */
function isGeneric(value: string, channel: string): boolean {
  const label = channelLabel(channel)
  const n = norm(value)
  return !n || n === norm(label) || n === norm(`${label} chat`)
}

export function channelIdentityLabel(input: ChannelIdentity): string {
  const channel = input.channel.toUpperCase()
  const label = channelLabel(channel)
  const pick = (...values: Array<string | null | undefined>) => {
    for (const value of values) {
      const trimmed = (value ?? '').trim()
      if (trimmed && !isGeneric(trimmed, channel)) return trimmed
    }
    return null
  }
  switch (channel) {
    case 'WEBSITE':
      return pick(input.storeDomain) ?? label
    case 'INSTAGRAM': {
      const handle = pick(input.entityUsername)
      if (handle) return handle.startsWith('@') ? handle : `@${handle}`
      return pick(input.entityName, input.accountName) ?? label
    }
    case 'WHATSAPP':
      return pick(input.accountName, input.entityPhone, input.entityName) ?? label
    case 'MESSENGER':
      return pick(input.entityName, input.accountName) ?? label
    case 'TIKTOK': {
      const handle = pick(input.entityUsername)
      if (handle) return handle.startsWith('@') ? handle : `@${handle}`
      return pick(input.entityName, input.accountName) ?? label
    }
    default:
      return pick(input.entityName, input.accountName) ?? label
  }
}

/** Short duration for response times: 45s, 4m, 1h 12m, 2d 3h. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '—'
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    const rest = minutes % 60
    return rest ? `${hours}h ${rest}m` : `${hours}h`
  }
  const days = Math.floor(hours / 24)
  const rest = hours % 24
  return rest ? `${days}d ${rest}h` : `${days}d`
}

/**
 * Response-time badge: the fastest reply (minimum delay) is the
 * headline — best speed first — with average and slowest (max delay)
 * in the detail. Clicking opens the compact detail: fastest, average,
 * slowest, replies counted, and how long the latest unanswered message
 * has been waiting. Nothing when no reply has been measured yet.
 */
export function ResponseTimeBadge({ stats }: { stats: ResponseTimeStats | null | undefined }) {
  if (!stats) return null
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type='button'
          title='Fastest staff reply to a customer message — click for average and slowest'
          aria-label={`Fastest response time ${formatDuration(stats.fastestMs)} — click for details`}
          onClick={(e) => e.stopPropagation()}
          className='inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted/60 px-1.5 py-px text-[10px] font-medium text-muted-foreground hover:text-foreground'
        >
          <Timer className='size-3' aria-hidden />
          fastest reply {formatDuration(stats.fastestMs)}
        </button>
      </PopoverTrigger>
      <PopoverContent align='start' className='w-56 p-3'>
        <p className='text-xs font-semibold'>Response time</p>
        <dl className='mt-2 flex flex-col gap-1.5 text-xs'>
          <div className='flex items-center justify-between gap-2'>
            <dt className='text-muted-foreground'>Fastest reply</dt>
            <dd className='font-semibold'>{formatDuration(stats.fastestMs)}</dd>
          </div>
          <div className='flex items-center justify-between gap-2'>
            <dt className='text-muted-foreground'>Average</dt>
            <dd className='font-semibold'>{formatDuration(stats.averageMs)}</dd>
          </div>
          <div className='flex items-center justify-between gap-2'>
            <dt className='text-muted-foreground'>Slowest reply</dt>
            <dd className='font-semibold'>{formatDuration(stats.slowestMs)}</dd>
          </div>
          <div className='flex items-center justify-between gap-2'>
            <dt className='text-muted-foreground'>Replies counted</dt>
            <dd className='font-semibold'>{stats.count}</dd>
          </div>
          {stats.pendingMs !== null && (
            <div className='flex items-center justify-between gap-2'>
              <dt className='text-muted-foreground'>Waiting now</dt>
              <dd className='font-semibold text-destructive'>{formatDuration(stats.pendingMs)}</dd>
            </div>
          )}
        </dl>
        <p className='mt-2 text-[11px] leading-snug text-muted-foreground'>
          Customer message → first staff reply, from real message times.
        </p>
      </PopoverContent>
    </Popover>
  )
}

export function ChannelIdentityBadge(input: ChannelIdentity) {
  const Icon = CHANNEL_ICONS[input.channel.toUpperCase()] ?? MessageCircle
  const brand = CHANNEL_BRAND[input.channel.toUpperCase()]
  // Website source is the store domain; the admin runs on the tenant
  // host, so the current hostname is that domain.
  const storeDomain =
    input.channel.toUpperCase() === 'WEBSITE'
      ? (input.storeDomain ??
        (typeof window !== 'undefined' ? window.location.hostname : null))
      : input.storeDomain
  return (
    <span
      className='inline-flex min-w-0 shrink-0 items-center gap-1 rounded-full border px-1.5 py-px text-[10px] font-medium text-foreground/80'
      style={brand ? { borderColor: `${brand.color}40`, backgroundColor: `${brand.color}14` } : undefined}
    >
      <span style={brand ? { color: brand.color } : undefined} className='inline-flex shrink-0'>
        <Icon className='size-3 shrink-0' aria-hidden />
      </span>
      <span className='truncate'>
        {channelIdentityLabel({ ...input, storeDomain })}
      </span>
    </span>
  )
}

/**
 * Page frame for every inbox screen: the shared header (user widget,
 * workspace switcher trigger) plus a fixed-height main region so inner
 * panes scroll instead of clipping.
 */
export function InboxShell({
  title,
  children,
  flush = false,
}: {
  title: string
  children: ReactNode
  /** Flush = no main padding (the conversation workspace). */
  flush?: boolean
}) {
  return (
    <>
      <Header fixed>
        <div className='flex min-w-0 items-center gap-2'>
          <MessagesSquare className='size-4 shrink-0' aria-hidden />
          <h1 className='truncate text-sm font-semibold tracking-tight'>
            Unified Inbox
          </h1>
          <span className='hidden shrink-0 rounded-full border bg-muted px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground sm:inline'>
            {title}
          </span>
          <span className='min-w-0 flex-1' />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size='sm'
                variant='ghost'
                className='size-8 shrink-0 px-0'
                aria-label='Inbox settings'
                title='Inbox settings'
              >
                <Settings className='size-4' aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align='end' className='w-[min(240px,calc(100vw-16px))]'>
              <DropdownMenuLabel>Inbox settings</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {[
                { title: 'Channels', url: '/inbox/channels', icon: Plug },
                { title: 'Saved Replies', url: '/inbox/saved-replies', icon: Bookmark },
                { title: 'Auto Replies', url: '/inbox/auto-replies', icon: Zap },
                { title: 'Analytics & Performance', url: '/inbox/performance', icon: TrendingUp },
              ].map((link) => (
                <DropdownMenuItem key={link.url} asChild>
                  <Link to={link.url} className='flex items-center gap-2'>
                    <link.icon className='size-3.5' aria-hidden />
                    {link.title}
                  </Link>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </Header>
      <Main
        fixed
        className={
          flush
            ? 'min-h-0 px-0 py-0 md:px-0 md:py-0'
            : 'min-h-0 px-3 py-3 md:px-4 md:py-4'
        }
      >
        {children}
      </Main>
    </>
  )
}

function CenteredState({
  icon,
  title,
  body,
  action,
}: {
  icon: ReactNode
  title: string
  body: string
  action?: ReactNode
}) {
  return (
    <div className='flex min-h-0 flex-1 items-center justify-center p-6'>
      <div className='flex w-full max-w-sm flex-col items-center gap-2 rounded-md border bg-card p-5 text-center'>
        <span className='flex size-9 items-center justify-center rounded-full bg-muted text-muted-foreground'>
          {icon}
        </span>
        <p className='text-sm font-semibold'>{title}</p>
        <p className='text-sm text-muted-foreground'>{body}</p>
        {action}
      </div>
    </div>
  )
}

/** Honest locked state when the add-on is not in the tenant's plan. */
export function InboxLockedState() {
  return (
    <CenteredState
      icon={<Lock className='size-4' aria-hidden />}
      title='Unified Inbox is an add-on'
      body='Messenger, Instagram, WhatsApp, TikTok and website chat in one workspace. This store does not have the Unified Inbox add-on yet — contact support to enable it.'
    />
  )
}

export function InboxNoAccessState() {
  return (
    <CenteredState
      icon={<ShieldAlert className='size-4' aria-hidden />}
      title='No inbox access'
      body='Your account does not have permission to view the Unified Inbox. Ask a store admin to grant inbox access.'
    />
  )
}

export function InboxErrorState({
  error,
  onRetry,
}: {
  error: unknown
  onRetry: () => void
}) {
  const classified = classifyApiError(error)
  if (classified.kind === 'feature') return <InboxLockedState />
  if (classified.kind === 'permission' || classified.kind === 'role') {
    return <InboxNoAccessState />
  }
  return (
    <CenteredState
      icon={<ShieldAlert className='size-4' aria-hidden />}
      title='Could not load the inbox'
      body={classified.message}
      action={
        <Button size='sm' variant='outline' onClick={onRetry}>
          Try again
        </Button>
      }
    />
  )
}

/**
 * Feature gate for direct navigation: once entitlements are loaded
 * without the feature, show the locked add-on state instead of fake
 * UI. While entitlements are still loading (or their fetch failed,
 * which never flips `loaded`), render the page and let the API be the
 * authority — a feature 403 lands on the same locked state via
 * InboxErrorState, so the gate can never hang on a spinner.
 */
export function InboxGate({ children }: { children: ReactNode }) {
  const hasFeature = useEntitlementsStore((s) => s.hasFeature)
  const loaded = useEntitlementsStore((s) => s.loaded)
  if (loaded && !hasFeature(INBOX_FEATURE)) {
    return <InboxLockedState />
  }
  return <>{children}</>
}
