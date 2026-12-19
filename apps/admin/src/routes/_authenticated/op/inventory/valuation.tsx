import { createFileRoute } from '@tanstack/react-router'
import { InventoryValuation } from '@/features/inventory/valuation'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/inventory/valuation')({
  beforeLoad: () => requireFeature('admin_inventory_valuation'), component: InventoryValuation })
