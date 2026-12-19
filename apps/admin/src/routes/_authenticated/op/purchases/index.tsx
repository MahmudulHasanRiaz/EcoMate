import { createFileRoute } from '@tanstack/react-router'
import { Purchases } from '@/features/purchases'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/purchases/')({
  beforeLoad: () => requireFeature('admin_purchases'),
  component: Purchases,
})
