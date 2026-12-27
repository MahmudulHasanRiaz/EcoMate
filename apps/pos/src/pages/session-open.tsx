import { useEffect, useState, FormEvent } from 'react'
import { openSession, getActiveSession, closeSession } from '../api/client'
import { useSessionStore } from '../stores/session-store'
import { ArrowLeft, Loader2, Landmark, AlertTriangle } from 'lucide-react'
import { fromPaisa, parseMoneyInput, formatTakaAmount } from '../lib/money'
import { isStaleSession, sessionAgeLabel, cashierDisplayName } from '../lib/pos-contract'

interface Props { onOpened: () => void }

const QUICK_DENOMINATIONS = [0, 500, 1000, 2000, 5000]

export function SessionOpenPage({ onOpened }: Props) {
  const [openingBalance, setOpeningBalance] = useState('')
  const [closingBalance, setClosingBalance] = useState('')
  const [loading, setLoading] = useState(false)
  const [checking, setChecking] = useState(true)
  const [error, setError] = useState('')
  // An existing open session for this cashier+showroom. Fresh (same
  // Dhaka day, within a shift) resumes straight away; stale NEVER
  // resumes silently — the cashier must explicitly resume it or
  // close it and start a new drawer.
  const [staleSession, setStaleSession] = useState<any | null>(null)
  const { showroomId, showroomName, identityName, setSession, clearSession } = useSessionStore()

  const adopt = (session: any, explicitResume = false) => {
    setSession({
      id: session.id,
      showroomId: session.showroomId,
      showroomName: session.showroom?.name || showroomName || '',
      cashierName: cashierDisplayName(session.cashierName, identityName),
      openedAt: session.openedAt || session.createdAt,
      explicitResume,
    })
    localStorage.setItem('pos_session_id', session.id)
    onOpened()
  }

  useEffect(() => {
    let alive = true
    if (!showroomId) { setChecking(false); return }
    getActiveSession(showroomId)
      .then((res) => {
        if (!alive) return
        const existing = res.data
        if (existing?.id) {
          if (isStaleSession(existing.openedAt || existing.createdAt)) {
            setStaleSession(existing)
          } else {
            adopt(existing)
            return
          }
        }
        setChecking(false)
      })
      .catch(() => { if (alive) setChecking(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showroomId])

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const openingPaisa = parseMoneyInput(openingBalance)
    if (openingPaisa === null) {
      setError('Enter the opening drawer balance (0 if the drawer is empty).')
      return
    }
    setLoading(true)
    setError('')
    try {
      const res = await openSession(showroomId!, fromPaisa(openingPaisa))
      adopt(res.data)
    } catch (err: any) {
      setError(err.response?.data?.message || 'Failed to open session')
    } finally {
      setLoading(false)
    }
  }

  const handleCloseStale = async () => {
    const closingPaisa = parseMoneyInput(closingBalance)
    if (closingPaisa === null) {
      setError('Enter the closing drawer balance (0 if the drawer is empty).')
      return
    }
    setLoading(true)
    setError('')
    try {
      await closeSession(staleSession.id, fromPaisa(closingPaisa), 'Closed from POS: stale session')
      setStaleSession(null)
      setClosingBalance('')
    } catch (err: any) {
      setError(err.response?.data?.message || 'Failed to close session')
    } finally {
      setLoading(false)
    }
  }

  if (checking) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-slate-950 text-slate-400">
        <Loader2 className="h-8 w-8 animate-spin text-emerald-400" />
      </div>
    )
  }

  return (
    <div className="relative flex min-h-dvh items-center justify-center overflow-y-auto bg-slate-950 p-4 sm:p-6">
      <div className="absolute -left-20 -top-20 h-96 w-96 rounded-full bg-emerald-500/5 blur-[120px]" />
      <div className="absolute -bottom-20 -right-20 h-96 w-96 rounded-full bg-teal-500/5 blur-[120px]" />

      <form
        onSubmit={handleSubmit}
        className="glass-dark relative z-10 w-full max-w-md rounded-md p-5 sm:p-8 text-white shadow-2xl"
      >
        <button
          type="button"
          onClick={() => clearSession()}
          aria-label="Back"
          className="absolute left-6 top-6 flex h-8 w-8 items-center justify-center rounded bg-slate-900 border border-slate-800 text-slate-400 hover:text-slate-100 transition cursor-pointer"
        >
          <ArrowLeft size={16} />
        </button>

        <div className="mb-8 flex flex-col items-center mt-4">
          <div className="flex h-14 w-14 items-center justify-center rounded bg-emerald-500/20 text-emerald-400 ring-1 ring-emerald-500/30">
            <Landmark size={26} />
          </div>
          <h1 className="mt-4 text-2xl font-bold tracking-tight text-slate-100">
            {staleSession ? 'Previous session still open' : 'Open Session'}
          </h1>
          <p className="mt-1.5 text-sm text-slate-400 text-center" data-no-translate>{showroomName}</p>
        </div>

        {error && (
          <div className="mb-6 rounded bg-rose-500/10 border border-rose-500/20 p-4 text-sm text-rose-400" role="alert">
            {error}
          </div>
        )}

        {staleSession ? (
          <div className="space-y-4">
            <div className="flex gap-3 rounded bg-amber-500/10 border border-amber-500/25 p-4 text-sm text-amber-300" role="alert">
              <AlertTriangle size={18} className="shrink-0" />
              <div>
                <p className="font-bold">
                  Open for {sessionAgeLabel(staleSession.openedAt || staleSession.createdAt)}
                </p>
                <p className="mt-0.5 text-xs text-amber-200/80">
                  Opened {new Date(staleSession.openedAt || staleSession.createdAt).toLocaleString('en-BD', { timeZone: 'Asia/Dhaka' })}
                  {' · '}Opening {formatTakaAmount(Number(staleSession.openingBalance) || 0)}
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={loading}
              onClick={() => adopt(staleSession, true)}
              className="flex w-full items-center justify-center rounded bg-emerald-500 py-3.5 text-sm font-bold text-slate-950 transition hover:bg-emerald-400 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
            >
              Resume this session
            </button>

            <div className="flex items-center gap-3 text-[11px] font-bold uppercase tracking-wider text-slate-500">
              <span className="h-px flex-1 bg-slate-800" />or close it<span className="h-px flex-1 bg-slate-800" />
            </div>

            <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider">
              Closing Drawer Cash Balance (৳)
              <input
                className="mt-2 w-full rounded border border-slate-800 bg-slate-900/50 py-3 px-4 text-xl font-bold text-slate-100 outline-none transition focus:border-orange-500 focus:ring-2 focus:ring-orange-500/20"
                type="number" min="0" step="any"
                placeholder="Count the drawer, then type the amount"
                value={closingBalance}
                onChange={(e) => setClosingBalance(e.target.value)}
              />
            </label>
            <button
              type="button"
              disabled={loading || parseMoneyInput(closingBalance) === null}
              onClick={handleCloseStale}
              className="flex w-full items-center justify-center gap-2 rounded bg-orange-500 py-3.5 text-sm font-bold text-slate-950 transition hover:bg-orange-400 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Close old session &amp; start new
            </button>
          </div>
        ) : (
          <>
            <div className="space-y-6">
              <div>
                <label className="block text-xs font-semibold text-slate-300 uppercase tracking-wider mb-3.5">
                  Opening Cash Drawer Balance (৳)
                </label>
                <div className="relative">
                  <span className="absolute left-4 top-1/2 -translate-y-1/2 text-2xl font-bold text-slate-500">৳</span>
                  <input
                    className="w-full rounded border border-slate-800 bg-slate-900/50 py-4 pl-9 pr-4 text-3xl font-extrabold text-slate-100 outline-none transition focus:border-emerald-500 focus:bg-slate-900 focus:ring-2 focus:ring-emerald-500/20"
                    type="number" min="0" step="any"
                    placeholder="Count the drawer, then type the amount"
                    value={openingBalance}
                    onChange={(e) => setOpeningBalance(e.target.value)}
                    required autoFocus
                  />
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {QUICK_DENOMINATIONS.map((val) => (
                  <button
                    key={val} type="button"
                    onClick={() => setOpeningBalance(val.toString())}
                    className={`rounded px-4 py-2.5 text-xs font-bold transition border cursor-pointer active:scale-95 ${
                      openingBalance === val.toString()
                        ? 'bg-emerald-500 border-emerald-500 text-slate-950'
                        : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-700 hover:bg-slate-800'
                    }`}
                  >
                    ৳{val.toLocaleString()}
                  </button>
                ))}
              </div>
            </div>
            <button
              type="submit"
              disabled={loading || parseMoneyInput(openingBalance) === null}
              className="mt-8 flex w-full items-center justify-center gap-2 rounded bg-emerald-500 py-3.5 text-sm font-bold text-slate-950 transition hover:bg-emerald-400 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
            >
              {loading ? (
                <><Loader2 className="h-4 w-4 animate-spin" /><span>Opening drawer...</span></>
              ) : (
                <span>Start Business Session</span>
              )}
            </button>
          </>
        )}
      </form>
    </div>
  )
}
