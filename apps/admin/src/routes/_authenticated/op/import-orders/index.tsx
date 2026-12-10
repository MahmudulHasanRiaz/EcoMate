import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { ImportOrders } from '@/features/import-orders'

export const Route = createFileRoute('/_authenticated/op/import-orders/')({
  beforeLoad: () => requireFeature('admin_import'),
  component: ImportOrders,
})
