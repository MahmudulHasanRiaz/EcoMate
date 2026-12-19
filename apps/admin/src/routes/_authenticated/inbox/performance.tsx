import { createFileRoute } from '@tanstack/react-router'
import { InboxPerformance } from '@/features/inbox/performance'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/inbox/performance')({
  beforeLoad: () => requireFeature('admin_unified_inbox'),
  component: InboxPerformance,
})
