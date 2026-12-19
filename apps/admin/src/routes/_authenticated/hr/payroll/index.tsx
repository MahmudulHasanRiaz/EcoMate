import { createFileRoute } from '@tanstack/react-router'
import { Payroll } from '@/features/payroll'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/hr/payroll/')({
  beforeLoad: () => requireFeature('admin_payroll'),
  component: Payroll,
})