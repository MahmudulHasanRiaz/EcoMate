import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { ActivityLogs } from '@/features/activity-logs'

export const Route = createFileRoute('/_authenticated/mon/activity-logs/')({
  beforeLoad: () => requireFeature('admin_activity_logs'),
  component: ActivityLogs,
})
