import { createFileRoute } from '@tanstack/react-router'
import { Reports } from '@/features/inventory/reports'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/inventory/reports')({
  beforeLoad: () => requireFeature('admin_inventory'),
  component: Reports,
})
