import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, Globe } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SearchableSelect } from '@/components/ui/searchable-select'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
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

const CHANNEL_HINTS: Record<InboxChannel, string> = {
  MESSENGER: 'Each Facebook Page connects separately',
  INSTAGRAM:
    'Account list-এ না এলে: professional account কিনা ও Facebook Page-এর সাথে linked কিনা যাচাই করুন',
  WHATSAPP:
    'Number selectable না হলে: Business Manager-এ আছে কিনা, অন্য provider-এ connected কিনা, payment/verification বাকি কিনা যাচাই করুন',
  TIKTOK: 'Each TikTok account connects separately',
  WEBSITE: 'Chat on your storefront',
}

function statusLabel(state: ChannelState): string {
  if (state.connected) return 'Connected'
  switch (state.status) {
    case 'not_configured':
      return 'Not configured'
    case 'not_set_up':
      return 'Not set up'
    case 'disabled':
      return 'Disabled'
    case 'pending':
      return 'Pending'
    case 'error':
      return 'Connection error'
    default:
      return 'Not connected'
  }
}

function StatusBadge({ state }: { state: ChannelState }) {
  return (
    <span
      className={cn(
        'shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold',
        state.connected
          ? 'border-success/30 bg-success-soft text-success'
          : 'bg-muted text-muted-foreground',
      )}
    >
      {statusLabel(state)}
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
  const options = entities
    .filter((e) => e.inboxChannel === channel)
    .map((e) => ({
      id: e.id,
      label: e.name,
      subLabel: [
        e.username ?? e.phone,
        e.linkedConnectionId ? 'already connected' : 'not connected',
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
        searchPlaceholder='Search entities…'
        emptyMessage='No listed entity for this channel'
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
        `${state.displayName ?? CHANNEL_LABELS[state.channel]} disconnected.`,
      )
      setConfirming(false)
      invalidate()
    },
    onError: () => toast.error('Could not disconnect this account.'),
  })
  const linkMutation = useMutation({
    mutationFn: (entityId: string | null) =>
      inboxApi.linkConnectionEntity(state.connectionId as string, entityId),
    onSuccess: () => {
      toast.success('Account entity link updated.')
      invalidate()
    },
    onError: () =>
      toast.error('Could not link this account. It may already be linked to another connected account.'),
  })

  const name =
    state.displayName ?? state.accountName ?? state.externalAccountId
  const connectedDate = state.connectedAt
    ? new Date(state.connectedAt).toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      })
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
              ? `Sales Channels entity: ${state.salesChannelEntity.name}`
              : 'Not linked to a Sales Channels entity'}
            {state.externalAccountId
              ? ` · ID …${state.externalAccountId.slice(-6)}`
              : ''}
            {connectedDate ? ` · Connected ${connectedDate}` : ''}
          </p>
        </div>
        <StatusBadge state={state} />
      </div>
      {duplicateName && <p className='text-[11px] text-amber-600'>⚠ একই নামের আরেকটি account আছে — ID-র শেষ অংশ দেখে আলাদা করুন</p>}
      {state.connected && !state.lastError && <p className='text-[11px] text-muted-foreground'>Test: এই account-এ message পাঠিয়ে inbox-এ আসে কিনা যাচাই করুন</p>}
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
            label={state.salesChannelEntity ? 'Change entity…' : 'Select entity…'}
          />
          <Button
            size='sm'
            variant='outline'
            className='h-7 px-2 text-xs'
            disabled={!linkEntityId || linkMutation.isPending}
            onClick={() => linkMutation.mutate(linkEntityId)}
          >
            Link
          </Button>
          {state.salesChannelEntity && (
            <Button
              size='sm'
              variant='ghost'
              className='h-7 px-2 text-xs'
              disabled={linkMutation.isPending}
              onClick={() => linkMutation.mutate(null)}
            >
              Unlink
            </Button>
          )}
        </div>
      )}

      {state.connected && state.connectionId && (
        <div className='flex items-center gap-1.5 pt-0.5'>
          {confirming ? (
            <>
              <span className='text-[11px] text-muted-foreground'>
                Disconnect this account?
              </span>
              <Button
                size='sm'
                variant='destructive'
                className='h-7 px-2 text-xs'
                disabled={disconnectMutation.isPending}
                onClick={() => disconnectMutation.mutate()}
              >
                Disconnect
              </Button>
              <Button
                size='sm'
                variant='ghost'
                className='h-7 px-2 text-xs'
                disabled={disconnectMutation.isPending}
                onClick={() => setConfirming(false)}
              >
                Cancel
              </Button>
            </>
          ) : (
            <Button
              size='sm'
              variant='outline'
              className='h-7 px-2 text-xs'
              onClick={() => setConfirming(true)}
            >
              Disconnect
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
      toast.success(enable ? 'Website chat enabled.' : 'Website chat disabled.')
      invalidate()
    },
    onError: () => toast.error('Could not update website chat.'),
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
      toast.success(`Entity “${entity.name}” created in Sales Channels.`)
      setSelectedEntityId(entity.id)
      setCreating(false)
      setNewName('')
      setNewHandle('')
      invalidate()
    },
    onError: () => toast.error('Could not create the entity.'),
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
          toast.error('Allow popups for this site to connect.')
          return
        }
        let centralOrigin = ''
        try { centralOrigin = new URL(url).origin } catch { /* ignore */ }
        const onMessage = (event: MessageEvent) => {
          if (event.origin !== centralOrigin) return
          const data = event.data as { type?: string; ok?: boolean }
          if (data?.type !== 'ecomate-whatsapp-connect') return
          window.removeEventListener('message', onMessage)
          if (data.ok) toast.success('WhatsApp connected.')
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
          `${CHANNEL_LABELS[channel]} is not configured on the platform yet.`,
        )
      }
      invalidate()
    },
    onError: () =>
      toast.error(`Could not start the ${CHANNEL_LABELS[channel]} connection.`),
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
        <div className='min-w-0 flex-1'>
          <p className='truncate text-sm font-semibold'>
            {CHANNEL_LABELS[channel]}
          </p>
          <p className='text-xs leading-snug text-muted-foreground'>
            {CHANNEL_HINTS[channel]}
          </p>
        </div>
        {!isWebsite && (
          <span
            className='shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold'
            style={{ backgroundColor: `${brand.color}1a`, color: brand.color }}
          >
            {connected.length} connected
          </span>
        )}
        {isWebsite && websiteState && <StatusBadge state={websiteState} />}
        {!featureIncluded && (
          <span className='shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-semibold text-muted-foreground'>
            Not included in your plan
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
          Requires Storefront — website live chat works only with the
          Storefront feature.
        </p>
      )}
      {notConfigured && !isWebsite && (
        <p className='text-xs text-muted-foreground'>
          This channel is not configured on the platform yet. Connecting
          will explain what is needed.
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
          Continue connecting
          <ExternalLink className='size-3' aria-hidden />
        </a>
      )}

      {!isWebsite && featureIncluded && (
        <div className='flex flex-col gap-1.5 border-t pt-2'>
          <p className='text-[11px] font-medium'>
            Sales Channels entity (optional — auto-created on connect)
          </p>
          <div className='flex flex-wrap items-center gap-1.5'>
            <EntityPicker
              channel={channel}
              entities={entities}
              value={selectedEntityId}
              onChange={setSelectedEntityId}
              label='Select entity (or auto-create)'
            />
            <Button
              size='sm'
              variant='ghost'
              className='h-7 px-2 text-xs'
              onClick={() => setCreating((v) => !v)}
            >
              Create entity
            </Button>
          </div>
          {creating && (
            <div className='flex flex-col gap-1.5'>
              <Input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder='Entity name, e.g. Page name'
                aria-label='New entity name'
                className='h-8 text-sm'
              />
              <Input
                value={newHandle}
                onChange={(e) => setNewHandle(e.target.value)}
                placeholder={
                  channel === 'WHATSAPP'
                    ? 'WhatsApp number'
                    : 'Username (optional)'
                }
                aria-label={channel === 'WHATSAPP' ? 'WhatsApp number' : 'Entity username'}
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
                Create and select
              </Button>
            </div>
          )}
          {!selectedEntityId && !creating && (
            <p className='text-[11px] text-muted-foreground'>
              Mapping preview: selected account → নতুন entity (account নামে) তৈরি হবে; entity select করলে সেটাতেই link হবে।
            </p>
          )}
        </div>
      )}

      <div className='mt-auto flex items-center justify-between gap-2 pt-1'>
        {isWebsite ? (
          <>
            <label htmlFor='inbox-website-toggle' className='text-xs font-medium'>
              Website chat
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
              aria-label='Enable website chat'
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
              ? 'Reconnect / connect another'
              : 'Connect account'}
          </Button>
        )}
      </div>
    </section>
  )
}

function ChannelsBody() {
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
        Loading channels…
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
      <p className='mb-3 max-w-xl text-sm text-muted-foreground'>
        Connect-এর পর: ১) test message ২) কে reply দেবে assign ৩) auto-reply অবস্থা যাচাই করুন।
      </p>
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
