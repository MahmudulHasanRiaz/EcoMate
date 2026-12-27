import { createFileRoute, Link } from '@tanstack/react-router'
import { OrderDetailPage } from '@/features/orders/order-detail-page'
import { requireFeature } from '@/lib/require-feature'
import { Button } from '@/components/ui/button'

/**
 * Thin route wrapper — the page body lives in features/orders/order-detail-page
 * so the exchange detail can compose the SAME page (no fork).
 *
 * The error boundary lives on THIS leaf route, never the root: a render
 * crash in the detail replaces only the detail pane — the authenticated
 * shell (sidebar/header) stays mounted (cycle-13: giant root 500).
 */
export const Route = createFileRoute('/_authenticated/op/orders/$id')({
  beforeLoad: () => requireFeature('admin_orders'),
  component: OrdersRoute,
  errorComponent: OrderDetailError,
})

function OrdersRoute() {
  const { id } = Route.useParams() as { id: string }
  return <OrderDetailPage id={id} backTo='/op/orders' backLabel='Back' />
}

function OrderDetailError({ reset }: { error: unknown; reset: () => void }) {
  const { id } = Route.useParams() as { id: string }
  return (
    <div className='flex flex-1 items-center justify-center p-6'>
      <div className='w-full max-w-md rounded-[4px] border border-border/70 p-8 text-center'>
        <h2 className='mb-2 text-lg font-bold'>Order could not be loaded</h2>
        <p className='mb-4 text-sm text-muted-foreground'>
          Something went wrong showing order{' '}
          <span className='font-mono'>{id}</span>. Your other work is
          unaffected.
        </p>
        <div className='flex justify-center gap-3'>
          <Button variant='outline' asChild>
            <Link to='/op/orders'>Back to orders</Link>
          </Button>
          <Button onClick={reset}>Retry</Button>
        </div>
      </div>
    </div>
  )
}
