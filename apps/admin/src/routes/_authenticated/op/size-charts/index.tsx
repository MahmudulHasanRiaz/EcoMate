import { createFileRoute } from '@tanstack/react-router'
import { SizeCharts } from '@/features/size-charts'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/size-charts/')({
  beforeLoad: () => requireFeature('admin_size_charts'),
  component: SizeCharts,
})
