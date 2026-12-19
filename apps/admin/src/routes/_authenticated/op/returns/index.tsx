import { createFileRoute } from '@tanstack/react-router'
import { ReturnsList } from '@/features/returns'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/returns/')({
  beforeLoad: () => requireFeature('admin_orders'), component: ReturnsList })
