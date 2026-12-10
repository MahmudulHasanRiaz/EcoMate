import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { DomainsSettings } from '@/features/settings/domains'

export const Route = createFileRoute('/_authenticated/mon/settings/domains/')({
  beforeLoad: () => requireFeature('custom_domain'),
  component: DomainsSettings,
})
