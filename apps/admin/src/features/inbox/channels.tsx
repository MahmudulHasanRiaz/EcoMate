import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, Globe, Plug } from 'lucide-react'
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

const CHANNEL_HINTS: Record<InboxChannel, string> = {
  MESSENGER: 'Each Facebook Page connects separately',
  INSTAGRAM:
    'Pick “current Instagram accounts only” in Meta to see and choose accounts',
  WHATSAPP:
    'Only numbers in a Business Manager you can share are selectable; Meta test numbers are for testing only',
  TIKTOK: 'Each TikTok account connects separately',
  WEBSITE: 'Chat on your storefront',
}

/**
 * WhatsApp Embedded Signup via the Facebook JS SDK. The redirect
 * dialog cannot capture the WA_EMBEDDED_SIGNUP session info
 * (waba_id / phone_number_id / business_id) and the BISU token's
 * granular target_ids are often empty, so the backend discovered
 * 0 numbers. Capture the postMessage + FB.login code here and hand
 * both to the backend. Resolves false when the SDK cannot load so
 * the caller can fall back to the redirect URL.
 */
async function launchWhatsAppEmbeddedSignup(
  embedded: { appId: string; configId: string; state: string },
  onCode: (body: {
    code: string; state: string
    wabaId?: string; phoneNumberId?: string; businessId?: string
  }) => void,
): Promise<boolean> {
  const w = window as unknown as {
    FB?: {
      init: (o: Record<string, unknown>) => void
      login: (
        cb: (r: { authResponse?: { code?: string } }) => void,
        o: Record<string, unknown>,
      ) => void
    }
    fbAsyncInit?: () => void
  }
  const session: { wabaId?: string; phoneNumberId?: string; businessId?: string } = {}
  const onMessage = (event: MessageEvent) => {
    if (!String(event.origin).endsWith('facebook.com')) return
    try {
      const data =
        typeof event.data === 'string' ? JSON.parse(event.data) : event.data
      if (data?.type === 'WA_EMBEDDED_SIGNUP') {
        const d = data.data ?? {}
        // v3/v4: waba_id; v5: messaging_account_ids (same ids).
        const waba = d.waba_id ?? d.messaging_account_ids?.[0]
        if (waba) session.wabaId = String(waba)
        if (d.phone_number_id) session.phoneNumberId = String(d.phone_number_id)
        const biz = d.business_id ?? d.businessId
        if (biz) session.businessId = String(biz)
      }
    } catch {
      /* non-JSON postMessage from Meta */
    }
  }
  window.addEventListener('message', onMessage)
  const cleanup = () => window.removeEventListener('message', onMessage)
  try {
    if (!w.FB) {
      const loaded = await new Promise<boolean>((resolve) => {
        const timer = window.setTimeout(() => resolve(false), 8000)
        w.fbAsyncInit = () => {
          window.clearTimeout(timer)
          resolve(true)
        }
        const script = document.createElement('script')
        script.src = 'https://connect.facebook.net/en_US/sdk.js'
        script.async = true
        script.defer = true
        script.onerror = () => {
          window.clearTimeout(timer)
          resolve(false)
        }
        document.head.appendChild(script)
      })
      if (!loaded || !w.FB) {
        cleanup()
        return false
      }
    }
    w.FB.init({ appId: embedded.appId, autoLogAppEvents: true, xfbml: false, version: 'v21.0' })
    w.FB.login(
      (response) => {
        const code = response?.authResponse?.code
        if (!code) { cleanup(); return }
        // Code and WA_EMBEDDED_SIGNUP postMessage are separate
        // channels and can arrive out of order; the session ids are
        // the ONLY source of waba/phone (granular targets carry the
        // business id, and the token has no business_management to
        // list its WABAs). Wait for them before posting the code.
        const started = Date.now()
        const poll = () => {
          if (session.wabaId || session.phoneNumberId || Date.now() - started > 10000) {
            cleanup()
            onCode({ code, state: embedded.state, ...session })
          } else window.setTimeout(poll, 250)
        }
        poll()
      },
      {
        config_id: embedded.configId,
        response_type: 'code',
        override_default_response_type: true,
        extras: { setup: {}, sessionInfoVersion: '3' },
      },
    )
    return true
  } catch {
    cleanup()
    return false
  }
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
}: {
  state: ChannelState
  entities: SalesChannelEntityOption[]
}) {
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const [linkEntityId, setLinkEntityId] = useState('')

  // Preload the FB SDK so FB.login runs inside the click's user
  // activation (async load after click gets popup-blocked, which
  // previously fell back to the session-less redirect dialog).
  useEffect(() => {
    if (channel !== 'WHATSAPP') return
    const w = window as unknown as { FB?: unknown }
    if (w.FB || document.querySelector('script[src*="connect.facebook.net"]')) return
    const script = document.createElement('script')
    script.src = 'https://connect.facebook.net/en_US/sdk.js'
    script.async = true
    script.defer = true
    document.head.appendChild(script)
  }, [channel])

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
              ? ` · ID ${state.externalAccountId}`
              : ''}
            {connectedDate ? ` · Connected ${connectedDate}` : ''}
          </p>
        </div>
        <StatusBadge state={state} />
      </div>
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

  const embeddedMutation = useMutation({
    mutationFn: (body: {
      code: string; state: string
      wabaId?: string; phoneNumberId?: string; businessId?: string
    }) => inboxApi.whatsappEmbeddedSignup(body),
    onSuccess: () => {
      toast.success('WhatsApp connected.')
      invalidate()
    },
    onError: () =>
      toast.error(
        'WhatsApp signup finished but no number could be connected. Check the number is registered in your Business Manager and try again.',
      ),
  })

  const connectMutation = useMutation({
    mutationFn: () =>
      inboxApi.connectIntent(channel, selectedEntityId || undefined),
    onSuccess: async (result) => {
      setIntent(result)
      const url = result.connectUrl ?? result.url
      if (
        channel === 'WHATSAPP' &&
        result.oauthConfigured !== false &&
        result.embeddedSignup
      ) {
        const launched = await launchWhatsAppEmbeddedSignup(
          result.embeddedSignup,
          (body) => embeddedMutation.mutate(body),
        )
        if (launched) {
          invalidate()
          return
        }
        // No redirect fallback: the redirect dialog cannot capture
        // WA_EMBEDDED_SIGNUP session info, so it always fails with
        // session=none. Surface the SDK problem honestly instead.
        toast.error(
          'Could not load the Meta signup popup. Disable ad/tracker blockers for this site and try again.',
        )
        invalidate()
        return
      }
      if (result.oauthConfigured !== false && url) {
        window.open(url, '_blank', 'noopener,noreferrer')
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
    <section className='flex flex-col gap-2 rounded-md border bg-card p-3'>
      <div className='flex items-start gap-2'>
        <span className='flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground'>
          {isWebsite ? (
            <Globe className='size-4' aria-hidden />
          ) : (
            <Plug className='size-4' aria-hidden />
          )}
        </span>
        <div className='min-w-0 flex-1'>
          <p className='truncate text-sm font-semibold'>
            {CHANNEL_LABELS[channel]}
          </p>
          <p className='truncate text-xs text-muted-foreground'>
            {CHANNEL_HINTS[channel]}
          </p>
        </div>
        {!isWebsite && (
          <span className='shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-semibold text-muted-foreground'>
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
            <ConnectionRow
              key={state.connectionId ?? `${channel}-${index}`}
              state={state}
              entities={entities}
            />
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
      {intentUrl && channel !== 'WHATSAPP' && (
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
              No entity selected: one is created from the connected
              account name.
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
            className='h-8'
            disabled={connectMutation.isPending || !featureIncluded}
            onClick={() => connectMutation.mutate()}
          >
            {connected.length > 0
              ? 'Connect another account'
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
        Every Page, account and number connects separately and links to
        its Sales Channels entity. Connecting one never blocks another.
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
