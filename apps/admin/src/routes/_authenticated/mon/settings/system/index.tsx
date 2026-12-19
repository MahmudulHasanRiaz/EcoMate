import { createFileRoute, redirect } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/settings/system/')({
  beforeLoad: () => requireFeature('admin_settings'),
  loader: () => {
    throw redirect({ to: '/mon/settings/general' })
  },
})
