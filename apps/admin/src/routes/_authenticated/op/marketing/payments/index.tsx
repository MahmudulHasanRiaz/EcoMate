import { createFileRoute } from '@tanstack/react-router'
import { MarketingPayments } from '@/features/marketing/payments'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/marketing/payments/')({
  beforeLoad: () => requireFeature('marketing_attribution'), component: MarketingPayments })
