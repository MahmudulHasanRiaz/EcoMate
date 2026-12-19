import { createFileRoute } from '@tanstack/react-router'
import { MovementHistory } from '@/features/inventory/history'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/inventory/history')({
  beforeLoad: () => requireFeature('admin_inventory'),
  component: MovementHistory,
})
