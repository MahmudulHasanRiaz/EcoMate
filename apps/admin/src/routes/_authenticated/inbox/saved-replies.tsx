import { createFileRoute } from '@tanstack/react-router'
import { InboxSavedReplies } from '@/features/inbox/saved-replies'

export const Route = createFileRoute('/_authenticated/inbox/saved-replies')({
  component: InboxSavedReplies,
})
