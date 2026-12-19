import { createFileRoute } from '@tanstack/react-router'
import DepartmentsPage from '@/features/departments'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/hr/employees/departments')({
  beforeLoad: () => requireFeature('admin_employees'),
  component: DepartmentsPage,
})