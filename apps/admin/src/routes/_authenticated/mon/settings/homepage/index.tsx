import { createFileRoute } from '@tanstack/react-router'
import { HomepageSettings } from '@/features/settings/homepage'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/settings/homepage/')({
  beforeLoad: () => requireFeature('admin_settings'),
  component: HomepageSettings,
})
