import { Link } from '@tanstack/react-router'
import { ExternalLink, MapPin } from 'lucide-react'
import { CustomerContactActions } from '@/components/customer-contact-actions'
import { PersonAvatar } from '@/components/person-avatar'
import type { CustomerPanelData } from './api'
import { ChannelIdentityBadge, type ChannelIdentity } from './shared'

function ratio(part?: number, total?: number): string {
  if (part === undefined || !total) return ''
  return ` ${Math.round((part / total) * 100)}%`
}

function money(value?: number): string {
  return `৳${Number(value ?? 0).toLocaleString()}`
}

function shortDate(iso?: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Dhaka' })
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return '?'
  return (parts[0][0] + (parts[1]?.[0] ?? '')).toUpperCase()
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
 * Customer at a glance: who they are, how much they are worth, where to
 * deliver, and what they last ordered — no scrolling to understand the
 * customer. Everything shown comes from the API payload; absent
 * figures are hidden, never dashed or invented.
 */
export function CustomerPanel({
  customer,
  source,
}: {
  customer: CustomerPanelData
  /** Where this customer came from — one badge, channel + source identity. */
  source?: ChannelIdentity
}) {
  const total = customer.totalOrders
  const avg =
    total && customer.totalSpent !== undefined
      ? customer.totalSpent / total
      : undefined
  return (
    <div className='flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3'>
      {/* Identity */}
      <div className='flex min-w-0 items-center gap-2.5'>
        <PersonAvatar
          name={customer.name}
          email={customer.email}
          className='size-10 shrink-0'
          fallbackClassName='bg-primary text-sm font-semibold text-primary-foreground'
          fallback={initials(customer.name)}
        />
        <div className='min-w-0 flex-1'>
          <p className='truncate text-sm font-semibold'>{customer.name}</p>
          {customer.phone && (
            <p className='flex items-center gap-1.5 truncate text-xs text-muted-foreground'>
              {/* Call: the number itself is the tel: link, exactly like the
                  order list; WhatsApp badge opens wa.me with the
                  normalized phone (CustomerContactActions). */}
              <a
                href={`tel:${customer.phone}`}
                className='truncate hover:text-primary'
              >
                {customer.phone}
              </a>
              <CustomerContactActions phone={customer.phone} />
            </p>
          )}
          {customer.email && (
            <p className='truncate text-xs text-muted-foreground'>{customer.email}</p>
          )}
          {(customer.company || customer.dateOfBirth) && (
            <p className='truncate text-xs text-muted-foreground'>
              {[customer.company, customer.dateOfBirth?.slice(0, 10)].filter(Boolean).join(' · ')}
            </p>
          )}
        </div>
      </div>
      {source && (
        <p className='flex items-center gap-1.5 text-xs text-muted-foreground'>
          <span className='shrink-0'>Source</span>
          <ChannelIdentityBadge {...source} />
        </p>
      )}

      {/* Value at a glance — absent stats hidden, never '—' */}
      {(total !== undefined || customer.totalSpent !== undefined || avg !== undefined) && (
        <div className='grid grid-cols-3 gap-2 rounded-[4px] border px-2.5 py-2'>
          {total !== undefined && <Stat label='Orders' value={String(total)} />}
          {customer.totalSpent !== undefined && (
            <Stat label='Total spent' value={money(customer.totalSpent)} />
          )}
          {avg !== undefined && <Stat label='Avg order' value={money(avg)} />}
        </div>
      )}
      {(customer.deliveredOrders !== undefined ||
        customer.returnedOrders !== undefined ||
        customer.totalConversations !== undefined) && (
        <div className='grid grid-cols-3 gap-2'>
          {customer.deliveredOrders !== undefined && (
            <Stat
              label={`Delivered${ratio(customer.deliveredOrders, total)}`}
              value={String(customer.deliveredOrders)}
            />
          )}
          {customer.returnedOrders !== undefined && (
            <Stat
              label={`Returned${ratio(customer.returnedOrders, total)}`}
              value={String(customer.returnedOrders)}
            />
          )}
          {customer.totalConversations !== undefined && (
            <Stat label='Chats' value={String(customer.totalConversations)} />
          )}
        </div>
      )}

      {/* Delivery + recency */}
      {(customer.address || customer.lastOrderAt || customer.firstSeenAt) && (
        <div className='flex flex-col gap-1.5 rounded-[4px] border px-2.5 py-2 text-xs'>
          {customer.address && (
            <p className='flex items-start gap-1.5'>
              <MapPin className='mt-0.5 size-3.5 shrink-0 text-muted-foreground' aria-hidden />
              <span className='min-w-0'>{customer.address}</span>
            </p>
          )}
          {(customer.lastOrderAt || customer.firstOrderAt) && (
            <p className='text-muted-foreground'>
              {customer.lastOrderAt ? `Last order ${shortDate(customer.lastOrderAt)}` : ''}
              {customer.firstOrderAt
                ? `${customer.lastOrderAt ? ' · ' : ''}First ${shortDate(customer.firstOrderAt)}`
                : ''}
            </p>
          )}
          {customer.lastSeenAt && (
            <p className='text-muted-foreground'>Last chat {shortDate(customer.lastSeenAt)}</p>
          )}
        </div>
      )}

      {/* Recent orders */}
      {customer.recentOrders.length > 0 && (
      <div className='min-w-0'>
        <p className='mb-1.5 text-xs font-semibold'>Recent orders</p>
        {(
          <ul className='flex flex-col gap-1'>
            {customer.recentOrders.map((order) => (
              <li
                key={order.id || order.label}
                className='flex items-center justify-between gap-2 rounded-[4px] border px-2 py-1.5 text-xs'
              >
                <span className='min-w-0'>
                  <span className='block truncate font-medium'>{order.label}</span>
                  <span className='block text-[11px] text-muted-foreground'>
                    {shortDate(order.createdAt)}
                  </span>
                </span>
                <span className='flex shrink-0 items-center gap-2 text-muted-foreground'>
                  {order.status && <span>{order.status}</span>}
                  {order.total !== undefined && (
                    <span className='font-medium text-foreground'>
                      {money(order.total)}
                    </span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      )}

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
