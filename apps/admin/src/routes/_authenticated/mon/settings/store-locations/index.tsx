import { createFileRoute } from '@tanstack/react-router'
import { StoreLocationsSettings } from '@/features/settings/store-locations'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/settings/store-locations/')({
  beforeLoad: () => requireFeature('admin_cms'),
  component: StoreLocationsSettings,
})
