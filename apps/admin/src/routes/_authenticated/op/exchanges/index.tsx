import { createFileRoute } from '@tanstack/react-router'
import { ExchangesList } from '@/features/exchanges'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/exchanges/')({
  beforeLoad: () => requireFeature('admin_orders'), component: ExchangesList })
