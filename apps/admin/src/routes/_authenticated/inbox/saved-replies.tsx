import { createFileRoute } from '@tanstack/react-router'
import { InboxSavedReplies } from '@/features/inbox/saved-replies'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/inbox/saved-replies')({
  beforeLoad: () => requireFeature('admin_unified_inbox'),
  component: InboxSavedReplies,
})
