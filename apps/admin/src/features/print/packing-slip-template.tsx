import Barcode from 'react-barcode'
import { mediaUrl } from '@/lib/utils'
import { getCustomerDisplayName, getCustomerPhone } from '@/lib/order-display'
import { asSnapshot } from '@/lib/customization'

/**
 * Packing slip — items + quantities ONLY. Never prices/totals (that is the
 * invoice; falling back to the priced invoice inside the parcel was wrong).
 */
export function PackingSlipTemplate({ order }: { order: any }) {
  if (!order) return null
  const sa =
    order.shippingAddress && typeof order.shippingAddress === 'object'
      ? order.shippingAddress
      : {}
  const address =
    [
      sa.address || sa.addressLine || sa.street || sa.line1,
      sa.line2 || sa.area,
      sa.city || sa.thana,
      sa.zone || sa.district || sa.state,
      sa.postcode || sa.zip,
    ]
      .filter(Boolean)
      .join(', ') ||
    (typeof order.shippingAddress === 'string' ? order.shippingAddress : '')
  const items = Array.isArray(order.items) ? order.items : []
  const totalQty = items.reduce(
    (s: number, i: any) => s + (Number(i.quantity) || 0),
    0,
  )

  return (
    <div className='packing-slip-container'>
      <style>{`
        .packing-slip-container { font-family: 'Inter', sans-serif; color: #111; max-width: 210mm; }
        @page { margin: 12mm; }
        @media print { .packing-slip-container { page-break-after: avoid; } }
      `}</style>
      <div className='flex items-start justify-between border-b-2 border-black pb-4 mb-6'>
        <div>
          <h1 className='text-xl font-bold uppercase tracking-wider'>
            Packing Slip
          </h1>
          <p className='text-sm text-muted-foreground mt-1'>
            {getCustomerDisplayName(order) || '—'}
            {getCustomerPhone(order) ? ` · ${getCustomerPhone(order)}` : ''}
          </p>
          {address && (
            <p className='text-sm text-muted-foreground mt-0.5'>{address}</p>
          )}
        </div>
        <div className='text-right'>
          {/* Phase 7 source EcoMate Website (snapshot; absent
              on POS/manual slips). */}
          {(order.websiteLogoSnapshot || order.websiteNameSnapshot) && (
            <div className='mb-1 flex items-center justify-end gap-2'>
              {order.websiteLogoSnapshot && (
                <img
                  src={mediaUrl(order.websiteLogoSnapshot)}
                  alt={order.websiteNameSnapshot || 'EcoMate Website'}
                  className='max-h-[9mm] max-w-[34mm] object-contain'
                />
              )}
              {order.websiteNameSnapshot && (
                <span className='text-sm font-bold'>
                  {order.websiteNameSnapshot}
                </span>
              )}
            </div>
          )}
          <Barcode
            value={order.displayId || order.id}
            width={1}
            height={24}
            fontSize={8}
            margin={0}
          />
          <p className='font-mono text-sm font-medium mt-1'>
            {order.displayId || order.id || '—'}
          </p>
        </div>
      </div>
      <table className='w-full border-collapse mb-6 text-sm'>
        <thead>
          <tr className='border-y-2 border-black bg-muted/20'>
            <th className='text-left py-2.5 px-2 w-8'>#</th>
            <th className='text-left py-2.5'>Item</th>
            <th className='text-left py-2.5 w-32'>SKU</th>
            <th className='text-right py-2.5 w-16'>Qty</th>
            <th className='w-10 py-2.5 text-center'>✓</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item: any, i: number) => {
            const snapshot = asSnapshot(item.customization)
            const variant = Array.isArray(item.variant?.attributeValues)
              ? item.variant.attributeValues
                  .map((av: any) => av?.attributeValue?.value || av?.value)
                  .filter(Boolean)
                  .join(', ')
              : item.variant?.name || item.variantTitle || ''
            return (
              <tr key={item.id || i} className='border-b'>
                <td className='py-2 px-2 text-muted-foreground'>{i + 1}</td>
                <td className='py-2'>
                  {item.product?.name || item.manualName || item.name || 'Product'}
                  {variant ? ` (${variant})` : ''}
                  {snapshot && (
                    <div className='mt-0.5 space-y-0.5'>
                      {snapshot.groups.map((g) => (
                        <div key={g.key} className='text-xs text-muted-foreground'>
                          <span className='font-medium'>{g.label}:</span>{' '}
                          {g.type === 'text'
                            ? `“${g.text}”`
                            : g.options.map((o) => o.label).join(', ')}
                        </div>
                      ))}
                    </div>
                  )}
                </td>
                <td className='py-2 font-mono text-xs'>
                  {item.variant?.sku || item.product?.sku || item.sku || '—'}
                </td>
                <td className='text-right py-2 font-medium'>{item.quantity}</td>
                <td className='py-2 text-center'>
                  <span className='inline-block h-4 w-4 rounded-[4px] border border-black align-middle' />
                </td>
              </tr>
            )
          })}
        </tbody>
        <tfoot>
          <tr className='border-t-2 border-black font-bold'>
            <td colSpan={3} className='py-2.5 text-right'>
              Total items
            </td>
            <td className='py-2.5 text-right'>{totalQty}</td>
            <td />
          </tr>
        </tfoot>
      </table>
      {order.customerNotes && (
        <div className='mb-4 rounded bg-muted/20 p-3 text-xs text-muted-foreground italic'>
          <span className='font-medium not-italic'>Note:</span>{' '}
          {order.customerNotes}
        </div>
      )}
    </div>
  )
}
