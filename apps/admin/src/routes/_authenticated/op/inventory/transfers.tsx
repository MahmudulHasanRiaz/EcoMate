import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { Transfers } from '@/features/inventory/transfers'

export const Route = createFileRoute('/_authenticated/op/inventory/transfers')({
  beforeLoad: () => requireFeature('admin_advanced_inventory'),
  component: Transfers,
})
