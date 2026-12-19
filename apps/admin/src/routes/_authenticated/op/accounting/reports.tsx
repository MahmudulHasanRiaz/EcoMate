import { createFileRoute } from '@tanstack/react-router'
import { Reports } from '@/features/accounting/reports'
import { requireFeature } from '@/lib/require-feature'
export const Route = createFileRoute('/_authenticated/op/accounting/reports')({
  beforeLoad: () => requireFeature('admin_accounting'), component: Reports })
