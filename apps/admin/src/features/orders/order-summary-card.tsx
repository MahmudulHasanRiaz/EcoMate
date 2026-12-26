import { useState, useEffect } from 'react'
import { Pencil, Check, X, Percent, Truck, Tag, Receipt } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { Separator } from '@/components/ui/separator'

const nn = (v: number | string) => Number(v)
const fmt = (v: number | string) => nn(v).toFixed(2)

interface ShippingOption {
  id: string
  name: string
  amount: number
}

interface OrderSummaryCardProps {
  subtotal: number
  shippingCharge: number
  discount: number
  discountType: 'flat' | 'percentage'
  total: number
  // edit props
  shippingMode?: string
  shippingOptions?: ShippingOption[]
  selectedShippingOptionId?: string
  shippingChargeOverridden?: boolean
  onSaveShipping: (charge: number, optionId?: string) => void
  onSaveDiscount: (amount: number, type: 'flat' | 'percentage') => void
  // analytics fulfillment-cost capture (P2 §3.4): actual courier cost, NULL = not recorded
  shippingCost?: number | string | null
  shippingCostSource?: string | null
  onSaveFulfillmentCost?: (cost: number) => void
  isSaving?: boolean
  // Payment due display
  paidAmount?: number
  dueAmount?: number
  // Free-delivery threshold (0/unset = no threshold): lets a ৳0 shipping
  // line say WHY — earned free delivery vs simply no charge.
  freeDeliveryMin?: number | string
  // Discount V2: automatic campaign discount (separate from the
  // coupon/manual discount above) + its per-campaign breakdown, rendered
  // as labelled lines so Subtotal + Shipping − Discount − Auto = Total.
  autoDiscount?: number
  autoDiscountByDiscount?: { discountTitle: string; amount: number }[]
}

