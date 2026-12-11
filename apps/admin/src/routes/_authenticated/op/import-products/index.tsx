import { createFileRoute } from '@tanstack/react-router'
import { requireFeature } from '@/lib/require-feature'
import { ImportProducts } from '@/features/import-products'

export const Route = createFileRoute('/_authenticated/op/import-products/')({
  beforeLoad: () => requireFeature('admin_import'),
  component: ImportProducts,
})
