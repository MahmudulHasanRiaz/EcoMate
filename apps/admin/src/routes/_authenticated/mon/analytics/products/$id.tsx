import { createFileRoute } from '@tanstack/react-router'
import ProductAnalyticsDetail from '@/features/business-analytics/product-detail'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/analytics/products/$id')({
  beforeLoad: () => requireFeature('admin_analytics'),
  component: ProductAnalyticsDetail,
})
