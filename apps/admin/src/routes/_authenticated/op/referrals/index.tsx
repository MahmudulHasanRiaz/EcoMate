import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { Referrals } from '@/features/referrals'
export const Route = createFileRoute('/_authenticated/op/referrals/')({ beforeLoad: () => requireFeature('storefront_referral'),
  component: Referrals })
