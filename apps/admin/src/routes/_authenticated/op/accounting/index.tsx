import { createFileRoute } from '@tanstack/react-router'
import { ChartOfAccounts } from '@/features/accounting/chart-of-accounts'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/accounting/')({
  beforeLoad: () => requireFeature('admin_accounting'), component: ChartOfAccounts })
