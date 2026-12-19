import { createFileRoute } from '@tanstack/react-router'
import { CustomerDetailPage } from '@/features/customers/customer-detail'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/customers/$id')({
  beforeLoad: () => requireFeature('admin_customers'),
  component: RouteComponent,
})

function RouteComponent() {
  const { id } = Route.useParams() as { id: string }
  return <CustomerDetailPage customerId={id} />
}
