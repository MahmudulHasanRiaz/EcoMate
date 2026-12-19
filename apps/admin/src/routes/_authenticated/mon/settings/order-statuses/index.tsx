import { createFileRoute } from '@tanstack/react-router'
import { OrderStatusSettings } from '@/features/order-statuses'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/mon/settings/order-statuses/')({
  beforeLoad: () => requireFeature('admin_settings'), component: OrderStatusSettings })
