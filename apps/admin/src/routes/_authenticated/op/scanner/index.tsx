import { createFileRoute } from '@tanstack/react-router'
import ScannerPage from '@/features/scanner'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/scanner/')({
  beforeLoad: () => requireFeature('admin_barcode_search'),
  component: ScannerPage,
})
