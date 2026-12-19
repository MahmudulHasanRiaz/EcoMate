import { createFileRoute } from '@tanstack/react-router'
import { Notifications } from '@/features/notifications'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/notifications/')({
  beforeLoad: () => requireFeature('admin_notifications'),
  component: Notifications,
})
