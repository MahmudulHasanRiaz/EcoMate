import { createFileRoute } from '@tanstack/react-router'
import { MarketingAdAccounts } from '@/features/marketing/ad-accounts'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/marketing/ad-accounts/')({
  beforeLoad: () => requireFeature('marketing_attribution'), component: MarketingAdAccounts })