import { createFileRoute } from '@tanstack/react-router'
import { MarketingHelp } from '@/features/marketing/help'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/marketing/help/')({
  beforeLoad: () => requireFeature('marketing_attribution'), component: MarketingHelp })
