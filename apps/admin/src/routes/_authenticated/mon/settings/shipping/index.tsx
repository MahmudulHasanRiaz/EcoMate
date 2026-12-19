import { createFileRoute } from '@tanstack/react-router'
import { ShippingSettings } from '@/features/settings/shipping'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/settings/shipping/')({
  beforeLoad: () => requireFeature('admin_shipments'),
  component: ShippingSettings,
})
