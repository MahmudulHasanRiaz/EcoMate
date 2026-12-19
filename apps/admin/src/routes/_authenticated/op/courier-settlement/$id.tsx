import { createFileRoute } from '@tanstack/react-router'
import { InvoiceDetailPage } from '@/features/courier-settlement/invoice-detail'
import { useEntitlementsStore } from '@/stores/entitlements-store'
import { requireFeature } from '@/lib/require-feature'

const FEATURE = 'admin_courier_settlement'

function InvoiceRoute() {
  const loaded = useEntitlementsStore((s) => s.loaded)
  const hasFeature = useEntitlementsStore((s) => s.hasFeature)
  const { id } = Route.useParams()

  if (!loaded) return null
  if (!hasFeature(FEATURE)) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-muted-foreground">
        <p className="text-lg font-medium">Courier Settlement</p>
        <p className="text-sm">This feature is not available in your current plan.</p>
      </div>
    )
  }
  return <InvoiceDetailPage id={id} />
}

export const Route = createFileRoute('/_authenticated/op/courier-settlement/$id')({
  beforeLoad: () => requireFeature('admin_courier_settlement'),
  component: InvoiceRoute,
})
