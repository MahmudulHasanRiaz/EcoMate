import { createFileRoute } from '@tanstack/react-router'
import { BlockSettingsPage } from '@/features/blocking/block-settings'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/mon/blocking-settings')({
  beforeLoad: () => requireFeature('admin_blocking'),
  component: BlockSettingsPage,
})
