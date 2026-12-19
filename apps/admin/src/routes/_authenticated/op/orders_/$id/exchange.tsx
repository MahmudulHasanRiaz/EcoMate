import { createFileRoute } from '@tanstack/react-router'
import { CreateExchangeOrder } from '@/features/orders/exchange'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/orders_/$id/exchange')({
  beforeLoad: () => requireFeature('admin_orders'),
  component: CreateExchangeOrder,
})