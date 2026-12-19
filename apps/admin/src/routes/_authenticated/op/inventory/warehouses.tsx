import { createFileRoute } from '@tanstack/react-router'
import { Warehouses } from '@/features/inventory/warehouses'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/inventory/warehouses')({
  beforeLoad: () => requireFeature('admin_warehouses'),
  component: Warehouses,
})
