import { createFileRoute } from '@tanstack/react-router'
import { MessagingPage } from '@/features/channels'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/channels/messaging/')({
  beforeLoad: () => requireFeature('admin_unified_inbox'), component: MessagingPage,
})
