import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ExternalLink, Globe, Info, Search } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import { useAdminLanguage } from '@/lib/language'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import {
  CHANNEL_LABELS,
  INBOX_CHANNEL_FEATURES,
  groupChannels,
  inboxApi,
  overviewChannelCount,
  overviewTotal,
  type ChannelState,
  type ConnectIntentResult,
  type InboxChannel,
  type SalesChannelEntityOption,
} from './api'
import { InboxErrorState, InboxGate, InboxShell } from './shared'
import { CHANNEL_BRAND, CHANNEL_ICON_COMPONENTS } from './channel-icons'

/**
 * All copy on this surface is rendered directly in the active admin
 * language (same pattern as blocked-list.tsx): hardcoded Bangla hints
 * used to show in English mode, and English hints would be mangled by
 * the word-level DOM translation layer in Bangla mode. One surface,
 * one language. Explanations live behind the info (i) popover, not as
 * visible text on the cards (owner UX rule).
 */
function useBn(): boolean {
  return useAdminLanguage().language === 'bn'
}

const CHANNEL_HINTS: Record<InboxChannel, { en: string; bn: string }> = {
  MESSENGER: {
    en: 'Each Facebook Page connects separately.',
    bn: 'প্রতিটা Facebook Page আলাদা করে কানেক্ট হয়।',
  },
  INSTAGRAM: {
    en: 'If the account does not appear in the list, check that it is a professional account and linked to a Facebook Page.',
    bn: 'অ্যাকাউন্ট লিস্টে না এলে দেখুন — প্রফেশনাল অ্যাকাউন্ট কিনা আর Facebook Page-এর সাথে লিংক করা কিনা।',
  },
  WHATSAPP: {
    en: 'If the number cannot be selected, check that it is in Business Manager, not connected to another provider, and has no pending payment or verification.',
    bn: 'নাম্বার সিলেক্ট করা না গেলে দেখুন — Business Manager-এ আছে কিনা, অন্য প্রোভাইডারে কানেক্ট করা কিনা, পেমেন্ট বা ভেরিফিকেশন বাকি আছে কিনা।',
  },
  TIKTOK: {
    en: 'Each TikTok account connects separately.',
    bn: 'প্রতিটা TikTok অ্যাকাউন্ট আলাদা করে কানেক্ট হয়।',
  },
  WEBSITE: {
    en: 'Chat on your EcoMate Website.',
    bn: 'আপনার EcoMate Website-এ চ্যাট।',
  },
}

/** Explanatory text behind an info (i) popover — PageInfo/InfoDisclosure pattern. */
function HintInfo({
  label,
  lines,
}: {
  label: string
  lines: (string | null | undefined | false)[]
}) {
  const items = lines.filter((l): l is string => Boolean(l))
  if (items.length === 0) return null
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type='button'
          aria-label={label}
          title={label}
          className='-m-1 inline-flex size-8 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
        >
          <Info className='size-3.5' aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent align='end' collisionPadding={12} className='w-auto max-w-[min(20rem,calc(100vw-1.5rem))] rounded-[6px] p-3'>
        <ul className='flex flex-col gap-1.5 text-xs leading-snug text-muted-foreground'>
          {items.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

function statusLabel(state: ChannelState, bn: boolean): string {
  if (state.connected) return bn ? 'কানেক্টেড' : 'Connected'
  switch (state.status) {
    case 'not_configured':
      return bn ? 'কনফিগার করা হয়নি' : 'Not configured'
    case 'not_set_up':
      return bn ? 'সেটআপ করা হয়নি' : 'Not set up'
    case 'disabled':
      return bn ? 'বন্ধ' : 'Disabled'
    case 'pending':
      return bn ? 'পেন্ডিং' : 'Pending'
    case 'error':
      return bn ? 'কানেকশনে সমস্যা' : 'Connection error'
    default:
      return bn ? 'কানেক্ট করা হয়নি' : 'Not connected'
  }
}

function StatusBadge({ state }: { state: ChannelState }) {
  const bn = useBn()
  return (
    <span
      className={cn(
        'shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold',
        state.connected
          ? 'border-success/30 bg-success-soft text-success'
          : 'bg-muted text-muted-foreground',
      )}
    >
      {statusLabel(state, bn)}
    </span>
  )
}

function EntityPicker({
  channel,
  entities,
  value,
  onChange,
  label,
}: {
  channel: InboxChannel
  entities: SalesChannelEntityOption[]
  value: string
  onChange: (value: string) => void
  label: string
}) {
  const bn = useBn()
  const options = entities
    .filter((e) => e.inboxChannel === channel)
    .map((e) => ({
      id: e.id,
      label: e.name,
      subLabel: [
        e.username ?? e.phone,
        e.linkedConnectionId
          ? bn
            ? 'আগে থেকেই কানেক্টেড'
            : 'already connected'
          : bn
            ? 'কানেক্টেড নয়'
            : 'not connected',
      ]
        .filter(Boolean)
        .join(' · '),
    }))
  if (options.length > 5) {
    return (
      <SearchableSelect
        options={options}
        value={value}
        onChange={onChange}
        placeholder={label}
        searchPlaceholder={bn ? 'এনটিটি খুঁজুন…' : 'Search entities…'}
        emptyMessage={
          bn
            ? 'এই চ্যানেলের কোনো শপ / পেজ নেই'
            : 'No shop / page listed for this channel'
        }
      />
    )
  }
  return (
    <select
      aria-label={label}
      className='h-8 min-w-0 flex-1 rounded-[4px] border border-input bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50'
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value=''>{label}</option>
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}{o.subLabel ? ` — ${o.subLabel}` : ''}
        </option>
      ))}
    </select>
  )
}

