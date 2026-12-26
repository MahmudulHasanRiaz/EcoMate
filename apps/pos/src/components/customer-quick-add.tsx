import { useState } from 'react'
import { findCustomerByPhone, quickCreateCustomer } from '../api/client'
import { normalizePhone, isValidBdPhone } from '../lib/phone'
import { normaliseCustomer, customerDisplayName } from '../lib/pos-contract'
import { useCartStore } from '../stores/cart-store'
import { toast } from 'sonner'
import { User, Plus, X, Search, Check } from 'lucide-react'

export function CustomerQuickAdd() {
  const { guestPhone, guestName, setCustomer, customerId } = useCartStore()
  const [phone, setPhone] = useState(guestPhone)
  const [name, setName] = useState(guestName)
  const [showForm, setShowForm] = useState(false)
  const [loading, setLoading] = useState(false)
  const [touched, setTouched] = useState(false)
  // Existing-customer search result: found → assign in one tap;
  // not found → name field + create. Never create before searching.
  const [found, setFound] = useState<any | null>(null)
  const [searched, setSearched] = useState(false)

  const phoneValid = isValidBdPhone(phone)
  const showPhoneError = touched && phone.length > 0 && !phoneValid

  const assign = (c: any, fallbackPhone: string) => {
    setCustomer(c.id, customerDisplayName(c) || name, c.phoneNumber || fallbackPhone)
    setShowForm(false)
    setFound(null)
    setSearched(false)
  }

  const handleSearch = async () => {
    setTouched(true)
    const normalized = normalizePhone(phone)
    if (!normalized || !phoneValid) return
    setLoading(true)
    try {
      const res = await findCustomerByPhone(normalized)
      const existing = normaliseCustomer(res.data)
      setSearched(true)
      setFound(existing)
      if (existing) setName(customerDisplayName(existing))
    } catch {
      toast.error('Could not search customers — check connection and try again')
    } finally {
      setLoading(false)
    }
  }

  const handleCreate = async () => {
    const normalized = normalizePhone(phone)
    if (!normalized || !phoneValid) { setTouched(true); return }
    setLoading(true)
    try {
      const created = await quickCreateCustomer(normalized, name || undefined)
      const d = normaliseCustomer(created.data) ?? created.data
      if (!d?.id) throw new Error('no customer')
      assign(d, normalized)
    } catch {
      toast.error('Could not assign customer — check connection and try again')
    } finally {
      setLoading(false)
    }
  }

  if (customerId) {
    return (
      <div className="flex items-center justify-between rounded bg-emerald-50 border border-emerald-100 p-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <div className="flex h-7 w-7 items-center justify-center rounded bg-emerald-100 text-emerald-600 shrink-0">
            <User size={14} />
          </div>
          <div className="min-w-0">
            <p className="truncate text-xs font-bold text-slate-800" data-no-translate>{guestName || 'Anonymous Customer'}</p>
            <p className="text-[10px] text-slate-400 font-semibold">{guestPhone}</p>
          </div>
        </div>
        <button
          onClick={() => { setCustomer(null, '', ''); setPhone(''); setName('') }}
          aria-label="Remove customer"
          className="rounded p-1 text-slate-400 hover:bg-emerald-100 hover:text-rose-600 transition shrink-0 cursor-pointer"
        >
          <X size={14} />
        </button>
      </div>
    )
  }

  if (!showForm) {
    return (
      <button
        onClick={() => setShowForm(true)}
        className="flex w-full items-center justify-center gap-1.5 rounded border border-dashed border-slate-200 py-2.5 text-xs font-semibold text-slate-500 hover:border-emerald-500/40 hover:text-emerald-600 hover:bg-slate-50 transition cursor-pointer"
      >
        <Plus size={14} />
        <span>Assign Customer</span>
      </button>
    )
  }

  return (
    <div className="rounded border border-slate-200 bg-white p-3 space-y-2.5 shadow-sm animate-in fade-in slide-in-from-top-1 duration-150">
      <div className="flex items-center justify-between border-b border-slate-100 pb-1.5">
        <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">Assign Customer</span>
        <button
          onClick={() => setShowForm(false)}
          aria-label="Close"
          className="rounded p-0.5 text-slate-400 hover:bg-slate-100 cursor-pointer"
        >
          <X size={12} />
        </button>
      </div>

      <div className="flex gap-2">
        <input
          className={`min-w-0 flex-1 rounded border px-2.5 py-1.5 text-xs font-medium outline-none transition focus:ring-2 ${
            showPhoneError
              ? 'border-rose-300 focus:border-rose-500 focus:ring-rose-500/10'
              : 'border-slate-200 focus:border-emerald-500 focus:ring-emerald-500/10'
          }`}
          placeholder="Phone No"
          inputMode="tel"
          autoComplete="tel"
          aria-invalid={showPhoneError}
          value={phone}
          onChange={(e) => { setPhone(e.target.value); setSearched(false); setFound(null) }}
          onBlur={() => setTouched(true)}
          onKeyDown={(e) => { if (e.key === 'Enter') handleSearch() }}
          autoFocus
        />
        <button
          onClick={handleSearch}
          disabled={loading || !phoneValid}
          aria-label="Search customer"
          title="Search customer"
          className="flex items-center justify-center rounded bg-slate-900 border border-slate-800 px-3 text-white hover:bg-slate-800 active:scale-95 disabled:opacity-40 cursor-pointer transition"
        >
          {loading ? '...' : <Search size={14} />}
        </button>
      </div>
      {showPhoneError && (
        <p className="text-[11px] font-semibold text-rose-500" role="alert">
          Enter a valid BD phone number
        </p>
      )}

      {searched && found && (
        <button
          onClick={() => assign(found, normalizePhone(phone) || phone)}
          className="flex w-full items-center gap-2 rounded border border-emerald-200 bg-emerald-50 p-2.5 text-left hover:bg-emerald-100/70 transition cursor-pointer"
        >
          <Check size={14} className="shrink-0 text-emerald-600" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-bold text-slate-800" data-no-translate>
              {customerDisplayName(found) || 'Customer'}
            </span>
            <span className="block text-[10px] font-semibold text-slate-400">{found.phoneNumber}</span>
          </span>
          <span className="text-[11px] font-bold text-emerald-700">Assign</span>
        </button>
      )}

      {searched && !found && (
        <div className="flex gap-2">
          <input
            className="min-w-0 flex-1 rounded border border-slate-200 px-2.5 py-1.5 text-xs font-medium outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/10"
            placeholder="Customer Name (optional)"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') handleCreate() }}
          />
          <button
            onClick={handleCreate}
            disabled={loading}
            className="flex items-center gap-1 rounded bg-emerald-500 px-3 text-xs font-bold text-slate-950 hover:bg-emerald-400 active:scale-95 disabled:opacity-40 cursor-pointer transition"
          >
            <Plus size={14} /> Add
          </button>
        </div>
      )}
    </div>
  )
}
