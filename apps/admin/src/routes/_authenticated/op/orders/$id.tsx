import { createFileRoute } from '@tanstack/react-router'
import { OrderDetailPage } from '@/features/orders/order-detail-page'
import { requireFeature } from '@/lib/require-feature'

/**
 * Thin route wrapper — the page body lives in features/orders/order-detail-page
 * so the exchange detail can compose the SAME page (no fork).
 */
export const Route = createFileRoute('/_authenticated/op/orders/$id')({
  beforeLoad: () => requireFeature('admin_orders'),
  component: OrdersRoute,
})

function OrdersRoute() {
  const { id } = Route.useParams() as { id: string }
  return <OrderDetailPage id={id} backTo='/op/orders' backLabel='Back' />
}
