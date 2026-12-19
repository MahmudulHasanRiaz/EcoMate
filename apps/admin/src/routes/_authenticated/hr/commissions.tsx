import { createFileRoute } from '@tanstack/react-router'
import { CommissionsPage } from '@/features/commissions'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/hr/commissions')({
  beforeLoad: () => requireFeature('admin_payroll'),
  component: CommissionsPage,
})
