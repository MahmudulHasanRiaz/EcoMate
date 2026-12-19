import { createFileRoute } from '@tanstack/react-router'
import { InventorySettings } from '@/features/settings/inventory'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/settings/inventory/')({
  beforeLoad: () => requireFeature('admin_inventory'),
  component: InventorySettings,
})
