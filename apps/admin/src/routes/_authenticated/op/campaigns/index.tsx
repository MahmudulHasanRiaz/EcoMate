import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { Campaigns } from '@/features/campaigns'

export const Route = createFileRoute('/_authenticated/op/campaigns/')({
  beforeLoad: () => requireFeature('admin_campaigns'),
  component: Campaigns,
})
