import { createFileRoute } from '@tanstack/react-router'
import { BlockedListPage } from '@/features/blocking/blocked-list'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/blocked/')({
  beforeLoad: () => requireFeature('admin_blocking'),
  component: BlockedListPage,
})
