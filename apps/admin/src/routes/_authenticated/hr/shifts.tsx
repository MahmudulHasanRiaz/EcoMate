import { createFileRoute } from '@tanstack/react-router'
import { ShiftsPage } from '@/features/hr-shifts'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/hr/shifts')({
  beforeLoad: () => requireFeature('admin_hr'),
  component: ShiftsPage,
})