import { createFileRoute } from '@tanstack/react-router'
import { WarehouseHierarchy } from '@/features/inventory/warehouse-hierarchy'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/inventory/hierarchy')({
  beforeLoad: () => requireFeature('admin_warehouses'),
  component: WarehouseHierarchy,
})
