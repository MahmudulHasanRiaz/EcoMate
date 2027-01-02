import { Link } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Bell } from 'lucide-react'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { useAuthStore } from '@/stores/auth-store'
import { inboxApi } from '@/features/inbox/api'
import { unreadBadgeText } from '@/lib/unread-badge'
import { Button } from '@/components/ui/button'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'

/**
 * Header notification bell — one entry point on every page, beside the
 * account menu. Absent = hidden: without the admin_notifications
 * feature there is no bell at all (never a locked/disabled one).
 *
 * Badge = REAL inbox unread (`GET /inbox/overview` unreadCount,
 * shared `inbox-overview` cache with the inbox page, 60s poll so
 * it stays fresh off-page; realtime invalidates the same key).
 * Only fetched when admin_unified_inbox is also enabled; zero,
 * unknown or error renders no badge — never a fake count. There
 * is no in-app notifications table yet (see platform
 * notifications module design/blocker), so inbox unread is the
 * one honest unread source.
 */
export function HeaderNotifications() {
  const features = useEntitlementsStore((s) => s.features)
  const user = useAuthStore((s) => s.auth.user)
  // Role-targeted strategy: inbox/order notifications only to
  // operational inbox holders; never broadcast to every user.
  // Effective permissions are the truth (a preset can restrict an
  // admin); role alone must not start a poll the backend will 403.
  const canSeeInbox = user?.role === 'superadmin' || (user?.permissions ?? []).includes('view_inbox')
  const canView =
    features.includes('*') || features.includes('admin_notifications')
  const inboxEnabled =
    features.includes('*') || features.includes('admin_unified_inbox')
  // Isolated shells/tests may render the header without a
  // QueryClientProvider — the bell must still render (no badge),
  // never crash the shell. useQuery itself throws without a
  // client, so the query lives in a child mounted only with one.
  let hasQueryClient = true
  try {
    useQueryClient()
  } catch {
    hasQueryClient = false
  }
  if (!canView) return null
  if (!hasQueryClient || !inboxEnabled || !canSeeInbox) return <BellLink badge={null} />
  return <HeaderNotificationsWithUnread />
}

function HeaderNotificationsWithUnread() {
  const overviewQuery = useQuery({
    queryKey: ['inbox-overview'],
    queryFn: inboxApi.overview,
    staleTime: 30_000,
    refetchInterval: 60_000,
  })
  const badge = unreadBadgeText(
    overviewQuery.isError ? null : overviewQuery.data?.unreadCount,
  )
  return <BellLink badge={badge} />
}

function BellLink({ badge }: { badge: string | null }) {

  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            asChild
            variant='ghost'
            size='icon'
            className='relative size-10 sm:size-8 shrink-0 rounded-md'
          >
            <Link
              to={badge ? '/inbox' : '/mon/notifications'}
              aria-label={
                badge ? `Notifications ${badge} unread` : 'Notifications'
              }
              title='Notifications'
            >
              <Bell className='size-4' aria-hidden />
              {badge ? (
                <span
                  aria-hidden
                  className='absolute -top-1 -inset-e-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] leading-none font-semibold text-white'
                >
                  {badge}
                </span>
              ) : null}
            </Link>
          </Button>
        </TooltipTrigger>
        <TooltipContent>Notifications</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
