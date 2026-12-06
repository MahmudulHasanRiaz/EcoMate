import type { ReactNode } from 'react'
import { Bookmark, Lock, MessagesSquare, Plug, Settings, ShieldAlert, TrendingUp, Zap } from 'lucide-react'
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
import { CHANNEL_LABELS, INBOX_FEATURE, type InboxChannel } from './api'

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
  })
}

export function channelLabel(channel: string): string {
  return CHANNEL_LABELS[channel as InboxChannel] ?? channel
}

export function ChannelBadge({ channel }: { channel: string }) {
  return (
    <span className='inline-flex shrink-0 items-center rounded-full border border-border bg-muted/60 px-1.5 py-px text-[10px] font-medium text-muted-foreground'>
      {channelLabel(channel)}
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
