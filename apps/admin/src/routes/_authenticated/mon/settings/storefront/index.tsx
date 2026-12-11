import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { StorefrontSettings } from '@/features/settings/storefront'

export const Route = createFileRoute('/_authenticated/mon/settings/storefront/')({
  beforeLoad: () => requireFeature('storefront'),
  component: StorefrontSettings,
})
