import { useEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useCartStore } from '../stores/cart-store'
import { useSessionStore } from '../stores/session-store'
import { createPosOrder, getPaymentGateways } from '../api/client'
import { buildPosReceipt } from '../api/client'
import { ReceiptData } from '../lib/receipt'
import { toast } from 'sonner'
import { formatTaka, fromPaisa, parseMoneyInput } from '../lib/money'
import { CreditCard, X, Plus, Trash2, CheckCircle2, AlertCircle, ChevronDown, Loader2, Banknote, Smartphone, Building2 } from 'lucide-react'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSuccess: (receipt: ReceiptData) => void
}

interface Gateway {
  id: string
  code: string
  name: string
  type: string
  paymentOptionType: string
}

const GATEWAY_ICONS: Record<string, React.ReactNode> = {
  cash: <Banknote size={13} />,
  bkash: <Smartphone size={13} />,
  nagad: <Smartphone size={13} />,
  rocket: <Smartphone size={13} />,
  upay: <Smartphone size={13} />,
  cellfin: <Smartphone size={13} />,
  card: <CreditCard size={13} />,
  bkash_pgw: <Smartphone size={13} />,
  bank_transfer: <Building2 size={13} />,
}

export function PaymentModal({ open, onOpenChange, onSuccess }: Props) {
  const { items, orderDiscount, orderDiscountType, customerId, guestName, guestPhone, salesChannel, deliveryMethod, notes, clearCart, totalPaisa } = useCartStore()
  const { showroomName, cashierName } = useSessionStore()
  // Integer paisa end-to-end: splits must match the total EXACTLY.
  const cartTotalPaisa = totalPaisa()
  const cartTotal = fromPaisa(cartTotalPaisa)

  const [gateways, setGateways] = useState<Gateway[]>([])
  const [gatewaysLoading, setGatewaysLoading] = useState(true)
  const [gatewaysError, setGatewaysError] = useState(false)
  const [gatewaysReload, setGatewaysReload] = useState(0)
  const [splits, setSplits] = useState<{ method: string; amount: string }[]>([
    { method: 'CASH', amount: cartTotal.toFixed(2) },
  ])
  const [loading, setLoading] = useState(false)
  // Stable idempotency key per modal open: retries of the same submit reuse
  // it (server dedupes), so a timeout-retry can never create a duplicate
  // order. A fresh open mints a fresh key (cart can't change mid-open).
  const keyRef = useRef('')
  useEffect(() => {
    if (open) {
      keyRef.current = typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`
    }
  }, [open])

  // Fetch enabled payment gateways from settings
  useEffect(() => {
    if (!open) return
    setGatewaysLoading(true)
    setGatewaysError(false)
    getPaymentGateways()
      .then((res) => {
        const data: Gateway[] = res.data || []
        setGateways(data)
        // Reset splits to use first available gateway
        if (data.length > 0) {
          setSplits([{ method: data[0].code, amount: cartTotal.toFixed(2) }])
        }
      })
      .catch(() => {
        // Never invent a Cash gateway: cash may be disabled in settings.
        // Show the failure and block checkout until a retry succeeds.
        setGateways([])
        setGatewaysError(true)
      })
      .finally(() => setGatewaysLoading(false))
  }, [open, gatewaysReload]) // Re-fetch whenever modal opens / retry

  const handleOpenChange = (open: boolean) => {
    if (open && gateways.length > 0) {
      setSplits([{ method: gateways[0].code, amount: cartTotal.toFixed(2) }])
    } else if (open) {
      setSplits([{ method: 'CASH', amount: cartTotal.toFixed(2) }])
    }
    onOpenChange(open)
  }

  const addSplit = () => {
    const nextMethod = gateways.length > 1 ? gateways[1].code : (gateways[0]?.code || 'CASH')
    setSplits([...splits, { method: nextMethod, amount: '0' }])
  }

  const updateSplit = (i: number, field: 'method' | 'amount', value: string) => {
    const next = [...splits]
    next[i] = { ...next[i], [field]: value }
    setSplits(next)
  }

  const removeSplit = (i: number) => setSplits(splits.filter((_, idx) => idx !== i))

  const splitPaisa = splits.map((sp) => parseMoneyInput(sp.amount))
  const splitTotalPaisa = splitPaisa.reduce<number>((s, v) => s + (v ?? 0), 0)
  const differencePaisa = cartTotalPaisa - splitTotalPaisa
  // A zero total (authorized full discount) settles with no payment
  // rows; otherwise every split must be a positive exact amount.
  const isValid =
    differencePaisa === 0 &&
    (cartTotalPaisa === 0
      ? splitPaisa.every((v) => v === null || v === 0)
      : splitPaisa.every((v) => v !== null && v > 0))

  const handleQuickCash = (amount: number) => {
    if (splits.length > 0) {
      updateSplit(0, 'amount', amount.toFixed(2))
    }
  }

  const handlePay = async () => {
    if (!isValid) return
    setLoading(true)
    const idempotencyKey = keyRef.current || crypto.randomUUID()
    try {
      const res = await createPosOrder({
        items: items.map((i) => ({
          productId: i.productId,
          variantId: i.variantId,
          quantity: i.quantity,
          price: i.price,
        })),
        payments:
          cartTotalPaisa === 0
            ? []
            : splits.map((sp, i) => ({
                method: sp.method,
                amount: fromPaisa(splitPaisa[i] ?? 0),
              })),
        discount: orderDiscount || undefined,
        discountType: orderDiscountType,
        customerId: customerId || undefined,
        guestName: guestName || undefined,
        guestPhone: guestPhone || undefined,
        salesChannel,
        deliveryMethod,
        notes: notes || undefined,
      }, idempotencyKey)
      // Build a thermal receipt BEFORE clearing the cart — the API response
      // items carry only ids, while the product names live in the cart store.
      // The receipt modal opens once payment settlement succeeds.
      const receipt = await buildPosReceipt(res.data, {
        showroomName: showroomName || undefined,
        cashierName: cashierName || undefined,
        cartItems: items,
      })
      // No separate "thank you" popup: the thermal receipt modal that follows
      // is the single post-payment confirmation screen (it ends with a
      // "Thank you!" footer and a Print Receipt button).
      clearCart()
      onSuccess(receipt)
      onOpenChange(false)
    } catch (err: any) {
      toast.error(err.response?.data?.message || 'Payment failed')
    } finally {
      setLoading(false)
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-200" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-[calc(100vw-24px)] max-w-lg max-h-[calc(100dvh-24px)] overflow-y-auto -translate-x-1/2 -translate-y-1/2 rounded-2xl bg-white p-4 sm:p-6 shadow-2xl border border-slate-100 outline-none animate-in fade-in zoom-in-95 duration-200">
          
          {/* Header */}
          <div className="flex items-center justify-between border-b border-slate-100 pb-3.5 mb-4">
            <Dialog.Title className="text-base font-bold text-slate-800 flex items-center gap-2">
              <CreditCard size={18} className="text-emerald-500" />
              <span>Checkout Settlement</span>
            </Dialog.Title>
            <Dialog.Close className="rounded-lg p-1 text-slate-400 hover:bg-slate-50 hover:text-slate-600 transition cursor-pointer">
              <X size={16} />
            </Dialog.Close>
          </div>

          {/* Amount Display */}
          <div className="rounded-2xl bg-slate-50 border border-slate-100 p-4 mb-5 text-center">
            <span className="block text-[10px] font-black uppercase tracking-wider text-slate-400 mb-1">Payable Total</span>
            <p className="text-3xl font-black text-slate-900">৳{cartTotal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
          </div>

          {/* Quick Cash Presets */}
          <div className="mb-5">
            <span className="block text-[10px] font-black uppercase tracking-wider text-slate-400 mb-2">Quick Cash Presets</span>
            <div className="flex gap-2">
              {[500, 1000, 2000, 5000].map((amt) => (
                <button
                  key={amt}
                  type="button"
                  onClick={() => handleQuickCash(amt)}
                  className="min-h-11 flex-1 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 py-2.5 active:scale-95 transition cursor-pointer"
                >
                  ৳{amt.toLocaleString()}
                </button>
              ))}
            </div>
          </div>

          {/* Split Payments List */}
          <div className="space-y-3 mb-5 max-h-[30vh] overflow-y-auto pr-1">
            <span className="block text-[10px] font-black uppercase tracking-wider text-slate-400">Payment Breakdown</span>
            
            {gatewaysError ? (
              <div className="flex flex-col items-center gap-2 py-4 text-center">
                <span className="text-xs font-semibold text-rose-600">Could not load payment methods. Check the connection and retry.</span>
                <button type="button" onClick={() => setGatewaysReload((k) => k + 1)} className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-700 cursor-pointer">Retry</button>
              </div>
            ) : gatewaysLoading ? (
              <div className="flex items-center justify-center gap-2 py-4 text-slate-400 text-xs">
                <Loader2 size={14} className="animate-spin" />
                <span>Loading payment methods...</span>
              </div>
            ) : (
              splits.map((sp, i) => (
                <div key={i} className="flex gap-2.5 items-center">
                  {/* Method selector with gateway icons */}
                  <div className="relative w-32 shrink-0 sm:w-40">
                    <select
                      className="w-full appearance-none rounded-xl border border-slate-200 bg-white py-2.5 pl-3.5 pr-8 text-xs font-bold text-slate-700 outline-none transition focus:border-emerald-500 cursor-pointer"
                      value={sp.method}
                      onChange={(e) => updateSplit(i, 'method', e.target.value)}
                    >
                      {gateways.map((gw) => (
                        <option key={gw.code} value={gw.code}>{gw.name}</option>
                      ))}
                    </select>
                    <div className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none hidden">
                      {GATEWAY_ICONS[sp.method] || <CreditCard size={13} />}
                    </div>
                    <ChevronDown size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                  </div>

                  {/* Amount Input */}
                  <input
                    className="min-w-0 flex-1 rounded-xl border border-slate-200 py-2 pl-3 pr-3.5 text-right text-base font-extrabold text-slate-800 outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/10"
                    type="number"
                    min="0"
                    step="any"
                    value={sp.amount}
                    onChange={(e) => updateSplit(i, 'amount', e.target.value)}
                  />

                  {splits.length > 1 && (
                    <button 
                      onClick={() => removeSplit(i)} 
                      className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 transition shrink-0 cursor-pointer"
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
              ))
            )}

            <div className="flex items-center justify-between mt-2.5">
              <button 
                onClick={addSplit} 
                disabled={gatewaysLoading || gatewaysError || gateways.length === 0}
                className="text-xs font-bold text-emerald-600 hover:text-emerald-700 flex items-center gap-1 cursor-pointer disabled:opacity-40"
              >
                <Plus size={14} />
                <span>Add split payment</span>
              </button>

              {/* Status Verification Bar */}
              {differencePaisa !== 0 ? (
                <div className="flex items-center gap-1 text-[11px] font-bold text-orange-500">
                  <AlertCircle size={12} />
                  <span>Remaining: ৳{formatTaka(differencePaisa)}</span>
                </div>
              ) : (
                <div className="flex items-center gap-1 text-[11px] font-bold text-emerald-600">
                  <CheckCircle2 size={12} />
                  <span>Settlement matches total</span>
                </div>
              )}
            </div>
          </div>

          {/* Dialog Action Buttons */}
          <div className="mt-6 flex gap-2">
            <Dialog.Close className="flex-1 rounded-xl bg-slate-100 py-3.5 text-xs font-bold text-slate-500 hover:bg-slate-200 transition cursor-pointer">
              Cancel
            </Dialog.Close>
            
            <button
              onClick={handlePay}
              disabled={!isValid || loading || gatewaysLoading || gatewaysError || gateways.length === 0}
              className="flex-1 rounded-xl bg-emerald-500 py-3.5 text-xs font-extrabold text-slate-950 hover:bg-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed shadow-md border border-emerald-400 transition cursor-pointer flex items-center justify-center gap-1.5"
            >
              {loading ? (
                <><Loader2 size={14} className="animate-spin" /><span>Settling...</span></>
              ) : (
                <span>Complete Checkout</span>
              )}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
