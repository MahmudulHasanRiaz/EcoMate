import { createFileRoute } from '@tanstack/react-router'
import { requireAnyFeature } from '@/lib/require-feature'
import { TrackingSettings } from '@/features/settings/tracking'
export const Route = createFileRoute('/_authenticated/mon/settings/tracking/')({ beforeLoad: () => requireAnyFeature(['integration_meta', 'integration_tiktok', 'integration_ga4', 'integration_google_ads', 'integration_clarity', 'admin_tracking']),
  component: TrackingSettings })
