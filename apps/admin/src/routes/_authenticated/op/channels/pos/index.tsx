import { createFileRoute } from '@tanstack/react-router'
import { PosPage } from '@/features/channels'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/channels/pos/')({
  beforeLoad: () => requireFeature('admin_stores'), component: PosPage,
})
