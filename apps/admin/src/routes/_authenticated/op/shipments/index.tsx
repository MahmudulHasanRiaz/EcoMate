import { createFileRoute } from '@tanstack/react-router'
import { Shipments } from '@/features/shipments'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/shipments/')({
  beforeLoad: () => requireFeature('admin_shipments'), component: Shipments })
