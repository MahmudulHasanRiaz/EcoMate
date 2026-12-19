import { createFileRoute } from '@tanstack/react-router'
import DesignationsPage from '@/features/designations'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/hr/employees/designations')({
  beforeLoad: () => requireFeature('admin_employees'),
  component: DesignationsPage,
})