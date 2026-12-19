import { createFileRoute } from '@tanstack/react-router'
import { DispatchPage } from '@/features/dispatch'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/dispatch/')({
  beforeLoad: () => requireFeature('admin_dispatch'),
  component: DispatchPage,
})
