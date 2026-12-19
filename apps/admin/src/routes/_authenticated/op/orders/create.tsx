import { createFileRoute } from '@tanstack/react-router'
import { CreateOrder } from '@/features/orders/create'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/orders/create')({
  beforeLoad: () => requireFeature('admin_orders'), component: CreateOrder })
