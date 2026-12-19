import { createFileRoute } from '@tanstack/react-router'
import { Orders } from '@/features/orders'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/orders/')({
  beforeLoad: () => requireFeature('admin_orders'), component: Orders })
