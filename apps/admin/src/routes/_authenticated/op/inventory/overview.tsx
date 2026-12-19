import { createFileRoute } from '@tanstack/react-router'
import { StockOverview } from '@/features/inventory/overview'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/inventory/overview')({
  beforeLoad: () => requireFeature('admin_inventory'), component: StockOverview })
