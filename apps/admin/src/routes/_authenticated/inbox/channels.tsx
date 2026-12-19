import { createFileRoute } from '@tanstack/react-router'
import { InboxChannels } from '@/features/inbox/channels'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/inbox/channels')({
  beforeLoad: () => requireFeature('admin_unified_inbox'),
  component: InboxChannels,
})
