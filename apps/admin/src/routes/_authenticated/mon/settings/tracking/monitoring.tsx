import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { TrackingMonitoring } from '@/features/settings/tracking'

export const Route = createFileRoute('/_authenticated/mon/settings/tracking/monitoring')({
  beforeLoad: () => requireFeature('admin_tracking'),
  component: TrackingMonitoring,
})
