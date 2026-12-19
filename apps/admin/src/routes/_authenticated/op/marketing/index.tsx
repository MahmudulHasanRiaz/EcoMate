import { createFileRoute } from '@tanstack/react-router'
import { MarketingDashboard } from '@/features/marketing'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/marketing/')({
  beforeLoad: () => requireFeature('marketing_attribution'), component: MarketingDashboard })