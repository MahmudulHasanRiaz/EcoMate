import { createFileRoute } from '@tanstack/react-router'
import { MarketingCampaigns } from '@/features/marketing/campaigns'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/marketing/campaigns/')({
  beforeLoad: () => requireFeature('marketing_attribution'), component: MarketingCampaigns })