import { createFileRoute } from '@tanstack/react-router'
import { InboxAutoReplies } from '@/features/inbox/auto-replies'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/inbox/auto-replies')({
  beforeLoad: () => requireFeature('admin_unified_inbox'),
  component: InboxAutoReplies,
})
