import { createFileRoute } from '@tanstack/react-router'
import { InboxWorkspace } from '@/features/inbox'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/inbox/')({
  beforeLoad: () => requireFeature('admin_unified_inbox'),
  component: InboxWorkspace,
})
