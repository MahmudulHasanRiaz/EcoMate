import { createFileRoute } from '@tanstack/react-router'
import CreateEmployeePage from '@/features/employees/create'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/hr/employees/create')({
  beforeLoad: () => requireFeature('admin_employees'),
  component: CreateEmployeePage,
})