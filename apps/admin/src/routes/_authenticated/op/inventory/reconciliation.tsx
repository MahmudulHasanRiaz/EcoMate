import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { Reconciliation } from '@/features/inventory/reconciliation'

export const Route = createFileRoute('/_authenticated/op/inventory/reconciliation')({
  beforeLoad: () => requireFeature('admin_advanced_inventory'),
  component: Reconciliation,
})
