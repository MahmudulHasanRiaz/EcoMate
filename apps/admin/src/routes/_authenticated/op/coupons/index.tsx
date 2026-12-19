import { createFileRoute } from '@tanstack/react-router'
import { Coupons } from '@/features/coupons'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/coupons/')({
  beforeLoad: () => requireFeature('admin_coupons'), component: Coupons })
