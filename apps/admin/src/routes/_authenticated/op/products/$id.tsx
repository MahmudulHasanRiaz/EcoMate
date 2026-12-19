import { createFileRoute } from '@tanstack/react-router'
import { ProductDetail } from '@/features/products/components/product-detail'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/products/$id')({
  beforeLoad: () => requireFeature('admin_products'),
  component: ProductDetail,
})
