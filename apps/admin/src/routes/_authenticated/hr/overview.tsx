import { createFileRoute } from '@tanstack/react-router'
import { HrDashboard } from '@/features/hr-dashboard'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/hr/overview')({
  beforeLoad: () => requireFeature('admin_hr'),
  component: HrDashboard,
})