function ConnectionRow({
  state,
  entities,
  duplicateName,
  configEnabled = true,
}: {
  state: ChannelState
  entities: SalesChannelEntityOption[]
  duplicateName?: boolean
  /**
   * False when the channel feature is off / not in plan (e.g. WhatsApp):
   * config (entity link/change) is hidden entirely — only Disconnect
   * stays, so an existing connection can still be turned off.
   */
  configEnabled?: boolean
}) {
  const bn = useBn()
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [linkEntityId, setLinkEntityId] = useState('')

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['inbox-channels'] })
    queryClient.invalidateQueries({ queryKey: ['inbox-channel-entities'] })
    queryClient.invalidateQueries({ queryKey: ['inbox-conversations'] })
  }
  const disconnectMutation = useMutation({
    mutationFn: () => inboxApi.disconnect(state.connectionId as string),
    onSuccess: () => {
      toast.success(
        bn
          ? `${state.displayName ?? CHANNEL_LABELS[state.channel]} ডিসকানেক্ট করা হয়েছে।`
          : `${state.displayName ?? CHANNEL_LABELS[state.channel]} disconnected.`,
      )
      setConfirming(false)
      invalidate()
    },
    onError: () =>
      toast.error(
        bn
          ? 'এই অ্যাকাউন্ট ডিসকানেক্ট করা যায়নি।'
          : 'Could not disconnect this account.',
      ),
  })
  const linkMutation = useMutation({
    mutationFn: (entityId: string | null) =>
      inboxApi.linkConnectionEntity(state.connectionId as string, entityId),
    onSuccess: () => {
      toast.success(
        bn ? 'শপ / পেজ লিংক আপডেট হয়েছে।' : 'Shop / Page link updated.',
      )
      setLinkEntityId('')
      invalidate()
    },
    onError: () =>
      toast.error(
        bn
          ? 'এই অ্যাকাউন্ট লিংক করা যায়নি। হয়তো অন্য কানেক্টেড অ্যাকাউন্টে লিংক করা আছে।'
          : 'Could not link this account. It may already be linked to another connected account.',
      ),
  })

  const name =
    state.displayName ?? state.accountName ?? state.externalAccountId
  const connectedDate = state.connectedAt
    ? new Date(state.connectedAt).toLocaleDateString(bn ? 'bn-BD' : undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'Asia/Dhaka',
      })
    : null
  const idSuffix = state.externalAccountId
    ? `…${state.externalAccountId.slice(-6)}`
    : null
  const detailsLabel = bn ? 'অ্যাকাউন্টের তথ্য' : 'Account details'

  // One visible action per account: Disconnect. Entity link/change and
  // account facts live in the expandable details behind the info (i)
  // button — Link/Unlink next to Disconnect read as the same thing
  // (Boss, 2026-12-16) and cluttered every row.
  return (
    <li className='flex flex-col rounded-[4px] border px-2.5 py-1.5'>
      <div className='flex items-center gap-1.5'>
        <button
          type='button'
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className='min-w-0 flex-1 cursor-pointer touch-manipulation py-1 text-start'
        >
          <span className='block truncate text-xs font-medium'>
            {name ?? CHANNEL_LABELS[state.channel]}
            {duplicateName && (
              <span className='text-amber-600' aria-hidden> ⚠</span>
            )}
          </span>
          {state.salesChannelEntity && (
            <span className='block truncate text-[11px] text-muted-foreground'>
              {state.salesChannelEntity.name}
            </span>
          )}
        </button>
        <StatusBadge state={state} />
        {state.connected && state.connectionId && !confirming && (
          <Button
            size='sm'
            variant='outline'
            className='h-7 shrink-0 rounded-[4px] px-2 text-xs'
            onClick={() => setConfirming(true)}
          >
            {bn ? 'ডিসকানেক্ট' : 'Disconnect'}
          </Button>
        )}
        <button
          type='button'
          aria-expanded={expanded}
          aria-label={detailsLabel}
          title={detailsLabel}
          onClick={() => setExpanded((v) => !v)}
          className='-m-0.5 inline-flex size-8 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
        >
          {expanded ? (
            <ChevronDown className='size-4' aria-hidden />
          ) : (
            <Info className='size-4' aria-hidden />
          )}
        </button>
      </div>

      {confirming && (
        <div className='flex flex-wrap items-center gap-1.5 pb-1 pt-0.5'>
          <span className='text-[11px] text-muted-foreground'>
            {bn ? 'এই অ্যাকাউন্ট ডিসকানেক্ট করবেন?' : 'Disconnect this account?'}
          </span>
          <Button
            size='sm'
            variant='destructive'
            className='h-7 rounded-[4px] px-2 text-xs'
            disabled={disconnectMutation.isPending}
            onClick={() => disconnectMutation.mutate()}
          >
            {bn ? 'ডিসকানেক্ট' : 'Disconnect'}
          </Button>
          <Button
            size='sm'
            variant='ghost'
            className='h-7 rounded-[4px] px-2 text-xs'
            disabled={disconnectMutation.isPending}
            onClick={() => setConfirming(false)}
          >
            {bn ? 'ক্যানসেল' : 'Cancel'}
          </Button>
        </div>
      )}

      {state.lastError && !expanded && (
        <p className='pb-1 text-[11px] text-destructive'>{state.lastError}</p>
      )}

      {expanded && (
        <div className='flex flex-col gap-1.5 border-t pb-1 pt-2'>
          <ul className='flex flex-col gap-1 text-[11px] leading-snug text-muted-foreground'>
            {idSuffix && <li>{bn ? `আইডি ${idSuffix}` : `ID ${idSuffix}`}</li>}
            {connectedDate && (
              <li>{bn ? `কানেক্ট হয়েছে ${connectedDate}` : `Connected ${connectedDate}`}</li>
            )}
            {duplicateName && (
              <li className='text-amber-600'>
                {bn
                  ? `⚠ একই নামের আরেকটি অ্যাকাউন্ট আছে${idSuffix ? ` — আইডি ${idSuffix} দেখুন` : ''}`
                  : `⚠ Another account has the same name${idSuffix ? ` — check ID ${idSuffix}` : ''}`}
              </li>
            )}
            {state.connected && !state.lastError && (
              <li>
                {bn
                  ? 'টেস্ট: এই অ্যাকাউন্টে মেসেজ পাঠিয়ে দেখুন ইনবক্সে আসে কিনা।'
                  : 'Test: send a message to this account and check it arrives in the inbox.'}
              </li>
            )}
            {state.lastError && (
              <li className='text-destructive'>{state.lastError}</li>
            )}
          </ul>

          {configEnabled && state.connectionId && state.channel !== 'WEBSITE' && (
            <div className='flex flex-col gap-1.5'>
              <p className='text-[11px] font-medium'>
                {state.salesChannelEntity
                  ? bn
                    ? `শপ / পেজ: ${state.salesChannelEntity.name}`
                    : `Shop / Page: ${state.salesChannelEntity.name}`
                  : bn
                    ? 'শপ / পেজে লিংক করা নেই'
                    : 'Not linked to a shop / page'}
              </p>
              <div className='flex flex-wrap items-center gap-1.5'>
                <EntityPicker
                  channel={state.channel}
                  entities={entities}
                  value={linkEntityId}
                  onChange={setLinkEntityId}
                  label={
                    state.salesChannelEntity
                      ? bn
                        ? 'শপ / পেজ বদলান…'
                        : 'Change shop / page…'
                      : bn
                        ? 'শপ / পেজ সিলেক্ট করুন…'
                        : 'Select shop / page…'
                  }
                />
                <Button
                  size='sm'
                  variant='outline'
                  className='h-7 rounded-[4px] px-2 text-xs'
                  disabled={!linkEntityId || linkMutation.isPending}
                  onClick={() => linkMutation.mutate(linkEntityId)}
                >
                  {bn ? 'শপ / পেজ লিংক করুন' : 'Link shop / page'}
                </Button>
                {state.salesChannelEntity && (
                  <Button
                    size='sm'
                    variant='ghost'
                    className='h-7 rounded-[4px] px-2 text-xs'
                    disabled={linkMutation.isPending}
                    onClick={() => linkMutation.mutate(null)}
                  >
                    {bn ? 'লিংক সরান' : 'Remove link'}
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </li>
  )
}

function ChannelCard({
  channel,
  connections,
  entities,
  searchQuery = '',
}: {
  channel: InboxChannel
  connections: ChannelState[]
  entities: SalesChannelEntityOption[]
  searchQuery?: string
}) {
  const bn = useBn()
  const queryClient = useQueryClient()
  const [intent, setIntent] = useState<ConnectIntentResult | null>(null)
  const [selectedEntityId, setSelectedEntityId] = useState('')
  const [creating, setCreating] = useState(false)
  const [entityOpen, setEntityOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [newHandle, setNewHandle] = useState('')
  const hasFeature = useEntitlementsStore((s) => s.hasFeature)
  const entitlementsLoaded = useEntitlementsStore((s) => s.loaded)
  // Per-channel micro: hide a channel with nothing connected when it
  // is not in the plan; a channel with existing connections stays
  // visible (history/disconnect) with connect controls disabled.
  // While entitlements load, render normally — the API is authority.
  const featureIncluded =
    !entitlementsLoaded || hasFeature(INBOX_CHANNEL_FEATURES[channel])
  const isWebsite = channel === 'WEBSITE'
  const brand = CHANNEL_BRAND[channel]
  const BrandIcon = CHANNEL_ICON_COMPONENTS[channel]

  const connected = connections.filter((c) => c.connected)
  const allAccounts = connections.filter((c) => c.connectionId)
  const q = searchQuery.trim().toLowerCase()
  const accounts = q
    ? allAccounts.filter((c) =>
        [c.displayName, c.accountName, c.externalAccountId, c.salesChannelEntity?.name]
          .filter(Boolean)
          .some((v) => (v as string).toLowerCase().includes(q)),
      )
    : allAccounts
  const oauthConfigured = connections.some((c) => c.oauthConfigured === true)
    ? true
    : connections.some((c) => c.oauthConfigured === false)
      ? false
      : undefined
  const storefrontBlocked =
    isWebsite && connections.some((c) => c.storefrontEnabled === false)
  const websiteState = connections[0]

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['inbox-channels'] })
    queryClient.invalidateQueries({ queryKey: ['inbox-channel-entities'] })
  }

  const websiteMutation = useMutation({
    mutationFn: (enable: boolean) =>
      enable ? inboxApi.enableWebsite() : inboxApi.disableWebsite(),
    onSuccess: (_data, enable) => {
      toast.success(
        bn
          ? enable
            ? 'ওয়েবসাইট চ্যাট চালু হয়েছে।'
            : 'ওয়েবসাইট চ্যাট বন্ধ হয়েছে।'
          : enable
            ? 'Website chat enabled.'
            : 'Website chat disabled.',
      )
      invalidate()
    },
    onError: () =>
      toast.error(
        bn ? 'ওয়েবসাইট চ্যাট আপডেট করা যায়নি।' : 'Could not update website chat.',
      ),
  })

  const createEntityMutation = useMutation({
    mutationFn: () =>
      inboxApi.createChannelEntity({
        channel,
        name: newName.trim(),
        ...(channel === 'WHATSAPP'
          ? { phone: newHandle.trim() }
          : newHandle.trim()
            ? { username: newHandle.trim() }
            : {}),
      }),
    onSuccess: (entity) => {
      toast.success(
        bn
          ? `“${entity.name}” শপ / পেজ তৈরি হয়েছে।`
          : `Shop / Page “${entity.name}” created.`,
      )
      setSelectedEntityId(entity.id)
      setCreating(false)
      setNewName('')
      setNewHandle('')
      invalidate()
    },
    onError: () =>
      toast.error(bn ? 'শপ / পেজ তৈরি করা যায়নি।' : 'Could not create the shop / page.'),
  })

  const connectMutation = useMutation({
    mutationFn: () =>
      inboxApi.connectIntent(channel, selectedEntityId || undefined),
    onSuccess: (result) => {
      setIntent(result)
      const url = result.connectUrl ?? result.url
      if (result.oauthConfigured !== false && url) {
        // WhatsApp opens EcoMate's central connect page (platform
        // origin): Meta's JS SDK domain allowlist is exact-origin
        // with no wildcard, so tenant subdomains/custom domains must
        // never run Embedded Signup themselves. The central page
        // postMessages completion back to this origin only.
        const popup = window.open(
          url, '_blank', 'noopener=no,width=640,height=760',
        )
        if (!popup) {
          toast.error(
            bn
              ? 'কানেক্ট করতে এই সাইটের পপআপ অনুমতি দিন।'
              : 'Allow popups for this site to connect.',
          )
          return
        }
        let centralOrigin = ''
        try { centralOrigin = new URL(url).origin } catch { /* ignore */ }
        const onMessage = (event: MessageEvent) => {
          if (event.origin !== centralOrigin) return
          const data = event.data as { type?: string; ok?: boolean }
          if (data?.type !== 'ecomate-whatsapp-connect') return
          window.removeEventListener('message', onMessage)
          if (data.ok)
            toast.success(bn ? 'WhatsApp কানেক্ট হয়েছে।' : 'WhatsApp connected.')
          invalidate()
        }
        window.addEventListener('message', onMessage)
        window.setTimeout(
          () => window.removeEventListener('message', onMessage), 15 * 60 * 1000,
        )
        // Fallback refresh for flows without postMessage (Messenger etc).
        window.setTimeout(invalidate, 8000)
      } else if (!result.message) {
        toast.info(
          bn
            ? `${CHANNEL_LABELS[channel]} এখনো প্ল্যাটফর্মে কনফিগার করা হয়নি।`
            : `${CHANNEL_LABELS[channel]} is not configured on the platform yet.`,
        )
      }
      invalidate()
    },
    onError: () =>
      toast.error(
        bn
          ? `${CHANNEL_LABELS[channel]} কানেকশন শুরু করা যায়নি।`
          : `Could not start the ${CHANNEL_LABELS[channel]} connection.`,
      ),
  })

  if (
    !featureIncluded &&
    !connections.some((c) => c.connected || c.connectionId)
  ) {
    return null
  }

  if (q && accounts.length === 0) return null

  const notConfigured =
    oauthConfigured === false || intent?.oauthConfigured === false
  const intentUrl =
    intent?.oauthConfigured === false
      ? undefined
      : (intent?.connectUrl ?? intent?.url)

  return (
    <section
      className='flex flex-col gap-2 overflow-hidden rounded-[4px] border bg-card p-3'
      style={{ borderTop: '3px solid var(--primary)' }}
    >
      <div className='flex items-start gap-2.5'>
        <span
          className='flex size-10 shrink-0 items-center justify-center rounded-[4px] text-white shadow-sm'
          style={{ background: brand.gradient }}
          aria-hidden
        >
          {BrandIcon ? <BrandIcon className='size-5' /> : <Globe className='size-5' aria-hidden />}
        </span>
        <div className='flex min-w-0 flex-1 items-center gap-0.5'>
          <p className='truncate text-sm font-semibold'>
            {CHANNEL_LABELS[channel]}
          </p>
          <HintInfo
            label={
              bn
                ? `${CHANNEL_LABELS[channel]} সম্পর্কে`
                : `About ${CHANNEL_LABELS[channel]}`
            }
            lines={[
              bn ? CHANNEL_HINTS[channel].bn : CHANNEL_HINTS[channel].en,
              !isWebsite &&
                (bn
                  ? 'শপ / পেজ সিলেক্ট না করলে অ্যাকাউন্টের নামে নতুন শপ / পেজ তৈরি হবে। সিলেক্ট করলে সেটাতেই লিংক হবে।'
                  : 'No shop / page selected: a new one named after the account will be created. Select one to link to that instead.'),
              bn
                ? 'কানেক্টের পর: ১) টেস্ট মেসেজ পাঠান ২) কে রিপ্লাই দেবে ঠিক করুন ৩) অটো-রিপ্লাইয়ের অবস্থা দেখুন।'
                : 'After connecting: 1) send a test message 2) assign who replies 3) check the auto-reply status.',
            ]}
          />
        </div>
        {!isWebsite && (
          <span
            className='shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold'
            style={{ backgroundColor: `${brand.color}1a`, color: brand.color }}
          >
            {bn ? `${connected.length}টি কানেক্টেড` : `${connected.length} connected`}
          </span>
        )}
        {isWebsite && websiteState && <StatusBadge state={websiteState} />}
        {!featureIncluded && (
          <span className='shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-semibold text-muted-foreground'>
            {bn ? 'আপনার প্ল্যানে নেই' : 'Not included in your plan'}
          </span>
        )}
      </div>

      {!isWebsite && accounts.length > 0 && (
        <ul className='flex flex-col gap-1.5'>
          {accounts.map((state, index) => (
            <ConnectionRow key={state.connectionId ?? `${channel}-${index}`} state={state} entities={entities} configEnabled={featureIncluded} duplicateName={allAccounts.filter(a=>(a.displayName??a.accountName)===(state.displayName??state.accountName)).length>1} />
          ))}
        </ul>
      )}

      {storefrontBlocked && (
        <p className='text-xs text-muted-foreground'>
          {bn
            ? 'EcoMate Website লাগবে — ওয়েবসাইট লাইভ চ্যাট শুধু EcoMate Website ফিচার থাকলেই কাজ করে।'
            : 'Requires EcoMate Website — website live chat works only with the EcoMate Website feature.'}
        </p>
      )}
      {notConfigured && !isWebsite && (
        <p className='text-xs text-muted-foreground'>
          {bn
            ? 'এই চ্যানেল এখনো প্ল্যাটফর্মে কনফিগার করা হয়নি। কানেক্ট করতে গেলে কী লাগবে জানানো হবে।'
            : 'This channel is not configured on the platform yet. Connecting will explain what is needed.'}
        </p>
      )}
      {intent?.message && (
        <p className='rounded-[4px] bg-muted px-2 py-1.5 text-xs'>
          {intent.message}
        </p>
      )}
      {featureIncluded && intentUrl && (
        <a
          href={intentUrl}
          target='_blank'
          rel='noreferrer'
          className='inline-flex items-center gap-1 text-xs font-medium text-primary-ink hover:underline'
        >
          {bn ? 'কানেক্ট করা চালিয়ে যান' : 'Continue connecting'}
          <ExternalLink className='size-3' aria-hidden />
        </a>
      )}

      {!isWebsite && featureIncluded && (
        <div className='flex flex-col gap-1.5 border-t pt-2'>
          <button
            type='button'
            aria-expanded={entityOpen || Boolean(selectedEntityId)}
            onClick={() => setEntityOpen((v) => !v)}
            className='flex cursor-pointer touch-manipulation items-center gap-1 self-start py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground'
          >
            {bn
              ? 'শপ / পেজ (ঐচ্ছিক)'
              : 'Shop / Page (optional)'}
            <ChevronDown
              className={cn('size-3.5 transition-transform', (entityOpen || selectedEntityId) && 'rotate-180')}
              aria-hidden
            />
          </button>
          {(entityOpen || selectedEntityId) && (
          <>
          <div className='flex flex-wrap items-center gap-1.5'>
            <EntityPicker
              channel={channel}
              entities={entities}
              value={selectedEntityId}
              onChange={setSelectedEntityId}
              label={
                bn
                  ? 'শপ / পেজ সিলেক্ট করুন (বা অটো তৈরি হবে)'
                  : 'Select shop / page (or auto-create)'
              }
            />
            <Button
              size='sm'
              variant='ghost'
              className='h-7 rounded-[4px] px-2 text-xs'
              onClick={() => setCreating((v) => !v)}
            >
              {bn ? 'শপ / পেজ তৈরি করুন' : 'Create shop / page'}
            </Button>
          </div>
          {creating && (
            <div className='flex flex-col gap-1.5'>
              <Input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={
                  bn ? 'শপ / পেজের নাম' : 'Shop / Page name'
                }
                aria-label={bn ? 'নতুন শপ / পেজের নাম' : 'New shop / page name'}
                className='h-8 text-sm'
              />
              <Input
                value={newHandle}
                onChange={(e) => setNewHandle(e.target.value)}
                placeholder={
                  channel === 'WHATSAPP'
                    ? bn
                      ? 'WhatsApp নাম্বার'
                      : 'WhatsApp number'
                    : bn
                      ? 'ইউজারনেম (অপশনাল)'
                      : 'Username (optional)'
                }
                aria-label={
                  channel === 'WHATSAPP'
                    ? bn
                      ? 'WhatsApp নাম্বার'
                      : 'WhatsApp number'
                    : bn
                      ? 'শপ / পেজের ইউজারনেম'
                      : 'Shop / Page username'
                }
                className='h-8 text-sm'
              />
              <Button
                size='sm'
                variant='outline'
                className='h-7 self-start rounded-[4px] px-2 text-xs'
                disabled={
                  !newName.trim() ||
                  (channel === 'WHATSAPP' && !newHandle.trim()) ||
                  createEntityMutation.isPending
                }
                onClick={() => createEntityMutation.mutate()}
              >
                {bn ? 'তৈরি করে সিলেক্ট করুন' : 'Create and select'}
              </Button>
            </div>
          )}
          </>
          )}
        </div>
      )}

      <div className='mt-auto flex items-center justify-between gap-2 pt-1'>
        {isWebsite ? (
          <>
            <label htmlFor='inbox-website-toggle' className='text-xs font-medium'>
              {bn ? 'ওয়েবসাইট চ্যাট' : 'Website chat'}
            </label>
            <Switch
              id='inbox-website-toggle'
              checked={
                Boolean(websiteState?.enabled) &&
                !storefrontBlocked &&
                featureIncluded
              }
              disabled={
                websiteMutation.isPending ||
                storefrontBlocked ||
                !featureIncluded
              }
              onCheckedChange={(checked) => websiteMutation.mutate(checked)}
              aria-label={bn ? 'ওয়েবসাইট চ্যাট চালু করুন' : 'Enable website chat'}
            />
          </>
        ) : (
          <Button
            size='sm'
            variant={connected.length > 0 ? 'outline' : 'default'}
            className={
              connected.length > 0
                ? // Outline sits on the card surface: brand-coloured
                  // text/border, never white (white-on-white bug).
                  // Disabled keeps the brand colour at reduced
                  // opacity so the label stays readable.
                  'h-8 rounded-[4px] font-medium hover:opacity-90 disabled:opacity-60'
                : 'h-8 rounded-[4px] text-white hover:opacity-90 disabled:opacity-60'
            }
            style={
              connected.length > 0
                ? {
                    // TikTok brand colour is black: unreadable on a
                    // dark card, so fall back to the theme foreground.
                    color:
                      brand.color === '#000000'
                        ? 'var(--foreground)'
                        : brand.color,
                    borderColor: brand.color,
                  }
                : { background: brand.gradient }
            }
            disabled={connectMutation.isPending || !featureIncluded}
            onClick={() => connectMutation.mutate()}
          >
            {connected.length > 0
              ? bn
                ? 'আবার কানেক্ট / আরেকটি কানেক্ট করুন'
                : 'Reconnect / connect another'
              : bn
                ? 'অ্যাকাউন্ট কানেক্ট করুন'
                : 'Connect account'}
          </Button>
        )}
      </div>
    </section>
  )
}

function ChannelsBody() {
  const bn = useBn()
  const [tab, setTab] = useState<InboxChannel | 'ALL'>('ALL')
  const [search, setSearch] = useState('')
  const query = useQuery({
    queryKey: ['inbox-channels'],
    queryFn: inboxApi.channels,
    staleTime: 30_000,
  })
  const entitiesQuery = useQuery({
    queryKey: ['inbox-channel-entities'],
    queryFn: () => inboxApi.channelEntities(),
    staleTime: 30_000,
  })
  // Same overview source as the sidebar platform counts — tab counts
  // are conversations, identical numbers on both surfaces (they used
  // to count connected accounts here and contradicted the sidebar).
  const overviewQuery = useQuery({
    queryKey: ['inbox-overview'],
    queryFn: inboxApi.overview,
    staleTime: 30_000,
  })

  if (query.isPending) {
    return (
      <p className='text-sm text-muted-foreground' role='status'>
        {bn ? 'চ্যানেল লোড হচ্ছে…' : 'Loading channels…'}
      </p>
    )
  }
  if (query.isError) {
    return (
      <InboxErrorState error={query.error} onRetry={() => query.refetch()} />
    )
  }

  const groups = groupChannels(query.data)
  const totalAccounts = query.data.filter((c) => c.connectionId).length
  const visible =
    tab === 'ALL' ? groups : groups.filter((g) => g.channel === tab)
  const searching = search.trim().length > 0
  const anyMatch =
    !searching ||
    visible.some((g) =>
      g.connections.some(
        (c) =>
          c.connectionId &&
          [c.displayName, c.accountName, c.externalAccountId, c.salesChannelEntity?.name]
            .filter(Boolean)
            .some((v) =>
              (v as string).toLowerCase().includes(search.trim().toLowerCase()),
            ),
      ),
    )

  // This surface localizes itself (useBn) — keep the DOM translation
  // layer out so it cannot mangle Bangla copy or account names.
  return (
    <div data-no-translate className='flex min-h-0 flex-1 flex-col gap-2.5'>
      <div className='flex flex-wrap items-center gap-2'>
        <div
          role='tablist'
          aria-label={bn ? 'প্ল্যাটফর্ম' : 'Platforms'}
          className='flex max-w-full gap-1 overflow-x-auto pb-0.5'
        >
          {(['ALL', ...groups.map((g) => g.channel)] as const).map((key) => {
            const count =
              key === 'ALL'
                ? overviewTotal(overviewQuery.data)
                : overviewChannelCount(overviewQuery.data, key)
            const active = tab === key
            return (
              <button
                key={key}
                type='button'
                role='tab'
                aria-selected={active}
                onClick={() => setTab(key)}
                className={cn(
                  'h-7 shrink-0 cursor-pointer touch-manipulation whitespace-nowrap rounded-[4px] border px-2.5 text-xs font-medium transition-colors',
                  active
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'bg-card text-muted-foreground hover:text-foreground',
                )}
              >
                {key === 'ALL' ? (bn ? 'সব' : 'All') : CHANNEL_LABELS[key]}
                {count !== undefined && count > 0 && <span className='opacity-70'> {count}</span>}
              </button>
            )
          })}
        </div>
        {totalAccounts > 6 && (
          <div className='relative ms-auto w-full sm:w-56'>
            <Search
              className='pointer-events-none absolute start-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground'
              aria-hidden
            />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={bn ? 'অ্যাকাউন্ট খুঁজুন…' : 'Search accounts…'}
              aria-label={bn ? 'অ্যাকাউন্ট খুঁজুন' : 'Search accounts'}
              className='h-8 rounded-[4px] ps-7 text-sm'
            />
          </div>
        )}
      </div>

      <div className='min-h-0 flex-1 overflow-y-auto'>
        {searching && !anyMatch ? (
          <p className='py-6 text-center text-sm text-muted-foreground'>
            {bn ? 'কোনো অ্যাকাউন্ট পাওয়া যায়নি।' : 'No accounts found.'}
          </p>
        ) : (
          <div className='grid grid-cols-1 items-start gap-3 sm:grid-cols-2 xl:grid-cols-3'>
            {visible.map(({ channel, connections }) => (
              <ChannelCard
                key={channel}
                channel={channel}
                connections={connections}
                entities={entitiesQuery.data ?? []}
                searchQuery={search}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export function InboxChannels() {
  return (
    <InboxShell title='Channels'>
      <InboxGate>
        <ChannelsBody />
      </InboxGate>
    </InboxShell>
  )
}
