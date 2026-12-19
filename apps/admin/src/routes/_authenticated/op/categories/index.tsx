import { createFileRoute } from '@tanstack/react-router'
import { Categories } from '@/features/categories'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/categories/')({
  beforeLoad: () => requireFeature('admin_products'), component: Categories })
