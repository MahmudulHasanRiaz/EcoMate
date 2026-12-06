import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, Globe, Plug } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import {
  CHANNEL_LABELS,
  inboxApi,
  type ChannelState,
  type ConnectIntentResult,
} from './api'
import { InboxErrorState, InboxGate, InboxShell } from './shared'

const CHANNEL_HINTS: Record<ChannelState['channel'], string> = {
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

function ChannelCard({ state }: { state: ChannelState }) {
  const queryClient = useQueryClient()
  const [intent, setIntent] = useState<ConnectIntentResult | null>(null)
  const isWebsite = state.channel === 'WEBSITE'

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
    mutationFn: () => inboxApi.connectIntent(state.channel),
    onSuccess: (result) => {
      setIntent(result)
      if (result.message) toast.info(result.message)
      invalidate()
    },
    onError: () =>
      toast.error(
        `Could not start the ${CHANNEL_LABELS[state.channel]} connection.`,
      ),
  })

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
            {CHANNEL_LABELS[state.channel]}
          </p>
          <p className='truncate text-xs text-muted-foreground'>
            {state.accountName ?? CHANNEL_HINTS[state.channel]}
          </p>
        </div>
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
      </div>

      {state.configured === false && !state.connected && (
        <p className='text-xs text-muted-foreground'>
          This channel is not configured on the platform yet. Connecting
          will explain what is needed.
        </p>
      )}
      {state.message && (
        <p className='text-xs text-muted-foreground'>{state.message}</p>
      )}
      {intent?.message && (
        <p className='rounded-md bg-muted px-2 py-1.5 text-xs'>
          {intent.message}
        </p>
      )}
      {intent?.url && (
        <a
          href={intent.url}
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
              checked={state.enabled}
              disabled={websiteMutation.isPending}
              onCheckedChange={(checked) => websiteMutation.mutate(checked)}
              aria-label='Enable website chat'
            />
          </>
        ) : (
          <Button
            size='sm'
            variant={state.connected ? 'outline' : 'default'}
            className='h-8'
            disabled={connectMutation.isPending}
            onClick={() => connectMutation.mutate()}
          >
            {state.connected ? 'Reconnect' : 'Connect'}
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
        {query.data.map((state) => (
          <ChannelCard key={state.channel} state={state} />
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
