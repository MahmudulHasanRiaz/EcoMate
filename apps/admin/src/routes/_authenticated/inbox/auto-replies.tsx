import { createFileRoute } from '@tanstack/react-router'
import { InboxAutoReplies } from '@/features/inbox/auto-replies'

export const Route = createFileRoute('/_authenticated/inbox/auto-replies')({
  component: InboxAutoReplies,
})
