import { createFileRoute } from '@tanstack/react-router'
import { Customers } from '@/features/customers'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/customers/')({
  beforeLoad: () => requireFeature('admin_customers'), component: Customers })
