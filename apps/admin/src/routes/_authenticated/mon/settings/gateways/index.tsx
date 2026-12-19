import { createFileRoute } from '@tanstack/react-router'
import { GatewaySettings } from '@/features/gateways'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/mon/settings/gateways/')({
  beforeLoad: () => requireFeature('admin_settings'), component: GatewaySettings })
