import { createFileRoute } from '@tanstack/react-router'
import { GeneralSettings } from '@/features/settings/general'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/settings/general/')({
  beforeLoad: () => requireFeature('admin_settings'),
  component: GeneralSettings,
})
