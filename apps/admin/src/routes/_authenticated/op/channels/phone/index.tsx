import { createFileRoute } from '@tanstack/react-router'
import { PhonePage } from '@/features/channels'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/channels/phone/')({
  beforeLoad: () => requireFeature('admin_stores'), component: PhonePage,
})
