import { createFileRoute } from '@tanstack/react-router'
import { ChannelsStores } from '@/features/channels'
import { requireAnyFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/channels/website/')({
  // Website channel exists when the tenant has the internal storefront
  // OR external-store integration; hidden only when neither is entitled.
  beforeLoad: () => requireAnyFeature(['storefront', 'admin_stores']),
  component: ChannelsStores,
})
