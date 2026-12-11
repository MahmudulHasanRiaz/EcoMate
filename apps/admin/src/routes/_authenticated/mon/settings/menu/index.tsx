import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { MenuSettings } from '@/features/settings/menu'

export const Route = createFileRoute('/_authenticated/mon/settings/menu/')({
  beforeLoad: () => requireFeature('admin_cms'),
  component: MenuSettings,
})
