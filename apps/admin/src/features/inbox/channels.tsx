import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, Globe, Info } from 'lucide-react'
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
    en: 'Chat on your storefront.',
    bn: 'আপনার স্টোরফ্রন্টে চ্যাট।',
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
          className='inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
        >
          <Info className='size-3.5' aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent align='end' className='w-auto max-w-xs rounded-[6px] p-3'>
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
            ? 'এই চ্যানেলের কোনো এনটিটি নেই'
            : 'No listed entity for this channel'
        }
      />
    )
  }
  return (
    <select
      aria-label={label}
      className='h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50'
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
}: {
  state: ChannelState
  entities: SalesChannelEntityOption[]
  duplicateName?: boolean
}) {
  const bn = useBn()
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState(false)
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
        bn ? 'অ্যাকাউন্টের এনটিটি লিংক আপডেট হয়েছে।' : 'Account entity link updated.',
      )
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
      })
    : null
  const idSuffix = state.externalAccountId
    ? `…${state.externalAccountId.slice(-6)}`
    : null

  return (
    <li className='flex flex-col gap-1 rounded-md border px-2.5 py-2'>
      <div className='flex items-center gap-2'>
        <div className='min-w-0 flex-1'>
          <p className='truncate text-xs font-medium'>
            {name ?? CHANNEL_LABELS[state.channel]}
          </p>
          <p className='truncate text-[11px] text-muted-foreground'>
            {state.salesChannelEntity
              ? state.salesChannelEntity.name
              : bn
                ? 'সেলস চ্যানেল এনটিটিতে লিংক করা নেই'
                : 'Not linked to a Sales Channels entity'}
          </p>
        </div>
        <HintInfo
          label={bn ? 'অ্যাকাউন্টের তথ্য' : 'About this account'}
          lines={[
            idSuffix && (bn ? `আইডি ${idSuffix}` : `ID ${idSuffix}`),
            connectedDate &&
              (bn ? `কানেক্ট হয়েছে ${connectedDate}` : `Connected ${connectedDate}`),
            state.connected &&
              !state.lastError &&
              (bn
                ? 'টেস্ট: এই অ্যাকাউন্টে মেসেজ পাঠিয়ে দেখুন ইনবক্সে আসে কিনা।'
                : 'Test: send a message to this account and check it arrives in the inbox.'),
          ]}
        />
        <StatusBadge state={state} />
      </div>
      {duplicateName && (
        <p className='truncate text-[11px] text-amber-600'>
          {bn
            ? `⚠ একই নামের আরেকটি অ্যাকাউন্ট আছে${idSuffix ? ` — আইডি ${idSuffix} দেখুন` : ''}`
            : `⚠ Another account has the same name${idSuffix ? ` — check ID ${idSuffix}` : ''}`}
        </p>
      )}
      {state.lastError && (
        <p className='text-[11px] text-destructive'>{state.lastError}</p>
      )}

      {state.connectionId && state.channel !== 'WEBSITE' && (
        <div className='flex flex-wrap items-center gap-1.5 pt-0.5'>
          <EntityPicker
            channel={state.channel}
            entities={entities}
            value={linkEntityId}
            onChange={setLinkEntityId}
            label={
              state.salesChannelEntity
                ? bn
                  ? 'এনটিটি বদলান…'
                  : 'Change entity…'
                : bn
                  ? 'এনটিটি সিলেক্ট করুন…'
                  : 'Select entity…'
            }
          />
          <Button
            size='sm'
            variant='outline'
            className='h-7 px-2 text-xs'
            disabled={!linkEntityId || linkMutation.isPending}
            onClick={() => linkMutation.mutate(linkEntityId)}
          >
            {bn ? 'লিংক' : 'Link'}
          </Button>
          {state.salesChannelEntity && (
            <Button
              size='sm'
              variant='ghost'
              className='h-7 px-2 text-xs'
              disabled={linkMutation.isPending}
              onClick={() => linkMutation.mutate(null)}
            >
              {bn ? 'আনলিংক' : 'Unlink'}
            </Button>
          )}
        </div>
      )}

      {state.connected && state.connectionId && (
        <div className='flex items-center gap-1.5 pt-0.5'>
          {confirming ? (
            <>
              <span className='text-[11px] text-muted-foreground'>
                {bn ? 'এই অ্যাকাউন্ট ডিসকানেক্ট করবেন?' : 'Disconnect this account?'}
              </span>
              <Button
                size='sm'
                variant='destructive'
                className='h-7 px-2 text-xs'
                disabled={disconnectMutation.isPending}
                onClick={() => disconnectMutation.mutate()}
              >
                {bn ? 'ডিসকানেক্ট' : 'Disconnect'}
              </Button>
              <Button
                size='sm'
                variant='ghost'
                className='h-7 px-2 text-xs'
                disabled={disconnectMutation.isPending}
                onClick={() => setConfirming(false)}
              >
                {bn ? 'ক্যানসেল' : 'Cancel'}
              </Button>
            </>
          ) : (
            <Button
              size='sm'
              variant='outline'
              className='h-7 px-2 text-xs'
              onClick={() => setConfirming(true)}
            >
              {bn ? 'ডিসকানেক্ট' : 'Disconnect'}
            </Button>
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
}: {
  channel: InboxChannel
  connections: ChannelState[]
  entities: SalesChannelEntityOption[]
}) {
  const bn = useBn()
  const queryClient = useQueryClient()
  const [intent, setIntent] = useState<ConnectIntentResult | null>(null)
  const [selectedEntityId, setSelectedEntityId] = useState('')
  const [creating, setCreating] = useState(false)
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
  const accounts = connections.filter((c) => c.connectionId)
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
          ? `সেলস চ্যানেলে “${entity.name}” এনটিটি তৈরি হয়েছে।`
          : `Entity “${entity.name}” created in Sales Channels.`,
      )
      setSelectedEntityId(entity.id)
      setCreating(false)
      setNewName('')
      setNewHandle('')
      invalidate()
    },
    onError: () =>
      toast.error(bn ? 'এনটিটি তৈরি করা যায়নি।' : 'Could not create the entity.'),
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

  const notConfigured =
    oauthConfigured === false || intent?.oauthConfigured === false
  const intentUrl =
    intent?.oauthConfigured === false
      ? undefined
      : (intent?.connectUrl ?? intent?.url)

  return (
    <section
      className='flex flex-col gap-2 overflow-hidden rounded-[4px] border bg-card p-3'
      style={{ borderTop: `3px solid ${brand.color}` }}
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
                  ? 'এনটিটি সিলেক্ট না করলে অ্যাকাউন্টের নামে নতুন এনটিটি তৈরি হবে। সিলেক্ট করলে সেটাতেই লিংক হবে।'
                  : 'No entity selected: a new entity named after the account will be created. Select an entity to link to that one instead.'),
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
            <ConnectionRow key={state.connectionId ?? `${channel}-${index}`} state={state} entities={entities} duplicateName={accounts.filter(a=>(a.displayName??a.accountName)===(state.displayName??state.accountName)).length>1} />
          ))}
        </ul>
      )}

      {storefrontBlocked && (
        <p className='text-xs text-muted-foreground'>
          {bn
            ? 'স্টোরফ্রন্ট লাগবে — ওয়েবসাইট লাইভ চ্যাট শুধু স্টোরফ্রন্ট ফিচার থাকলেই কাজ করে।'
            : 'Requires Storefront — website live chat works only with the Storefront feature.'}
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
        <p className='rounded-md bg-muted px-2 py-1.5 text-xs'>
          {intent.message}
        </p>
      )}
      {intentUrl && (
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
          <p className='text-[11px] font-medium'>
            {bn
              ? 'সেলস চ্যানেল এনটিটি (অপশনাল)'
              : 'Sales Channels entity (optional)'}
          </p>
          <div className='flex flex-wrap items-center gap-1.5'>
            <EntityPicker
              channel={channel}
              entities={entities}
              value={selectedEntityId}
              onChange={setSelectedEntityId}
              label={
                bn
                  ? 'এনটিটি সিলেক্ট করুন (বা অটো তৈরি হবে)'
                  : 'Select entity (or auto-create)'
              }
            />
            <Button
              size='sm'
              variant='ghost'
              className='h-7 px-2 text-xs'
              onClick={() => setCreating((v) => !v)}
            >
              {bn ? 'এনটিটি তৈরি করুন' : 'Create entity'}
            </Button>
          </div>
          {creating && (
            <div className='flex flex-col gap-1.5'>
              <Input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={
                  bn ? 'এনটিটির নাম, যেমন পেজের নাম' : 'Entity name, e.g. Page name'
                }
                aria-label={bn ? 'নতুন এনটিটির নাম' : 'New entity name'}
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
                      ? 'এনটিটির ইউজারনেম'
                      : 'Entity username'
                }
                className='h-8 text-sm'
              />
              <Button
                size='sm'
                variant='outline'
                className='h-7 self-start px-2 text-xs'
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
            className='h-8 text-white hover:opacity-90'
            style={connected.length > 0 ? undefined : { background: brand.gradient }}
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

  return (
    <div className='min-h-0 flex-1 overflow-y-auto'>
      <div className='grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3'>
        {groupChannels(query.data).map(({ channel, connections }) => (
          <ChannelCard
            key={channel}
            channel={channel}
            connections={connections}
            entities={entitiesQuery.data ?? []}
          />
        ))}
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
