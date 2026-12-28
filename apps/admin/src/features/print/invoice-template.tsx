import Barcode from 'react-barcode'
import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/lib/api-client'
import { mediaUrl } from '@/lib/utils'
import { getCustomerDisplayName, getCustomerPhone, getCustomerEmail } from '@/lib/order-display'
import { asSnapshot } from '@/lib/customization'

const nm = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
const fmt = (v: number | string) => nm(v).toFixed(2)

export function InvoiceTemplate({ order }: { order: any }) {
  const { data: settings } = useQuery({
    queryKey: ['storefront-config'],
    queryFn: () => apiClient.get('/system-settings/storefront').then(r => r.data)
  })
  // Phase 7: source EcoMate Website identity snapshot wins
  // (survives rename/delete); POS/manual orders have no
  // snapshot and keep the General identity, staying distinct.
  const storeName = order?.websiteNameSnapshot || settings?.store?.name || ''
  const storePhone = settings?.store?.phone || ''
  const storeAddress = settings?.store?.address || ''
  const storeLogo = order?.websiteLogoSnapshot || settings?.branding?.storeLogo || ''
  const currencySymbol = settings?.currency?.symbol || '৳'
  if (!order) return null

  const subtotal = order.items?.reduce((s: number, i: any) => s + nm(i.price) * i.quantity + nm(i.addonAmount || 0), 0) || 0
  const sa = order.shippingAddress && typeof order.shippingAddress === 'object' ? order.shippingAddress : {}
  const customerName = getCustomerDisplayName(order)
  const customerPhone = getCustomerPhone(order)
  const customerEmail = getCustomerEmail(order)
  const customerAddress =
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

  return (
    <div className="invoice-container">
      <style>{`
        .invoice-container { font-family: 'Inter', sans-serif; color: #111; max-width: 210mm; }
        .invoice-logo { max-height: 9mm; max-width: 34mm; object-fit: contain; }
        @page { margin: 12mm; }
        @media print {
          .invoice-container { page-break-after: avoid; overflow: hidden; }
          body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
        }
      `}</style>

      <div className="flex items-start justify-between border-b-2 border-black pb-4 mb-6">
        <div>
          <div className="flex items-center gap-3">
            {storeLogo && (
              <img src={mediaUrl(storeLogo)} alt={storeName || 'store'} className="invoice-logo" />
            )}
            {storeName && <h1 className="text-2xl font-bold tracking-tight">{storeName}</h1>}
          </div>
          {storePhone && <p className="text-xs text-muted-foreground mt-0.5">{storePhone}</p>}
          {storeAddress && <p className="text-xs text-muted-foreground">{storeAddress}</p>}
        </div>
        <div className="text-right">
          <h2 className="text-xl font-bold uppercase tracking-wider">Invoice</h2>
          <div className="mt-1">
            <Barcode value={order.displayId || order.id} width={1} height={24} fontSize={8} margin={0} />
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-8 mb-6">
        <div>
          <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-1.5">Bill To</p>
          <p className="font-semibold text-sm">{customerName || '—'}</p>
          {customerPhone && <p className="text-sm text-muted-foreground">{customerPhone}</p>}
          {customerEmail && <p className="text-sm text-muted-foreground">{customerEmail}</p>}
          {customerAddress && <p className="text-sm text-muted-foreground mt-1">{customerAddress}</p>}
        </div>
        <div className="text-right">
          <div className="space-y-1.5 text-sm">
            <div className="flex justify-end gap-2"><span className="text-muted-foreground">Invoice #</span><span className="font-mono font-medium">{order.displayId || order.id || '—'}</span></div>
            <div className="flex justify-end gap-2"><span className="text-muted-foreground">Date</span><span>{(() => { const d = new Date(order.createdAt); return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Dhaka' }) })()}</span></div>
            <div className="flex justify-end gap-2"><span className="text-muted-foreground">Status</span><span className="font-medium">{typeof order.status === 'string' ? order.status : order.status?.name || '—'}</span></div>
            {order.courierService && <div className="flex justify-end gap-2"><span className="text-muted-foreground">Courier</span><span className="capitalize">{order.courierService}</span></div>}
          </div>
        </div>
      </div>

      <table className="w-full border-collapse mb-6 text-sm">
        <thead>
          <tr className="border-y-2 border-black bg-muted/20">
            <th className="text-left py-2.5 px-2 w-8">#</th>
            <th className="text-left py-2.5">Item</th>
            <th className="text-right py-2.5 w-16">Qty</th>
            <th className="text-right py-2.5 w-24">Price</th>
            <th className="text-right py-2.5 w-24">Total</th>
          </tr>
        </thead>
        <tbody>
          {order.items?.map((item: any, i: number) => {
            const snapshot = asSnapshot(item.customization)
            return (
            <tr key={i} className="border-b">
              <td className="py-2 px-2 text-muted-foreground">{i + 1}</td>
              <td className="py-2">
                {item.product?.name || item.manualName || 'Product'}
                {/* Customization detail lives ONLY on the invoice (owner
                    Q16) — the packing sticker gets a badge, couriers get
                    nothing. Text answers print in full here. */}
                {snapshot && (
                  <div className="mt-0.5 space-y-0.5">
                    {snapshot.groups.map((g) => (
                      <div key={g.key} className="text-xs text-muted-foreground">
                        <span className="font-medium">{g.label}:</span>{' '}
                        {g.type === 'text' ? (
                          <span>
                            “{g.text}”
                            {nm(g.priceDelta || 0) > 0 && (
                              <> (+{currencySymbol}{fmt(g.priceDelta || 0)})</>
                            )}
                          </span>
                        ) : (
                          g.options.map((o, oi) => (
                            <span key={o.key}>
                              {oi > 0 ? ', ' : ''}
                              {o.label} (+{currencySymbol}
                              {fmt(nm(o.priceDelta) * (o.pricingKind === 'per_unit' ? item.quantity : 1))})
                            </span>
                          ))
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </td>
              <td className="text-right py-2">{item.quantity}</td>
              <td className="text-right py-2">{currencySymbol}{fmt(item.price)}</td>
              <td className="text-right py-2 font-medium">{currencySymbol}{fmt(nm(item.price) * item.quantity + nm(item.addonAmount || 0))}</td>
            </tr>
            )
          })}
        </tbody>
      </table>

      <div className="flex justify-end mb-6">
        <div className="w-72 space-y-2 text-sm border-t-2 border-black pt-3">
          <div className="flex justify-between"><span className="text-muted-foreground">Subtotal</span><span>{currencySymbol}{fmt(subtotal)}</span></div>
          <div className="flex justify-between"><span className="text-muted-foreground">Delivery Charge</span><span>{currencySymbol}{fmt(order.shippingCharge)}</span></div>
          {nm(order.discount) > 0 && (
            <div className="flex justify-between text-green-600">
              <span className="text-muted-foreground">
                Discount ({order.discountType === 'percentage' ? `${nm(order.discount)}%` : 'flat'})
              </span>
              <span>-{currencySymbol}{fmt(order.discountType === 'percentage' ? subtotal * (nm(order.discount) / 100) : nm(order.discount))}</span>
            </div>
          )}
          <div className="flex justify-between font-bold text-base border-t border-double pt-2 mt-1">
            <span>Total</span><span className="text-lg">{currencySymbol}{fmt(order.total)}</span>
          </div>
          {(() => {
            const paid = (order.payments || [])
              .filter((p: any) => p.status === 'PAID')
              .reduce((sum: number, p: any) => sum + nm(p.amount), 0)
            const due = Math.max(0, nm(order.total) - paid)
            return (
              <>
                <div className="flex justify-between text-green-700 font-medium pt-1">
                  <span>Paid</span>
                  <span>{currencySymbol}{fmt(paid)}</span>
                </div>
                <div className={`flex justify-between font-bold text-base border-t border-black pt-1.5 ${due > 0 ? 'text-red-600' : 'text-green-700'}`}>
                  <span>{due > 0 ? 'Due on Delivery (COD)' : 'Fully Paid'}</span>
                  <span className="text-lg">{currencySymbol}{fmt(due)}</span>
                </div>
              </>
            )
          })()}
        </div>
      </div>

      {order.customerNotes && (
        <div className="mb-4 p-3 bg-muted/20 rounded text-xs text-muted-foreground italic">
          <span className="font-medium not-italic">Note:</span> {order.customerNotes}
        </div>
      )}

      {order.payments?.length > 0 && (
        <div className="mb-4">
          <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-1">Payment</p>
          <div className="flex flex-wrap gap-2">
            {order.payments.map((p: any) => (
              <span key={p.id} className="text-xs bg-muted/30 rounded px-2 py-0.5">
                {p.method?.toUpperCase()}: {currencySymbol}{fmt(p.amount)} ({p.status})
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="text-center text-[10px] text-muted-foreground mt-8 pt-4 border-t">
        <p className="font-medium text-black mb-0.5">{storeName}{storeName ? ' — ' : ''}Thank You for Shopping</p>
        <p>This is a computer-generated invoice. No signature required.</p>
      </div>
    </div>
  )
}
