import { createFileRoute } from '@tanstack/react-router'
import { BinLocations } from '@/features/inventory/bin-locations'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/inventory/bin-locations')({
  beforeLoad: () => requireFeature('admin_warehouses'),
  component: BinLocations,
})
