import { createFileRoute } from '@tanstack/react-router'
import { Tags } from '@/features/tags'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/tags/')({
  beforeLoad: () => requireFeature('admin_products'),
  component: Tags,
})
