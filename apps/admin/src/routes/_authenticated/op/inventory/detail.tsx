import { createFileRoute } from '@tanstack/react-router'
import { InventoryDetail } from '@/features/inventory/detail'
import { requireFeature } from '@/lib/require-feature'

export const Route = createFileRoute('/_authenticated/op/inventory/detail')({
  beforeLoad: () => requireFeature('admin_inventory'),
  component: InventoryDetail,
  validateSearch: (search: Record<string, unknown>) => ({
    productId: search.productId as string | undefined,
  }),
})
