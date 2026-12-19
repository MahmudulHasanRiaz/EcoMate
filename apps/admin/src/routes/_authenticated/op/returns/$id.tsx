import { createFileRoute } from '@tanstack/react-router'
import { ReturnDetail } from '@/features/returns/detail'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/returns/$id')({
  beforeLoad: () => requireFeature('admin_orders'), component: ReturnDetail })
