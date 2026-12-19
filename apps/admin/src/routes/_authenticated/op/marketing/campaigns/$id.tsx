import { createFileRoute } from '@tanstack/react-router'
import { MarketingCampaignDetail } from '@/features/marketing/campaign-detail'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/marketing/campaigns/$id')({
  beforeLoad: () => requireFeature('marketing_attribution'), component: MarketingCampaignDetail })