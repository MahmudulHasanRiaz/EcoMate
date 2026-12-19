import { createFileRoute } from '@tanstack/react-router'
import { Attributes } from '@/features/attributes'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/attributes/')({
  beforeLoad: () => requireFeature('admin_products'), component: Attributes })
