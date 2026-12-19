import { createFileRoute } from '@tanstack/react-router'
import { Employees } from '@/features/employees'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/hr/employees/')({
  beforeLoad: () => requireFeature('admin_employees'),
  component: Employees,
})