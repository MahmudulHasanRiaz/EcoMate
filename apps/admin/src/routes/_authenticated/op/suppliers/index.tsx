import { createFileRoute } from '@tanstack/react-router'
import { Suppliers } from '@/features/suppliers'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/suppliers/')({
  beforeLoad: () => requireFeature('admin_suppliers'),
  component: Suppliers,
})
