import { createFileRoute } from '@tanstack/react-router'
import { MarketingAdAccountsManage } from '@/features/marketing/ad-accounts-manage'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/marketing/ad-accounts/manage/')({
  beforeLoad: () => requireFeature('marketing_attribution'), component: MarketingAdAccountsManage })