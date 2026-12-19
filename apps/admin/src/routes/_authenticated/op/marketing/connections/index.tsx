import { createFileRoute } from '@tanstack/react-router'
import { MarketingConnections } from '@/features/marketing/connections'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/marketing/connections/')({
  beforeLoad: () => requireFeature('marketing_attribution'), component: MarketingConnections })