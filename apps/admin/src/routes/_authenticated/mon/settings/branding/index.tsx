import { createFileRoute } from '@tanstack/react-router'
import { BrandingSettings } from '@/features/settings/branding'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/settings/branding/')({
  beforeLoad: () => requireFeature('admin_settings'),
  component: BrandingSettings,
})
