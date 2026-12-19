import { createFileRoute } from '@tanstack/react-router'
import { ExchangeDetail } from '@/features/exchanges/detail'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/exchanges/$id')({
  beforeLoad: () => requireFeature('admin_orders'), component: ExchangeDetail })
