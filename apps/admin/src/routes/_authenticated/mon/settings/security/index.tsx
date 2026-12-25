import { createFileRoute } from '@tanstack/react-router'
import { SecuritySettings } from '@/features/settings/security'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute(
  '/_authenticated/mon/settings/security/',
)({
  beforeLoad: () => requireFeature('admin_settings'),
  component: SecuritySettings,
})
