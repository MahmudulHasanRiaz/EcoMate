import { createFileRoute } from '@tanstack/react-router'
import { IncompleteLeads } from '@/features/orders/incomplete-leads'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/orders/incomplete-leads/')({
  beforeLoad: () => requireFeature('admin_incomplete_orders'), component: IncompleteLeads })
