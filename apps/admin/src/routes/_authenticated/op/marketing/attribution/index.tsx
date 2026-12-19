import { createFileRoute } from '@tanstack/react-router'
import { MarketingAttribution } from '@/features/marketing/attribution'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/marketing/attribution/')({
  beforeLoad: () => requireFeature('marketing_attribution'), component: MarketingAttribution })