import { createFileRoute } from '@tanstack/react-router'
import { EditOrder } from '@/features/orders/edit'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/orders_/$id/edit')({
  beforeLoad: () => requireFeature('admin_orders'),
  component: EditOrder,
})