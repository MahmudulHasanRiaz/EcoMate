import { createFileRoute } from '@tanstack/react-router'
import { CmsPagesSettings } from '@/features/settings/cms-pages'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/pages/')({
  beforeLoad: () => requireFeature('admin_cms'),
  component: CmsPagesSettings,
})