export function OrderSummaryCard({
  subtotal,
  shippingCharge,
  discount,
  discountType,
  total,
  shippingMode,
  shippingOptions,
  selectedShippingOptionId,
  shippingChargeOverridden,
  onSaveShipping,
  onSaveDiscount,
  shippingCost,
  shippingCostSource,
  onSaveFulfillmentCost,
  isSaving,
  paidAmount = 0,
  dueAmount,
  freeDeliveryMin = 0,
  autoDiscount = 0,
  autoDiscountByDiscount = [],
}: OrderSummaryCardProps) {
  // Shipping inline edit state
  const [editShipping, setEditShipping] = useState(false)
  const [draftShipping, setDraftShipping] = useState(String(shippingCharge))
  const [draftShippingOptionId, setDraftShippingOptionId] = useState(selectedShippingOptionId || '')

  // Fulfillment-cost inline edit state (actual courier cost — analytics, P2 §3.4)
  const [editFulfillmentCost, setEditFulfillmentCost] = useState(false)
  const [draftFulfillmentCost, setDraftFulfillmentCost] = useState(
    shippingCost === null || shippingCost === undefined ? '' : String(shippingCost),
  )

  // Discount inline edit state
  const [editDiscount, setEditDiscount] = useState(false)
  const [draftDiscount, setDraftDiscount] = useState(String(discount))
  const [draftDiscountType, setDraftDiscountType] = useState<'flat' | 'percentage'>(discountType)

  useEffect(() => { setDraftShipping(String(shippingCharge)) }, [shippingCharge])
  useEffect(() => { setDraftShippingOptionId(selectedShippingOptionId || '') }, [selectedShippingOptionId])
  useEffect(() => { setDraftDiscount(String(discount)) }, [discount])
  useEffect(() => { setDraftDiscountType(discountType) }, [discountType])
  useEffect(() => {
    setDraftFulfillmentCost(shippingCost === null || shippingCost === undefined ? '' : String(shippingCost))
  }, [shippingCost])

  const effectiveDiscount = draftDiscountType === 'percentage'
    ? subtotal * ((parseFloat(draftDiscount) || 0) / 100)
    : (parseFloat(draftDiscount) || 0)

  const previewTotal = Math.max(0, subtotal + (parseFloat(draftShipping) || 0) - effectiveDiscount)

  function cancelShipping() {
    setDraftShipping(String(shippingCharge))
    setDraftShippingOptionId(selectedShippingOptionId || '')
    setEditShipping(false)
  }
  function saveShipping() {
    onSaveShipping(parseFloat(draftShipping) || 0, draftShippingOptionId || undefined)
    setEditShipping(false)
  }
  function cancelFulfillmentCost() {
    setDraftFulfillmentCost(shippingCost === null || shippingCost === undefined ? '' : String(shippingCost))
    setEditFulfillmentCost(false)
  }
  function saveFulfillmentCost() {
    onSaveFulfillmentCost?.(parseFloat(draftFulfillmentCost) || 0)
    setEditFulfillmentCost(false)
  }
  function cancelDiscount() {
    setDraftDiscount(String(discount))
    setDraftDiscountType(discountType)
    setEditDiscount(false)
  }
  function saveDiscount() {
    onSaveDiscount(parseFloat(draftDiscount) || 0, draftDiscountType)
    setEditDiscount(false)
  }

  const displayTotal = (editShipping || editDiscount) ? previewTotal : total
  const savedDiscount = discountType === 'percentage' ? subtotal * (discount / 100) : discount

  return (
    <TooltipProvider>
      <Card className='overflow-hidden border border-border/70 shadow-xs'>
        <CardHeader className='bg-muted/30 border-b border-border/50 py-3.5 px-4 sm:px-6'>
          <div className='flex items-center gap-2.5'>
            <div className='h-8 w-8 rounded-[4px] bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center font-semibold'>
              <Receipt className='h-4 w-4' />
            </div>
            <div>
              <CardTitle className='text-sm font-semibold tracking-tight text-foreground'>
                Order Summary
              </CardTitle>
              <p className='text-xs text-muted-foreground mt-0.5'>Financial totals and charge breakdown</p>
            </div>
          </div>
        </CardHeader>
        <CardContent className='space-y-0 text-sm p-4 sm:p-6'>

          {/* Subtotal */}
          <div className='flex items-center justify-between py-1.5'>
            <span className='text-muted-foreground'>Subtotal</span>
            <span className='font-medium'>৳{fmt(subtotal)}</span>
          </div>

          <Separator className='my-1' />

          {/* Shipping Row */}
          <div className='py-1.5 space-y-2'>
            <div className='flex items-center justify-between'>
              <div className='flex items-center gap-1.5 text-muted-foreground'>
                <Truck className='h-3.5 w-3.5' />
                <span>Shipping</span>
                {nn(shippingCharge) === 0 && !editShipping && (
                  <span className='text-[10px] text-muted-foreground/80'>
                    {nn(freeDeliveryMin) > 0 && subtotal >= nn(freeDeliveryMin)
                      ? `(Free delivery — order ≥ ৳${fmt(freeDeliveryMin)})`
                      : '(No charge)'}
                  </span>
                )}
              </div>
              <div className='flex items-center gap-1'>
                {!editShipping && (
                  <>
                    <span className='font-medium'>৳{fmt(shippingCharge)}</span>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button variant='ghost' size='icon' className='h-6 w-6 text-muted-foreground hover:text-foreground' onClick={() => setEditShipping(true)}>
                          <Pencil className='h-3 w-3' />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Edit shipping</TooltipContent>
                    </Tooltip>
                  </>
                )}
              </div>
            </div>
            {editShipping && (
              <div className='space-y-2 rounded-[4px] bg-muted/40 p-2.5 border'>
                {shippingMode === 'options' && (shippingOptions?.length ?? 0) > 0 && (
                  <div className='space-y-1'>
                    <p className='text-xs text-muted-foreground'>Shipping Option</p>
                    <select
                      className='w-full h-8 rounded-[4px] border border-input bg-background px-2 text-xs'
                      value={draftShippingOptionId}
                      onChange={e => {
                        const optId = e.target.value
                        setDraftShippingOptionId(optId)
                        const opt = shippingOptions?.find(o => o.id === optId)
                        if (opt) setDraftShipping(String(opt.amount))
                      }}
                    >
                      <option value=''>Manual amount</option>
                      {shippingOptions?.map(o => (
                        <option key={o.id} value={o.id}>৳{o.amount} — {o.name}</option>
                      ))}
                    </select>
                    {draftShippingOptionId && shippingChargeOverridden && (
                      <p className='text-[10px] text-amber-600'>Amount was manually overridden</p>
                    )}
                  </div>
                )}
                <div className='space-y-1'>
                  <p className='text-xs text-muted-foreground'>Amount</p>
                  <Input type='number' step='0.01' value={draftShipping} onChange={e => setDraftShipping(e.target.value)} className='h-8 text-sm' autoFocus />
                </div>
                <div className='flex gap-1.5 justify-end'>
                  <Button variant='ghost' size='sm' className='h-7 text-xs' onClick={cancelShipping}><X className='h-3 w-3 mr-1' />Cancel</Button>
                  <Button size='sm' className='h-7 text-xs' onClick={saveShipping} disabled={isSaving}><Check className='h-3 w-3 mr-1' />Save</Button>
                </div>
              </div>
            )}
          </div>

          {/* Fulfillment Cost Row (actual courier cost — analytics, P2 §3.4) */}
          <div className='py-1.5 space-y-2'>
            <div className='flex items-center justify-between'>
              <div className='flex items-center gap-1.5 text-muted-foreground'>
                <Truck className='h-3.5 w-3.5' />
                <span>Fulfillment Cost</span>
                {/* Provenance badge: manual = actual, courier_default = estimated */}
                {shippingCost !== null && shippingCost !== undefined ? (
                  <span
                    className={`text-[10px] font-medium px-1.5 py-0.5 rounded ${
                      shippingCostSource === 'manual'
                        ? 'bg-emerald-500/10 text-emerald-600'
                        : 'bg-amber-500/10 text-amber-600'
                    }`}
                    title={shippingCostSource === 'manual' ? 'Staff-entered actual cost' : 'Courier-default estimate'}
                  >
                    {shippingCostSource === 'manual' ? 'Manual' : 'Estimate'}
                  </span>
                ) : (
                  <span
                    className='text-[10px] font-medium px-1.5 py-0.5 rounded bg-muted text-muted-foreground'
                    title='Not recorded — analytics treats this as unavailable, never zero'
                  >
                    Not recorded
                  </span>
                )}
              </div>
              <div className='flex items-center gap-1'>
                {!editFulfillmentCost && onSaveFulfillmentCost && (
                  <>
                    <span className='font-medium'>
                      {shippingCost === null || shippingCost === undefined ? '—' : `৳${fmt(shippingCost)}`}
                    </span>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button variant='ghost' size='icon' className='h-6 w-6 text-muted-foreground hover:text-foreground' onClick={() => setEditFulfillmentCost(true)}>
                          <Pencil className='h-3 w-3' />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Edit fulfillment cost</TooltipContent>
                    </Tooltip>
                  </>
                )}
              </div>
            </div>
            {editFulfillmentCost && (
              <div className='space-y-2 rounded-[4px] bg-muted/40 p-2.5 border'>
                <div className='space-y-1'>
                  <p className='text-xs text-muted-foreground'>Actual courier cost (৳)</p>
                  <Input type='number' step='0.01' min='0' value={draftFulfillmentCost} onChange={e => setDraftFulfillmentCost(e.target.value)} placeholder='0.00' className='h-8 text-sm' autoFocus />
                  <p className='text-[10px] text-muted-foreground'>Saved as staff-entered (actual). Never auto-overwritten.</p>
                </div>
                <div className='flex gap-1.5 justify-end'>
                  <Button variant='ghost' size='sm' className='h-7 text-xs' onClick={cancelFulfillmentCost}><X className='h-3 w-3 mr-1' />Cancel</Button>
                  <Button size='sm' className='h-7 text-xs' onClick={saveFulfillmentCost} disabled={isSaving}><Check className='h-3 w-3 mr-1' />Save</Button>
                </div>
              </div>
            )}
          </div>

          {/* Discount Row */}
          <div className='py-1.5 space-y-2'>
            <div className='flex items-center justify-between'>
              <div className='flex items-center gap-1.5 text-muted-foreground'>
                <Tag className='h-3.5 w-3.5' />
                <span>Discount</span>
              </div>
              <div className='flex items-center gap-1'>
                {!editDiscount && (
                  <>
                    <span className={savedDiscount > 0 ? 'font-medium text-green-600' : 'font-medium'}>
                      {savedDiscount > 0 ? `-৳${fmt(savedDiscount)}` : '৳0.00'}
                    </span>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button variant='ghost' size='icon' className='h-6 w-6 text-muted-foreground hover:text-foreground' onClick={() => setEditDiscount(true)}>
                          <Pencil className='h-3 w-3' />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Edit discount</TooltipContent>
                    </Tooltip>
                  </>
                )}
              </div>
            </div>
            {editDiscount && (
              <div className='space-y-2 rounded-[4px] bg-muted/40 p-2.5 border'>
                <div className='flex gap-1 border rounded-[4px] p-0.5 w-full sm:w-fit bg-background'>
                  <Button variant={draftDiscountType === 'flat' ? 'default' : 'ghost'} size='sm' className='h-6 text-xs px-3 flex-1 sm:flex-none' onClick={() => setDraftDiscountType('flat')}>
                    <span className='mr-0.5 font-semibold' aria-hidden>৳</span>Flat
                  </Button>
                  <Button variant={draftDiscountType === 'percentage' ? 'default' : 'ghost'} size='sm' className='h-6 text-xs px-3 flex-1 sm:flex-none' onClick={() => setDraftDiscountType('percentage')}>
                    <Percent className='h-3 w-3 mr-0.5' />%
                  </Button>
                </div>
                <Input
                  type='number' step='0.01'
                  value={draftDiscount}
                  onChange={e => setDraftDiscount(e.target.value)}
                  placeholder={draftDiscountType === 'percentage' ? '0–100 %' : 'Amount'}
                  className='h-8 text-sm'
                  autoFocus
                />
                {(parseFloat(draftDiscount) || 0) > 0 && draftDiscountType === 'percentage' && (
                  <p className='text-xs text-muted-foreground'>= ৳{fmt(effectiveDiscount)} off</p>
                )}
                <div className='flex gap-1.5 justify-end'>
                  <Button variant='ghost' size='sm' className='h-7 text-xs' onClick={cancelDiscount}><X className='h-3 w-3 mr-1' />Cancel</Button>
                  <Button size='sm' className='h-7 text-xs' onClick={saveDiscount} disabled={isSaving}><Check className='h-3 w-3 mr-1' />Save</Button>
                </div>
              </div>
            )}
          </div>

          {/* Automatic Discount Rows (Discount V2) — labelled per campaign
              so the totals reconcile: the stored total already subtracts
              this, but no row showed it before, leaving an unexplained gap. */}
          {nn(autoDiscount) > 0 && (
            <div className='py-1.5 space-y-1'>
              {autoDiscountByDiscount.length > 0 ? autoDiscountByDiscount.map((b) => (
                <div key={b.discountTitle} className='flex items-center justify-between'>
                  <div className='flex items-center gap-1.5 text-muted-foreground'>
                    <Tag className='h-3.5 w-3.5' />
                    <span>Automatic discount ({b.discountTitle})</span>
                  </div>
                  <span className='font-medium text-green-600'>-৳{fmt(b.amount)}</span>
                </div>
              )) : (
                <div className='flex items-center justify-between'>
                  <div className='flex items-center gap-1.5 text-muted-foreground'>
                    <Tag className='h-3.5 w-3.5' />
                    <span>Automatic discounts</span>
                  </div>
                  <span className='font-medium text-green-600'>-৳{fmt(autoDiscount)}</span>
                </div>
              )}
            </div>
          )}

          <Separator className='my-1' />

          {/* Total */}
          <div className='flex items-center justify-between py-2.5 mt-2 px-3 rounded-[4px] bg-primary/5 border border-primary/15'>
            <span className='font-bold text-sm sm:text-base text-foreground'>Total Amount</span>
            <span className='font-bold text-base sm:text-lg text-primary'>
              ৳{fmt(displayTotal)}
              {(editShipping || editDiscount) && (
                <span className='text-xs text-muted-foreground font-normal ml-1.5'>(preview)</span>
              )}
            </span>
          </div>

          {/* Payment Paid & Due Breakdown (mirrors create-page and guarantees clarity) */}
          {!editShipping && !editDiscount && (() => {
            const effectiveDue = dueAmount !== undefined
              ? dueAmount
              : Math.max(0, displayTotal - paidAmount)
            const isFullPayment = effectiveDue === 0 && paidAmount > 0

            if (paidAmount > 0 || (dueAmount !== undefined && dueAmount < displayTotal)) {
              return (
                <div className='pt-2.5 mt-2 border-t border-dashed border-border/60 space-y-1.5'>
                  {paidAmount > 0 && (
                    <div className='flex justify-between items-center text-xs text-emerald-600 dark:text-emerald-400 font-medium px-1'>
                      <span>Paid Amount ({isFullPayment ? 'Full' : 'Advance'})</span>
                      <span>-৳{fmt(paidAmount)}</span>
                    </div>
                  )}
                  {!isFullPayment && (
                    <div className='flex justify-between items-center text-sm font-bold text-amber-600 dark:text-amber-500 bg-amber-500/10 dark:bg-amber-500/15 p-2 rounded-[4px] border border-amber-500/20'>
                      <span>Due on Delivery (COD)</span>
                      <span className='text-base font-extrabold'>
                        ৳{fmt(effectiveDue)}
                      </span>
                    </div>
                  )}
                </div>
              )
            }
            return null
          })()}
        </CardContent>
      </Card>
    </TooltipProvider>
  )
}
