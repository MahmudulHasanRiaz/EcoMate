import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, Globe, Plug } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import {
  CHANNEL_LABELS,
  groupChannels,
  inboxApi,
  type ChannelState,
  type ConnectIntentResult,
  type InboxChannel,
} from './api'
import { InboxErrorState, InboxGate, InboxShell } from './shared'

const CHANNEL_HINTS: Record<InboxChannel, string> = {
  MESSENGER: 'Facebook Page messages',
  INSTAGRAM: 'Instagram direct messages',
  WHATSAPP: 'WhatsApp Business messages',
  TIKTOK: 'TikTok messages',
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

function ConnectionRow({ state }: { state: ChannelState }) {
  const queryClient = useQueryClient()
  const [confirming, setConfirming] = useState(false)

  const disconnectMutation = useMutation({
    mutationFn: () => inboxApi.disconnect(state.connectionId as string),
    onSuccess: () => {
      toast.success(
        `${state.displayName ?? CHANNEL_LABELS[state.channel]} disconnected.`,
      )
      setConfirming(false)
      queryClient.invalidateQueries({ queryKey: ['inbox-channels'] })
    },
    onError: () => toast.error('Could not disconnect this account.'),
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
          {(state.externalAccountId || connectedDate) && (
            <p className='truncate text-[11px] text-muted-foreground'>
              {[
                state.externalAccountId &&
                state.externalAccountId !== name
                  ? state.externalAccountId
                  : null,
                connectedDate ? `Connected ${connectedDate}` : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
        </div>
        <StatusBadge state={state} />
      </div>
      {state.lastError && (
        <p className='text-[11px] text-destructive'>{state.lastError}</p>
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
}: {
  channel: InboxChannel
  connections: ChannelState[]
}) {
  const queryClient = useQueryClient()
  const [intent, setIntent] = useState<ConnectIntentResult | null>(null)
  const isWebsite = channel === 'WEBSITE'
  // Website is single-row; other channels may hold several accounts.
  const primary = connections.find((c) => c.connected) ?? connections[0]
  const connectedCount = connections.filter((c) => c.connected).length
  const oauthConfigured = connections.some(
    (c) => c.oauthConfigured === true,
  )
    ? true
    : connections.some((c) => c.oauthConfigured === false)
      ? false
      : undefined
  const storefrontBlocked =
    isWebsite && connections.some((c) => c.storefrontEnabled === false)

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ['inbox-channels'] })

  const websiteMutation = useMutation({
    mutationFn: (enable: boolean) =>
      enable ? inboxApi.enableWebsite() : inboxApi.disableWebsite(),
    onSuccess: (_data, enable) => {
      toast.success(
        enable ? 'Website chat enabled.' : 'Website chat disabled.',
      )
      invalidate()
    },
    onError: () => toast.error('Could not update website chat.'),
  })

  const connectMutation = useMutation({
    mutationFn: () => inboxApi.connectIntent(channel),
    onSuccess: (result) => {
      setIntent(result)
      const url = result.connectUrl ?? result.url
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
      toast.error(
        `Could not start the ${CHANNEL_LABELS[channel]} connection.`,
      ),
  })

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
        {primary && <StatusBadge state={primary} />}
      </div>

      {!isWebsite && connectedCount > 0 && (
        <ul className='flex flex-col gap-1.5'>
          {connections
            .filter((c) => c.connected || c.connectionId)
            .map((state, index) => (
              <ConnectionRow
                key={state.connectionId ?? `${channel}-${index}`}
                state={state}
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
      {primary?.message && (
        <p className='text-xs text-muted-foreground'>{primary.message}</p>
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

      <div className='mt-auto flex items-center justify-between gap-2 pt-1'>
        {isWebsite ? (
          <>
            <label
              htmlFor='inbox-website-toggle'
              className='text-xs font-medium'
            >
              Website chat
            </label>
            <Switch
              id='inbox-website-toggle'
              checked={Boolean(primary?.enabled) && !storefrontBlocked}
              disabled={websiteMutation.isPending || storefrontBlocked}
              onCheckedChange={(checked) => websiteMutation.mutate(checked)}
              aria-label='Enable website chat'
            />
          </>
        ) : (
          <Button
            size='sm'
            variant={connectedCount > 0 ? 'outline' : 'default'}
            className='h-8'
            disabled={connectMutation.isPending}
            onClick={() => connectMutation.mutate()}
          >
            {connectedCount > 0 ? 'Connect another' : 'Connect'}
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
        Connect the channels your customers already use. Messages from
        every connected channel arrive in one inbox.
      </p>
      <div className='grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3'>
        {groupChannels(query.data).map(({ channel, connections }) => (
          <ChannelCard
            key={channel}
            channel={channel}
            connections={connections}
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
