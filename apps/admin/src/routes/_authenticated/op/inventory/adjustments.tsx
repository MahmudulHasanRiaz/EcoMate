import { createFileRoute } from '@tanstack/react-router'
import { Adjustments } from '@/features/inventory/adjustments'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/inventory/adjustments')({
  beforeLoad: () => requireFeature('admin_inventory'),
  component: Adjustments,
})
