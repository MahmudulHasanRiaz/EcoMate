import { createFileRoute } from '@tanstack/react-router'
import { LeavePage } from '@/features/hr-leave'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/hr/leave')({
  beforeLoad: () => requireFeature('admin_hr'),
  component: LeavePage,
})
