import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Bookmark, Pencil, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { inboxApi, type SavedReply } from './api'
import { InboxErrorState, InboxGate, InboxShell } from './shared'

interface Draft {
  id?: string
  title: string
  shortcut: string
  body: string
}

const EMPTY_DRAFT: Draft = { title: '', shortcut: '', body: '' }

function SavedRepliesBody() {
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<Draft | null>(null)
  const [search, setSearch] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const query = useQuery({
    queryKey: ['inbox-saved-replies'],
    queryFn: inboxApi.savedReplies,
    staleTime: 30_000,
  })

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ['inbox-saved-replies'] })

  const saveMutation = useMutation({
    mutationFn: (input: Draft) => {
      const payload = {
        title: input.title.trim(),
        body: input.body.trim(),
        // Always sent (even empty) so setting AND clearing a shortcut
        // both persist — it powers the composer's /shortcut input.
        shortcut: input.shortcut.trim().replace(/^\//, ''),
      }
      return input.id
        ? inboxApi.updateSavedReply(input.id, payload)
        : inboxApi.createSavedReply(payload)
    },
    onSuccess: () => {
      toast.success('Saved reply saved.')
      setDraft(null)
      invalidate()
    },
    onError: () => toast.error('Could not save the reply.'),
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => inboxApi.deleteSavedReply(id),
    onSuccess: () => {
      toast.success('Saved reply deleted.')
      setConfirmDeleteId(null)
      invalidate()
    },
    onError: () => toast.error('Could not delete the saved reply.'),
  })

  if (query.isPending) {
    return (
      <p className='text-sm text-muted-foreground' role='status'>
        Loading saved replies…
      </p>
    )
  }
  if (query.isError) {
    return (
      <InboxErrorState error={query.error} onRetry={() => query.refetch()} />
    )
  }

  const visibleReplies = query.data.filter((reply) => {
    const q = search.trim().toLowerCase().replace(/^\//, '')
    if (!q) return true
    return (
      reply.title.toLowerCase().includes(q) ||
      reply.body.toLowerCase().includes(q) ||
      (reply.shortcut?.toLowerCase().replace(/^\//, '').includes(q) ?? false)
    )
  })

  const startEdit = (reply: SavedReply) =>
    setDraft({
      id: reply.id,
      title: reply.title,
      shortcut: reply.shortcut ?? '',
      body: reply.body,
    })

  return (
    <div className='min-h-0 flex-1 overflow-y-auto'>
      <div className='mb-3 flex flex-wrap items-center gap-2'>
        <p className='min-w-0 flex-1 text-sm text-muted-foreground'>
          Reusable answers your team can insert while replying.
        </p>
        {query.data.length > 0 && (
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder='Search title, shortcut or text…'
            aria-label='Search saved replies'
            className='h-8 w-full text-sm sm:w-56'
          />
        )}
        {!draft && (
          <Button size='sm' className='h-8' onClick={() => setDraft(EMPTY_DRAFT)}>
            <Plus className='size-3.5' aria-hidden />
            New saved reply
          </Button>
        )}
      </div>

      {draft && (
        <form
          className='mb-3 flex flex-col gap-2 rounded-md border bg-card p-3'
          onSubmit={(e) => {
            e.preventDefault()
            if (draft.title.trim() && draft.body.trim()) {
              saveMutation.mutate(draft)
            }
          }}
        >
          <div className='flex flex-col gap-2 sm:flex-row'>
            <Input
              value={draft.title}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })}
              placeholder='Title, e.g. Delivery time'
              aria-label='Saved reply title'
              className='h-8 flex-1 text-sm'
              required
            />
            <Input
              value={draft.shortcut}
              onChange={(e) =>
                setDraft({ ...draft, shortcut: e.target.value })
              }
              placeholder='Shortcut, e.g. delivery (optional)'
              aria-label='Saved reply shortcut'
              className='h-8 text-sm sm:w-44'
            />
          </div>
          <Textarea
            value={draft.body}
            onChange={(e) => setDraft({ ...draft, body: e.target.value })}
            placeholder='Reply text…'
            aria-label='Saved reply text'
            rows={3}
            className='text-sm'
            required
          />
          <div className='flex gap-2'>
            <Button
              size='sm'
              type='submit'
              className='h-8'
              disabled={
                saveMutation.isPending ||
                !draft.title.trim() ||
                !draft.body.trim()
              }
            >
              {draft.id ? 'Save changes' : 'Create'}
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
          <Bookmark className='size-6 text-muted-foreground' aria-hidden />
          <p className='text-sm font-medium'>No saved replies yet</p>
          <p className='text-sm text-muted-foreground'>
            Create one for answers your team sends often.
          </p>
        </div>
      ) : visibleReplies.length === 0 ? (
        <p className='rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground'>
          No saved reply matches that search.
        </p>
      ) : (
        <ul className='flex flex-col gap-2'>
          {visibleReplies.map((reply) => (
            <li
              key={reply.id}
              className='flex items-start gap-2 rounded-md border bg-card p-3'
            >
              <div className='min-w-0 flex-1'>
                <p className='truncate text-sm font-medium'>
                  {reply.title}
                  {reply.shortcut && (
                    <span className='ml-2 rounded bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground'>
                      /{reply.shortcut.replace(/^\//, '')}
                    </span>
                  )}
                </p>
                <p className='mt-0.5 line-clamp-2 text-sm text-muted-foreground'>
                  {reply.body}
                </p>
              </div>
              {confirmDeleteId === reply.id ? (
                <span className='flex shrink-0 items-center gap-1'>
                  <Button
                    size='sm'
                    variant='destructive'
                    className='h-7 px-2 text-xs'
                    disabled={deleteMutation.isPending}
                    onClick={() => deleteMutation.mutate(reply.id)}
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
                </span>
              ) : (
                <span className='flex shrink-0 items-center gap-1'>
                  <Button
                    size='sm'
                    variant='ghost'
                    className='h-7 px-2 text-xs'
                    onClick={() => startEdit(reply)}
                  >
                    <Pencil className='size-3.5' aria-hidden />
                    Edit
                  </Button>
                  <Button
                    size='sm'
                    variant='ghost'
                    className='h-7 px-2 text-xs'
                    onClick={() => setConfirmDeleteId(reply.id)}
                  >
                    <Trash2 className='size-3.5' aria-hidden />
                    Delete
                  </Button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function InboxSavedReplies() {
  return (
    <InboxShell title='Saved Replies'>
      <InboxGate>
        <SavedRepliesBody />
      </InboxGate>
    </InboxShell>
  )
}
