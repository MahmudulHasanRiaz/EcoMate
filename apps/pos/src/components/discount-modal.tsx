import { useState, useEffect } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Percent, PercentCircle, X, Check } from 'lucide-react'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentDiscount: number
  currentType: 'flat' | 'percentage'
  onApply: (discount: number, type: 'flat' | 'percentage') => void
  /** Upper bound for flat discounts (cart subtotal) — mirrors the backend cap. */
  maxFlat?: number
  /**
   * A whole-cart discount (100% / flat = subtotal) makes the sale
   * free. Only admin/superadmin or an explicit apply_discounts grant
   * may do that — the backend enforces the same rule; this stops the
   * cashier building a cart that fails (or worse, succeeds) at pay.
   */
  canFullDiscount?: boolean
}

const QUICK_PERCENTAGES = [5, 10, 15, 20]
const QUICK_FLATS = [50, 100, 200, 500]
const MAX_PERCENT = 100

export function DiscountModal({ open, onOpenChange, currentDiscount, currentType, onApply, maxFlat, canFullDiscount = false }: Props) {
  const [amount, setAmount] = useState(String(currentDiscount))
  const [type, setType] = useState<'flat' | 'percentage'>(currentType)

  // Sync state when modal opens
  useEffect(() => {
    if (open) {
      setAmount(String(currentDiscount))
      setType(currentType)
    }
  }, [open, currentDiscount, currentType])

  const handleQuickSelect = (value: number) => {
    setAmount(String(value))
  }

  // Backend caps (mirrored so staff never fill a cart that fails at pay):
  // percentage ≤ 100, flat ≤ subtotal. Clamped on apply, not while typing.
  const cap = type === 'percentage' ? MAX_PERCENT : maxFlat
  const parsed = parseFloat(amount) || 0
  const capped = cap !== undefined ? Math.min(parsed, cap) : parsed
  const isCapped = capped < parsed
  const isFullDiscount =
    capped > 0 &&
    (type === 'percentage'
      ? capped >= MAX_PERCENT
      : maxFlat !== undefined && maxFlat > 0 && capped >= maxFlat)
  const fullDiscountBlocked = isFullDiscount && !canFullDiscount
  // Empty cart: a flat discount capped to ৳0 and closed as if applied
  // (silently dropped). Block it with a message instead; clearing an
  // existing discount (0) stays allowed.
  const emptyCartBlocked = maxFlat !== undefined && maxFlat <= 0 && parsed > 0

  const handleApply = () => {
    if (fullDiscountBlocked || emptyCartBlocked) return
    onApply(capped < 0 ? 0 : capped, type)
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-200" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-[calc(100vw-24px)] max-w-sm max-h-[calc(100dvh-24px)] overflow-y-auto -translate-x-1/2 -translate-y-1/2 rounded-md bg-white p-4 sm:p-6 shadow-2xl border border-slate-100 outline-none animate-in fade-in zoom-in-95 duration-200">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3 mb-4">
            <Dialog.Title className="text-base font-bold text-slate-800 flex items-center gap-2">
              <PercentCircle size={18} className="text-emerald-500" />
              <span>Order Discount</span>
            </Dialog.Title>
            <Dialog.Close className="rounded-lg p-1 text-slate-400 hover:bg-slate-50 hover:text-slate-600 transition cursor-pointer">
              <X size={16} />
            </Dialog.Close>
          </div>

          {/* Segmented control tabs */}
          <div className="mb-4 flex rounded-xl bg-slate-100 p-1">
            <button
              onClick={() => { setType('flat') }}
              className={`flex-1 rounded-lg py-2 text-xs font-bold transition-all cursor-pointer ${
                type === 'flat' 
                  ? 'bg-white text-slate-900 shadow-sm' 
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              ৳ Flat Cash
            </button>
            <button
              onClick={() => { setType('percentage') }}
              className={`flex-1 rounded-lg py-2 text-xs font-bold transition-all cursor-pointer ${
                type === 'percentage' 
                  ? 'bg-white text-slate-900 shadow-sm' 
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              % Percentage
            </button>
          </div>

          {/* Direct Input */}
          <div className="relative">
            <span className="absolute left-4 top-1/2 -translate-y-1/2 text-lg font-bold text-slate-400">
              {type === 'flat' ? '৳' : '%'}
            </span>
            <input
              className="w-full rounded-xl border border-slate-200 bg-slate-50/50 py-3 pl-9 pr-4 text-center text-2xl font-black text-slate-800 outline-none transition focus:border-emerald-500 focus:bg-white focus:ring-2 focus:ring-emerald-500/10"
              type="number"
              min="0"
              step={type === 'percentage' ? '1' : 'any'}
              placeholder="0"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              autoFocus
            />
          </div>
          {emptyCartBlocked && (
            <p className="mt-2 text-center text-[11px] font-bold text-rose-500" role="alert">
              Add an item before applying a discount.
            </p>
          )}
          {fullDiscountBlocked && (
            <p className="mt-2 text-center text-[11px] font-bold text-rose-500" role="alert">
              A full discount needs an admin or the Apply Discounts permission.
            </p>
          )}
          {isCapped && !fullDiscountBlocked && (
            <p className="mt-2 text-center text-[11px] font-bold text-orange-500">
              Capped at {type === 'percentage' ? `${MAX_PERCENT}%` : `৳${cap?.toLocaleString()}`} (backend limit)
            </p>
          )}

          {/* Quick Selection Chips */}
          <div className="mt-4">
            <span className="block text-[10px] font-black uppercase tracking-wider text-slate-400 mb-2">Quick Presets</span>
            <div className="flex gap-2">
              {(type === 'percentage' ? QUICK_PERCENTAGES : QUICK_FLATS).map((val) => (
                <button
                  key={val}
                  type="button"
                  onClick={() => handleQuickSelect(val)}
                  className={`flex-1 rounded-lg border py-2 text-xs font-bold transition cursor-pointer active:scale-95 ${
                    amount === val.toString()
                      ? 'bg-emerald-50 border-emerald-300 text-emerald-700'
                      : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {type === 'flat' ? '৳' : ''}{val}{type === 'percentage' ? '%' : ''}
                </button>
              ))}
            </div>
          </div>

          <div className="mt-6 flex gap-2">
            <Dialog.Close className="flex-1 rounded-xl bg-slate-100 py-3 text-xs font-bold text-slate-500 hover:bg-slate-200 transition cursor-pointer">
              Cancel
            </Dialog.Close>
            
            <button
              type="button"
              disabled={fullDiscountBlocked || emptyCartBlocked}
              onClick={() => { handleApply(); if (!fullDiscountBlocked && !emptyCartBlocked) onOpenChange(false) }}
              className="flex-1 rounded-xl bg-emerald-500 py-3 text-xs font-bold text-slate-950 hover:bg-emerald-400 shadow-md border border-emerald-400 transition cursor-pointer flex items-center justify-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Check size={14} />
              <span>Apply Discount</span>
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
