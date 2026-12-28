import { useLocation, useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { Globe, MessagesSquare } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useAdminLanguage } from '@/lib/language'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { useSidebar } from '@/components/ui/sidebar'
import {
  CHANNEL_LABELS,
  INBOX_CHANNELS,
  INBOX_CHANNEL_FEATURES,
  inboxApi,
  overviewChannelCount,
  overviewTotal,
  type InboxChannel,
} from './api'
import { CHANNEL_BRAND, CHANNEL_ICON_COMPONENTS } from './channel-icons'
import { useInboxChannelFilter } from './channel-filter-store'
import { WebsiteFilterSelect } from '@/features/channels/websites/website-filter'

/**
 * Platform filter in the (otherwise empty) inbox app sidebar
 * (Boss 2026-12-16): All by default, then each platform with its real
 * brand logo + light brand colour, compact minimal rows. Shares the
 * one filter state with the conversation list; the mobile Filters
 * popover channel select stays as the small-screen path (this list is
 * also reachable in the mobile sidebar drawer).
 */
export function InboxPlatformFilter() {
  const bn = useAdminLanguage().language === 'bn'
  const channel = useInboxChannelFilter((s) => s.channel)
  const setChannel = useInboxChannelFilter((s) => s.setChannel)
  const websiteId = useInboxChannelFilter((s) => s.websiteId)
  const setWebsiteId = useInboxChannelFilter((s) => s.setWebsiteId)
  const hasFeature = useEntitlementsStore((s) => s.hasFeature)
  const entitlementsLoaded = useEntitlementsStore((s) => s.loaded)
  const { setOpenMobile } = useSidebar()
  const pathname = useLocation({ select: (location) => location.pathname })
  const navigate = useNavigate()

  // Same cache key as the conversation list — counts are free.
  const overviewQuery = useQuery({
    queryKey: ['inbox-overview'],
    queryFn: inboxApi.overview,
    staleTime: 30_000,
  })
  const overview = overviewQuery.data

  const platforms = INBOX_CHANNELS.filter(
    (c) =>
      (!entitlementsLoaded || hasFeature(INBOX_CHANNEL_FEATURES[c])) &&
      // 0-count platforms are hidden (a channel missing from
      // byChannel is 0 once the overview loaded — it used to stay
      // visible with no count); the selected one stays so the
      // active filter never vanishes under the user.
      channel === c ||
        overviewChannelCount(overview, c) === undefined ||
        (overviewChannelCount(overview, c) ?? 0) > 0,
  )

  const pick = (next: InboxChannel | '') => {
    setChannel(next)
    setOpenMobile(false)
    if (pathname !== '/inbox') void navigate({ to: '/inbox' })
  }

  const row = (
    value: InboxChannel | '',
    label: string,
    count: number | undefined,
    icon: React.ReactNode,
    brandColor?: string,
  ) => {
    const selected = channel === value
    return (
      <button
        key={value || 'all'}
        type='button'
        aria-pressed={selected}
        aria-label={label}
        title={label}
        onClick={() => pick(value)}
        className={cn(
          'flex h-8 w-full items-center gap-2 rounded-[4px] px-2 text-[12.5px] transition-colors',
          'group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0',
          selected
            ? brandColor
              ? 'font-semibold text-foreground'
              : 'bg-primary-soft font-semibold text-primary-ink'
            : 'font-medium text-muted-foreground hover:bg-muted hover:text-foreground',
        )}
        style={
          selected && brandColor
            ? { backgroundColor: `${brandColor}1a` }
            : undefined
        }
      >
        {icon}
        <span className='min-w-0 flex-1 truncate text-left group-data-[collapsible=icon]:hidden'>
          {label}
        </span>
        {count !== undefined && count > 0 && (
          <span
            className={cn(
              'shrink-0 rounded-full px-1.5 py-px text-[10px] font-semibold tabular-nums group-data-[collapsible=icon]:hidden',
              selected ? 'bg-background/70' : 'bg-muted text-muted-foreground',
            )}
          >
            {count}
          </span>
        )}
      </button>
    )
  }

  return (
    <div className='px-2 pt-1 pb-3' role='group' aria-label={bn ? 'প্ল্যাটফর্ম' : 'Platforms'}>
      <p className='px-2 pb-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase group-data-[collapsible=icon]:hidden'>
        {bn ? 'প্ল্যাটফর্ম' : 'Platforms'}
      </p>
      <div className='flex flex-col gap-0.5'>
        {row(
          '',
          bn ? 'সব' : 'All',
          overviewTotal(overview),
          <span
            className={cn(
              'flex size-5 shrink-0 items-center justify-center rounded-[4px]',
              channel === ''
                ? 'bg-primary text-primary-foreground'
                : 'bg-muted text-muted-foreground',
            )}
            aria-hidden
          >
            <MessagesSquare className='size-3' />
          </span>,
        )}
        {platforms.map((platform) => {
          const brand = CHANNEL_BRAND[platform]
          const Icon = CHANNEL_ICON_COMPONENTS[platform]
          return row(
            platform,
            platform === 'WEBSITE' && bn
              ? 'ওয়েবসাইট'
              : CHANNEL_LABELS[platform],
            overviewChannelCount(overview, platform),
            <span
              className='flex size-5 shrink-0 items-center justify-center rounded-[4px] text-white'
              style={{ background: brand?.gradient }}
              aria-hidden
            >
              {Icon ? (
                <Icon className='size-3' />
              ) : (
                <Globe className='size-3' />
              )}
            </span>,
            brand?.color,
          )
        })}
      </div>
      {/* Phase 7: hidden unless >1 EcoMate Website. */}
      <div className='px-2 pt-2 group-data-[collapsible=icon]:hidden'>
        <WebsiteFilterSelect
          value={websiteId}
          onChange={setWebsiteId}
          className='h-8 w-full rounded-[4px] border-border/60 bg-background/80 text-xs shadow-2xs focus:bg-background'
        />
      </div>
    </div>
  )
}
