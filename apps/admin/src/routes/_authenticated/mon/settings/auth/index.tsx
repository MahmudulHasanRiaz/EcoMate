import { createFileRoute } from '@tanstack/react-router'
import AuthSettingsPage from '@/features/auth-settings'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/settings/auth/')({
  beforeLoad: () => requireFeature('admin_settings'),
  component: AuthSettingsPage,
})
