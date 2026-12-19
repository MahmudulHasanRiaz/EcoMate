import { createFileRoute } from '@tanstack/react-router'
import { MarketingReports } from '@/features/marketing/reports'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/marketing/reports/')({
  beforeLoad: () => requireFeature('marketing_attribution'), component: MarketingReports })