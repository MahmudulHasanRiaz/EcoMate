import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { PriceLabelSettings } from '@/features/settings/price-label/price-label-settings'
export const Route = createFileRoute('/_authenticated/mon/settings/price-label/')({ beforeLoad: () => requireFeature('admin_price_tags'),
  component: PriceLabelSettings })
