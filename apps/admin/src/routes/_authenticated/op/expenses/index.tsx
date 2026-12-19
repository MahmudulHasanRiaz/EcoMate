import { createFileRoute } from '@tanstack/react-router'
import { Expenses } from '@/features/expenses'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/expenses/')({
  beforeLoad: () => requireFeature('admin_expenses'),
  component: Expenses,
})
