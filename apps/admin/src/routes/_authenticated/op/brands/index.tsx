import { createFileRoute } from '@tanstack/react-router'
import { Brands } from '@/features/brands'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/brands/')({
  beforeLoad: () => requireFeature('admin_brands'),
  component: Brands,
})
