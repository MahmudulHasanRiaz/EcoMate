import { useEffect, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { RotateCcw, X, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { createReturn } from '../api/client'

export interface ReturnOrderItem {
  id: string
  productId?: string | null
  variantId?: string | null
  quantity: number
  manualName?: string | null
  skuSnapshot?: string | null
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  order: { id: string; displayId?: string; items: ReturnOrderItem[] } | null
  onDone?: () => void
}

/**
 * Refund/return entry for a session order, wired to the existing
 * tenant returns API (POST /returns). Shown only to roles that API
 * accepts (superadmin/admin/employee) — see CashierDashboard.
 */
export function ReturnDialog({ open, onOpenChange, order, onDone }: Props) {
  const [qty, setQty] = useState<Record<string, number>>({})
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (open && order) {
      setQty(Object.fromEntries(order.items.map((i) => [i.id, 0])))
      setReason('')
      setError('')
    }
  }, [open, order])

  if (!order) return null
  const selected = order.items.filter((i) => (qty[i.id] ?? 0) > 0 && i.productId)
  const isFull =
    selected.length === order.items.filter((i) => i.productId).length &&
    selected.every((i) => qty[i.id] >= i.quantity)

  const submit = async () => {
    if (!selected.length || busy) return
    setBusy(true)
    setError('')
    try {
      await createReturn({
        orderId: order.id,
        type: isFull ? 'FULL' : 'PARTIAL',
        items: selected.map((i) => ({
          productId: i.productId!,
          variantId: i.variantId || undefined,
          quantity: Math.min(qty[i.id], i.quantity),
        })),
        reason: reason.trim() || undefined,
        source: 'STAFF',
      })
      toast.success('Return created')
      onOpenChange(false)
      onDone?.()
    } catch (err: any) {
      setError(
        err?.response?.status === 403
          ? 'This account does not have permission to create returns.'
          : err?.response?.data?.message || 'Could not create the return. Retry.',
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-200" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-[60] w-[calc(100vw-24px)] max-w-md max-h-[calc(100dvh-24px)] overflow-y-auto -translate-x-1/2 -translate-y-1/2 rounded-md bg-white p-4 sm:p-6 shadow-2xl border border-slate-100 outline-none animate-in fade-in zoom-in-95 duration-200">
          <div className="flex items-center justify-between border-b border-slate-100 pb-3 mb-4">
            <Dialog.Title className="text-base font-bold text-slate-800 flex items-center gap-2">
              <RotateCcw size={18} className="text-emerald-500" />
              <span>Return</span>
              {order.displayId && <span className="text-xs font-semibold text-slate-400" data-no-translate>{order.displayId}</span>}
            </Dialog.Title>
            <Dialog.Close className="rounded p-1 text-slate-400 hover:bg-slate-50 hover:text-slate-600 transition cursor-pointer" aria-label="Close">
              <X size={16} />
            </Dialog.Close>
          </div>

          {error && (
            <p className="mb-3 rounded bg-rose-50 border border-rose-100 p-3 text-xs font-semibold text-rose-600" role="alert">{error}</p>
          )}

          <div className="space-y-2">
            {order.items.map((item) => (
              <div key={item.id} className="flex items-center gap-3 rounded border border-slate-100 bg-slate-50/60 p-2.5">
                <span className="min-w-0 flex-1 truncate text-xs font-bold text-slate-700" data-no-translate>
                  {item.manualName || item.skuSnapshot || item.productId || 'Item'}
                </span>
                <span className="text-[11px] font-semibold text-slate-400">× {item.quantity}</span>
                <input
                  type="number" min="0" max={item.quantity} step="1"
                  aria-label="Return quantity"
                  disabled={!item.productId}
                  className="w-16 rounded border border-slate-200 bg-white px-2 py-1.5 text-center text-xs font-bold outline-none focus:border-emerald-500 disabled:opacity-40"
                  value={qty[item.id] ?? 0}
                  onChange={(e) =>
                    setQty((q) => ({
                      ...q,
                      [item.id]: Math.max(0, Math.min(item.quantity, Math.floor(Number(e.target.value) || 0))),
                    }))
                  }
                />
              </div>
            ))}
          </div>

          <input
            className="mt-3 w-full rounded border border-slate-200 px-3 py-2.5 text-xs font-medium outline-none focus:border-emerald-500"
            placeholder="Reason (optional)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />

          <div className="mt-5 flex gap-2">
            <Dialog.Close className="flex-1 rounded bg-slate-100 py-3 text-xs font-bold text-slate-500 hover:bg-slate-200 transition cursor-pointer">
              Cancel
            </Dialog.Close>
            <button
              type="button"
              disabled={busy || selected.length === 0}
              onClick={submit}
              className="flex flex-1 items-center justify-center gap-1.5 rounded bg-emerald-500 py-3 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              {busy ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />}
              Create return
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
