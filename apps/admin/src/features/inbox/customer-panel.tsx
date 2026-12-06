import { Link } from '@tanstack/react-router'
import { ExternalLink } from 'lucide-react'
import type { CustomerPanelData } from './api'

function ratio(part?: number, total?: number): string {
  if (part === undefined || !total) return '—'
  return `${Math.round((part / total) * 100)}%`
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className='min-w-0'>
      <p className='truncate text-sm font-semibold'>{value}</p>
      <p className='truncate text-[11px] text-muted-foreground'>{label}</p>
    </div>
  )
}

/**
 * Customer context beside the thread: identity, order summary with
 * delivered / returned ratios, and recent orders from the API payload.
 * Nothing is invented — missing figures render as a dash.
 */
export function CustomerPanel({ customer }: { customer: CustomerPanelData }) {
  const total = customer.totalOrders
  return (
    <div className='flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-3'>
      <div className='min-w-0'>
        <p className='truncate text-sm font-semibold'>{customer.name}</p>
        {customer.phone && (
          <p className='truncate text-xs text-muted-foreground'>
            {customer.phone}
          </p>
        )}
      </div>

      <div className='grid grid-cols-3 gap-2'>
        <Stat label='Orders' value={total !== undefined ? String(total) : '—'} />
        <Stat
          label={`Delivered ${ratio(customer.deliveredOrders, total)}`}
          value={
            customer.deliveredOrders !== undefined
              ? String(customer.deliveredOrders)
              : '—'
          }
        />
        <Stat
          label={`Returned ${ratio(customer.returnedOrders, total)}`}
          value={
            customer.returnedOrders !== undefined
              ? String(customer.returnedOrders)
              : '—'
          }
        />
      </div>

      <div className='min-w-0'>
        <p className='mb-1.5 text-xs font-semibold'>Recent orders</p>
        {customer.recentOrders.length === 0 ? (
          <p className='text-xs text-muted-foreground'>
            No orders on record for this customer.
          </p>
        ) : (
          <ul className='flex flex-col gap-1'>
            {customer.recentOrders.map((order) => (
              <li
                key={order.id || order.label}
                className='flex items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-xs'
              >
                <span className='min-w-0 truncate font-medium'>
                  {order.label}
                </span>
                <span className='flex shrink-0 items-center gap-2 text-muted-foreground'>
                  {order.status && <span>{order.status}</span>}
                  {order.total !== undefined && (
                    <span className='font-medium text-foreground'>
                      {order.total.toLocaleString()}
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* The orders route has no search-param filter, so this links to
          the orders list itself rather than a filtered view. */}
      <Link
        to='/op/orders'
        className='inline-flex items-center gap-1 text-xs font-medium text-primary-ink hover:underline'
      >
        View order history
        <ExternalLink className='size-3' aria-hidden />
      </Link>
    </div>
  )
}
