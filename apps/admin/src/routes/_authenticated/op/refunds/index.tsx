import { createFileRoute } from '@tanstack/react-router'
import { Refunds } from '@/features/refunds'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/refunds/')({
  beforeLoad: () => requireFeature('admin_refunds'), component: Refunds })
