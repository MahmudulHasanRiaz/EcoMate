import { useState } from 'react'
import { X, AlertTriangle, Check } from 'lucide-react'
import { EcoMateLoader } from '@/assets/ecomate-loader'
import type { HoldFormData } from './types'

const HOLD_REASONS = [
  'Product Missing',
  'Stock Issue',
  'Damaged Product',
  'Waiting for Approval',
  'Customer Request',
  'Other',
]

interface Props {
  orderId: string
  onClose: () => void
  onSubmit: (data: HoldFormData) => void
  isSubmitting: boolean
}

export function HoldModal({ orderId, onClose, onSubmit, isSubmitting }: Props) {
  const [reason, setReason] = useState('')
  const [notes, setNotes] = useState('')

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!reason) return
    onSubmit({ reason, notes: notes || undefined })
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto p-3 bg-black/60 backdrop-blur-xs" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-[4px] border bg-white p-4 shadow-2xl dark:bg-zinc-900 dark:border-zinc-800 transition-all"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between border-b pb-2.5 dark:border-zinc-800">
          <div className="flex items-center gap-2 text-warning">
            <AlertTriangle className="h-5 w-5" />
            <h2 className="text-base font-bold">Put Order on Hold</h2>
          </div>
          <button onClick={onClose} className="rounded-full p-2 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors">
            <X className="h-5 w-5 text-zinc-500" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="space-y-2">
            <p className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">Select Reason <span className="text-danger">*</span></p>
            <div className="grid grid-cols-2 gap-2">
              {HOLD_REASONS.map((r) => {
                const isSelected = reason === r;
                return (
                  <button
                    key={r}
                    type="button"
                    onClick={() => setReason(r)}
                    className={`flex min-w-0 items-center justify-between gap-1 rounded border-2 p-2.5 text-start text-[13px] font-medium transition-all cursor-pointer sm:text-sm
                      ${isSelected 
                        ? 'border-warning bg-warning-soft text-warning' 
                        : 'border-zinc-200 hover:border-zinc-300 bg-zinc-50/50 text-zinc-700 dark:border-zinc-800 dark:bg-zinc-950/30 dark:text-zinc-300 dark:hover:border-zinc-700'
                      }`}
                  >
                    <span className="min-w-0 truncate">{r}</span>
                    {isSelected && <Check className="h-4 w-4 text-warning shrink-0" />}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">Notes (optional)</label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="w-full rounded border border-zinc-200 dark:border-zinc-800 p-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500 bg-transparent text-zinc-900 dark:text-zinc-100 placeholder-zinc-400 dark:placeholder-zinc-500"
              rows={3}
              placeholder="Provide context or details about the issue..."
            />
          </div>

          <div className="flex gap-2 border-t pt-3 dark:border-zinc-800">
            <button
              type="button"
              onClick={onClose}
              className="h-10 flex-1 rounded border border-zinc-300 dark:border-zinc-700 text-sm font-semibold text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!reason || isSubmitting}
              className="flex h-10 flex-1 items-center justify-center gap-1.5 rounded bg-warning text-sm font-semibold text-white hover:opacity-90 active:opacity-80 transition-all duration-200 disabled:opacity-50 cursor-pointer"
            >
              {isSubmitting ? (
                <EcoMateLoader size="sm" className="text-white dark:text-white" />
              ) : (
                'Confirm Hold'
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
