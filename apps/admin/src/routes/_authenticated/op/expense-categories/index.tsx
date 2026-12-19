import { createFileRoute } from '@tanstack/react-router'
import { ExpenseCategories } from '@/features/expense-categories'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/expense-categories/')({
  beforeLoad: () => requireFeature('admin_expenses'),
  component: ExpenseCategories,
})
