import { createFileRoute } from '@tanstack/react-router'
import { MarketingFunding } from '@/features/marketing/funding'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/marketing/funding/')({
  beforeLoad: () => requireFeature('marketing_attribution'), component: MarketingFunding })