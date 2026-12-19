import { createFileRoute } from '@tanstack/react-router'
import { AttendancePage } from '@/features/hr-attendance'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/hr/attendance')({
  beforeLoad: () => requireFeature('admin_hr'),
  component: AttendancePage,
})