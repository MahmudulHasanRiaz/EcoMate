import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Plus, Trash2, Zap } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import {
  CHANNEL_LABELS,
  INBOX_CHANNELS,
  inboxApi,
  type AutoReplyRule,
} from './api'
import { InboxErrorState, InboxGate, InboxShell, channelLabel } from './shared'

interface Draft {
  id?: string
  name: string
  keyword: string
  channel: string
  body: string
  enabled: boolean
}

const EMPTY_DRAFT: Draft = {
  name: '',
  keyword: '',
  channel: '',
  body: '',
  enabled: false,
}

const selectClass =
  'h-8 min-w-0 rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50'

function AutoRepliesBody() {
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<Draft | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const query = useQuery({
    queryKey: ['inbox-auto-reply-rules'],
    queryFn: inboxApi.autoReplyRules,
    staleTime: 30_000,
  })

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ['inbox-auto-reply-rules'] })

  const saveMutation = useMutation({
    mutationFn: (input: Draft) => {
      const payload = {
        name: input.name.trim(),
        body: input.body.trim(),
        enabled: input.enabled,
        ...(input.keyword.trim() ? { keyword: input.keyword.trim() } : {}),
        ...(input.channel ? { channel: input.channel } : {}),
      }
      return input.id
        ? inboxApi.updateAutoReplyRule(input.id, payload)
        : inboxApi.createAutoReplyRule(payload)
    },
    onSuccess: () => {
      toast.success('Auto-reply rule saved.')
      setDraft(null)
      invalidate()
    },
    onError: () => toast.error('Could not save the auto-reply rule.'),
  })

  const toggleMutation = useMutation({
    mutationFn: (rule: AutoReplyRule) =>
      inboxApi.updateAutoReplyRule(rule.id, { enabled: !rule.enabled }),
    onSuccess: (_data, rule) => {
      toast.success(
        rule.enabled
          ? 'Auto-reply rule turned off.'
          : 'Auto-reply rule turned on.',
      )
      invalidate()
    },
    onError: () => toast.error('Could not update the auto-reply rule.'),
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => inboxApi.deleteAutoReplyRule(id),
    onSuccess: () => {
      toast.success('Auto-reply rule deleted.')
      setConfirmDeleteId(null)
      invalidate()
    },
    onError: () => toast.error('Could not delete the auto-reply rule.'),
  })

  if (query.isPending) {
    return (
      <p className='text-sm text-muted-foreground' role='status'>
        Loading auto-reply rules…
      </p>
    )
  }
  if (query.isError) {
    return (
      <InboxErrorState error={query.error} onRetry={() => query.refetch()} />
    )
  }

  const startEdit = (rule: AutoReplyRule) =>
    setDraft({
      id: rule.id,
      name: rule.name,
      keyword: rule.keyword ?? '',
      channel: rule.channel ?? '',
      body: rule.body,
      enabled: rule.enabled,
    })

  return (
    <div className='min-h-0 flex-1 overflow-y-auto'>
      <div className='mb-3 flex flex-wrap items-center gap-2'>
        <p className='min-w-0 flex-1 text-sm text-muted-foreground'>
          Only rules you create and turn on here reply automatically.
          Nothing is sent on your behalf without a rule you configured.
        </p>
        {!draft && (
          <Button size='sm' className='h-8' onClick={() => setDraft(EMPTY_DRAFT)}>
            <Plus className='size-3.5' aria-hidden />
            New rule
          </Button>
        )}
      </div>

      {draft && (
        <form
          className='mb-3 flex flex-col gap-2 rounded-md border bg-card p-3'
          onSubmit={(e) => {
            e.preventDefault()
            if (draft.name.trim() && draft.body.trim()) {
              saveMutation.mutate(draft)
            }
          }}
        >
          <div className='flex flex-col gap-2 sm:flex-row'>
            <Input
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              placeholder='Rule name, e.g. Opening hours'
              aria-label='Rule name'
              className='h-8 flex-1 text-sm'
              required
            />
            <Input
              value={draft.keyword}
              onChange={(e) =>
                setDraft({ ...draft, keyword: e.target.value })
              }
              placeholder='Keyword (optional)'
              aria-label='Trigger keyword'
              className='h-8 text-sm sm:w-44'
            />
            <select
              aria-label='Channel'
              className={cn(selectClass, 'sm:w-40')}
              value={draft.channel}
              onChange={(e) =>
                setDraft({ ...draft, channel: e.target.value })
              }
            >
              <option value=''>All channels</option>
              {INBOX_CHANNELS.map((c) => (
                <option key={c} value={c}>
                  {CHANNEL_LABELS[c]}
                </option>
              ))}
            </select>
          </div>
          <Textarea
            value={draft.body}
            onChange={(e) => setDraft({ ...draft, body: e.target.value })}
            placeholder='Automatic reply text…'
            aria-label='Automatic reply text'
            rows={3}
            className='text-sm'
            required
          />
          <div className='flex flex-wrap items-center gap-2'>
            <label
              htmlFor='inbox-auto-reply-enabled'
              className='text-xs font-medium'
            >
              Turn this rule on
            </label>
            <Switch
              id='inbox-auto-reply-enabled'
              checked={draft.enabled}
              onCheckedChange={(checked) =>
                setDraft({ ...draft, enabled: checked })
              }
              aria-label='Turn this rule on'
            />
            <span className='flex-1' />
            <Button
              size='sm'
              type='submit'
              className='h-8'
              disabled={
                saveMutation.isPending ||
                !draft.name.trim() ||
                !draft.body.trim()
              }
            >
              {draft.id ? 'Save changes' : 'Create rule'}
            </Button>
            <Button
              size='sm'
              type='button'
              variant='outline'
              className='h-8'
              onClick={() => setDraft(null)}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}

      {query.data.length === 0 && !draft ? (
        <div className='flex flex-col items-center gap-2 rounded-md border border-dashed p-6 text-center'>
          <Zap className='size-6 text-muted-foreground' aria-hidden />
          <p className='text-sm font-medium'>No auto-reply rules</p>
          <p className='text-sm text-muted-foreground'>
            Automatic replies stay off until you create and enable a rule.
          </p>
        </div>
      ) : (
        <ul className='flex flex-col gap-2'>
          {query.data.map((rule) => (
            <li
              key={rule.id}
              className='flex items-start gap-2 rounded-md border bg-card p-3'
            >
              <div className='min-w-0 flex-1'>
                <p className='truncate text-sm font-medium'>
                  {rule.name}
                  <span
                    className={cn(
                      'ml-2 rounded-full px-1.5 py-px text-[10px] font-semibold',
                      rule.enabled
                        ? 'bg-success-soft text-success'
                        : 'bg-muted text-muted-foreground',
                    )}
                  >
                    {rule.enabled ? 'On' : 'Off'}
                  </span>
                </p>
                <p className='mt-0.5 line-clamp-2 text-sm text-muted-foreground'>
                  {rule.body}
                </p>
                <p className='mt-1 text-[11px] text-muted-foreground'>
                  {rule.channel ? channelLabel(rule.channel) : 'All channels'}
                  {rule.keyword ? ` · Keyword: ${rule.keyword}` : ''}
                </p>
              </div>
              <span className='flex shrink-0 items-center gap-1'>
                <Switch
                  checked={rule.enabled}
                  disabled={toggleMutation.isPending}
                  onCheckedChange={() => toggleMutation.mutate(rule)}
                  aria-label={`${rule.enabled ? 'Turn off' : 'Turn on'} ${rule.name}`}
                />
                {confirmDeleteId === rule.id ? (
                  <>
                    <Button
                      size='sm'
                      variant='destructive'
                      className='h-7 px-2 text-xs'
                      disabled={deleteMutation.isPending}
                      onClick={() => deleteMutation.mutate(rule.id)}
                    >
                      Delete
                    </Button>
                    <Button
                      size='sm'
                      variant='outline'
                      className='h-7 px-2 text-xs'
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      Keep
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size='sm'
                      variant='ghost'
                      className='h-7 px-2 text-xs'
                      onClick={() => startEdit(rule)}
                    >
                      <Pencil className='size-3.5' aria-hidden />
                      Edit
                    </Button>
                    <Button
                      size='sm'
                      variant='ghost'
                      className='h-7 px-2 text-xs'
                      onClick={() => setConfirmDeleteId(rule.id)}
                    >
                      <Trash2 className='size-3.5' aria-hidden />
                      Delete
                    </Button>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function InboxAutoReplies() {
  return (
    <InboxShell title='Auto Replies'>
      <InboxGate>
        <AutoRepliesBody />
      </InboxGate>
    </InboxShell>
  )
}
