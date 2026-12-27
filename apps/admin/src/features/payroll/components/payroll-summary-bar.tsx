import { formatMoney } from '@/lib/format'
import type { PayslipListSummary } from '../api'

function Stat({
  label,
  value,
  amount,
  variant,
}: {
  label: string
  value: React.ReactNode
  amount?: number
  variant?: 'rose' | 'emerald'
}) {
  // Zero is neutral — a red/green ৳0 reads as an error/success that
  // has not happened (cycle-8 payroll).
  const tone =
    amount === 0
      ? 'text-muted-foreground'
      : variant === 'rose'
        ? 'text-destructive'
        : variant === 'emerald'
          ? 'text-emerald-600 dark:text-emerald-400'
          : ''
  return (
    <div className='rounded-[4px] border bg-card p-3'>
      <p className='text-xs text-muted-foreground'>{label}</p>
      <p className={`mt-1 text-lg font-semibold tabular-nums ${tone}`}>{value}</p>
    </div>
  )
}

export function PayrollSummaryBar({
  summary,
  employeeCount,
}: {
  summary?: PayslipListSummary | null
  /** Headcount from the employees list — the same source HR overview
   *  totals, not the distinct-payslip count (0 before any payslip).
   *  Undefined = employees not loaded yet: show '—', never the
   *  payslip-derived count, which read as "0 employees" beside a
   *  4-person employee list. */
  employeeCount?: number
}) {
  if (!summary) return null
  const money = (n: number) => formatMoney(n ?? 0)
  return (
    <div className='grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-7'>
      <Stat label='Employees' value={employeeCount ?? '—'} />
      <Stat label='Gross Earnings' value={money(summary.totalEarnings)} amount={summary.totalEarnings} />
      <Stat label='Commission' value={money(summary.totalCommission)} amount={summary.totalCommission} />
      <Stat label='Deductions' value={money(summary.totalDeductions)} amount={summary.totalDeductions} variant='rose' />
      <Stat label='Net Pay' value={money(summary.netPay)} amount={summary.netPay} />
      <Stat label='Paid' value={money(summary.totalPaid)} amount={summary.totalPaid} variant='emerald' />
      <Stat label='Outstanding' value={money(summary.outstanding)} amount={summary.outstanding} />
    </div>
  )
}
