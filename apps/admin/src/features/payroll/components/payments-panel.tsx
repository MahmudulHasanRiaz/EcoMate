import { useState } from 'react'
import { RotateCcw, Ban } from 'lucide-react'

import { EcoMateLoader } from '@/assets/ecomate-loader'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from '@/components/ui/table'
import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { formatDhakaDate } from '@/lib/dhaka-time'
import { PaymentGatewayAccountSelect } from '@/features/payments/components/payment-gateway-account-select'
import { PAYSLIP_STATUS_BADGE } from './payslip-status-badge'
import {
  usePayslipsQuery,
  usePaymentsQuery,
  useCreatePaymentMutation,
  useVoidPaymentMutation,
} from '../hooks'
import type { PayslipResponse, PayrollPayment } from '../api'

function formatMoney(n?: number | null) {
  return `${Number(n ?? 0).toLocaleString()} ৳`
}

export function PaymentsPanel({ employeeId }: { employeeId: string }) {
  const { data, isLoading, isError, refetch } = usePayslipsQuery({ employeeId })
  const [selectedPayslipId, setSelectedPayslipId] = useState<string | null>(null)

  const rows: PayslipResponse[] = Array.isArray(data?.data) ? data.data : []
  const selected = rows.find((r) => r.id === selectedPayslipId) ?? null

  return (
    <Card>
      <CardHeader>
        <CardTitle>Payments</CardTitle>
        <CardDescription>
          Select an approved payslip to record or review payments.
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-4'>
        {isLoading ? (
          <div className='flex justify-center py-8'>
            <EcoMateLoader size="md" />
          </div>
        ) : isError ? (
          <div className='flex flex-col items-center gap-3 py-10 text-center'>
            <p className='text-sm text-muted-foreground'>Could not load payslips.</p>
            <Button variant='outline' size='sm' onClick={() => refetch()}>
              <RotateCcw className='h-4 w-4 mr-1' /> Retry
            </Button>
          </div>
        ) : rows.length === 0 ? (
          <div className='py-8 text-center text-sm text-muted-foreground'>
            No payslips yet. Generate one from the Payroll tab.
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Period</TableHead>
                <TableHead>Range</TableHead>
                <TableHead className='text-right'>Net Pay</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => {
                const badge = PAYSLIP_STATUS_BADGE[row.status]
                const active = row.id === selectedPayslipId
                return (
                  <TableRow
                    key={row.id}
                    onClick={() => setSelectedPayslipId(row.id)}
                    className={active ? 'cursor-pointer bg-muted/50' : 'cursor-pointer'}
                  >
                    <TableCell className='font-medium'>{row.periodKey ?? '—'}</TableCell>
                    <TableCell className='text-sm text-muted-foreground'>
                      {formatDhakaDate(row.periodStart)} – {formatDhakaDate(row.periodEnd)}
                    </TableCell>
                    <TableCell className='text-right tabular-nums'>{formatMoney(row.netPay)}</TableCell>
                    <TableCell>
                      <Badge className={`border-transparent ${badge.className}`}>{badge.label}</Badge>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        )}

        {selected && (
          <PaymentsForPayslip key={selected.id} employeeId={employeeId} payslip={selected} />
        )}
      </CardContent>
    </Card>
  )
}

export function PaymentsForPayslip({
  employeeId,
  payslip,
}: {
  employeeId: string
  payslip: PayslipResponse
}) {
  const { data: payments, isLoading, isError, refetch } = usePaymentsQuery(payslip.id)
  const createMut = useCreatePaymentMutation(employeeId, payslip.id)
  const voidMut = useVoidPaymentMutation(employeeId, payslip.id)

  const [open, setOpen] = useState(false)
  const [amount, setAmount] = useState('')
  const [gatewayCode, setGatewayCode] = useState('')
  const [accountId, setAccountId] = useState('')
  const [referenceNo, setReferenceNo] = useState('')
  const [note, setNote] = useState('')

  const [voidTarget, setVoidTarget] = useState<PayrollPayment | null>(null)
  const [voidReason, setVoidReason] = useState('')

  const list = Array.isArray(payments) ? payments : []
  // G-20: only LIVE (non-voided) payments count toward the paid total.
  const live = list.filter((p) => !p.voidedAt)
  const totalPaid = live.reduce((s, p) => s + Number(p.amount), 0)
  const locked = payslip.status === 'paid'
  const canRecord = !['draft', 'reviewed', 'cancelled', 'paid'].includes(payslip.status)

  function reset() {
    setAmount('')
    setGatewayCode('')
    setAccountId('')
    setReferenceNo('')
    setNote('')
  }

  function handleSubmit() {
    const numeric = Number(amount)
    if (!Number.isFinite(numeric) || numeric <= 0) return
    if (!gatewayCode || !accountId) return
    createMut.mutate(
      {
        amount: numeric,
        method: gatewayCode,
        accountId,
        referenceNo: referenceNo.trim() || undefined,
        note: note.trim() || undefined,
      },
      {
        onSuccess: () => {
          reset()
          setOpen(false)
        },
      },
    )
  }

  function handleVoid() {
    if (!voidTarget || !voidReason.trim()) return
    voidMut.mutate(
      { paymentId: voidTarget.id, reason: voidReason.trim() },
      {
        onSuccess: () => {
          setVoidTarget(null)
          setVoidReason('')
        },
      },
    )
  }

  return (
    <div className='space-y-3 rounded-lg border p-4'>
      <div className='flex flex-wrap items-center justify-between gap-2'>
        <div>
          <p className='text-sm font-medium'>
            Paid {formatMoney(totalPaid)} of {formatMoney(payslip.netPay)}
          </p>
          {totalPaid > 0 && totalPaid < Number(payslip.netPay) && (
            <p className='text-xs text-muted-foreground'>
              Remaining {formatMoney(Number(payslip.netPay) - totalPaid)}
            </p>
          )}
        </div>
        <Dialog open={open} onOpenChange={(o) => { if (!o) reset(); setOpen(o) }}>
          <DialogTrigger asChild>
            <Button size='sm' disabled={!canRecord}>
              Record Payment
            </Button>
          </DialogTrigger>
          <DialogContent className='sm:max-w-[520px]'>
            <DialogHeader>
              <DialogTitle>Record Payment</DialogTitle>
            </DialogHeader>
            <div className='grid gap-4 py-4'>
              <div className='grid gap-2'>
                <Label>Amount (৳)</Label>
                <Input
                  type='number'
                  min={0}
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder='0.00'
                />
              </div>
              <PaymentGatewayAccountSelect
                compact
                gatewayCode={gatewayCode}
                accountId={accountId}
                onChange={(next) => {
                  setGatewayCode(next.gatewayCode)
                  setAccountId(next.accountId)
                }}
                gatewayLabel='Method'
              />
              <div className='grid gap-2'>
                <Label>Reference No.</Label>
                <Input
                  value={referenceNo}
                  onChange={(e) => setReferenceNo(e.target.value)}
                  placeholder='Optional'
                />
              </div>
              <div className='grid gap-2'>
                <Label>Note</Label>
                <Input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder='Optional'
                />
              </div>
            </div>
            <DialogFooter>
              <Button variant='outline' onClick={() => setOpen(false)}>Cancel</Button>
              <Button
                onClick={handleSubmit}
                disabled={createMut.isPending || !gatewayCode || !accountId || !Number.isFinite(Number(amount)) || Number(amount) <= 0}
              >
                {createMut.isPending && <EcoMateLoader size="sm" className="text-white dark:text-white mr-1" />}
                Record
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      {!canRecord && (
        <p className='text-xs text-muted-foreground'>
          {locked
            ? 'This payslip is fully paid and locked.'
            : 'Payslip must be approved before payments can be recorded.'}
        </p>
      )}

      {isLoading ? (
        <div className='flex justify-center py-6'>
          <EcoMateLoader size="md" />
        </div>
      ) : isError ? (
        <div className='flex flex-col items-center gap-3 py-6 text-center'>
          <p className='text-sm text-muted-foreground'>Could not load payments.</p>
          <Button variant='outline' size='sm' onClick={() => refetch()}>
            <RotateCcw className='h-4 w-4 mr-1' /> Retry
          </Button>
        </div>
      ) : list.length === 0 ? (
        <p className='py-4 text-center text-sm text-muted-foreground'>No payments recorded.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Paid At</TableHead>
              <TableHead>Method</TableHead>
              <TableHead>Reference</TableHead>
              <TableHead className='text-right'>Amount</TableHead>
              <TableHead className='w-16' />
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.map((p) => {
              const isVoided = !!p.voidedAt
              return (
                <TableRow key={p.id} className={isVoided ? 'opacity-60' : undefined}>
                  <TableCell className='text-sm'>{formatDhakaDate(p.paidAt)}</TableCell>
                  <TableCell>{p.method ?? '—'}</TableCell>
                  <TableCell className='text-muted-foreground'>
                    {p.referenceNo ?? '—'}
                  </TableCell>
                  <TableCell className='text-right tabular-nums'>
                    {formatMoney(p.amount)}
                    {isVoided && (
                      <div className='text-right'>
                        <Badge
                          title={p.voidReason ?? undefined}
                          className='border-transparent bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300'
                        >
                          Voided
                        </Badge>
                        {p.voidReason && (
                          <p className='mt-0.5 text-[11px] text-muted-foreground'>
                            {p.voidReason}
                          </p>
                        )}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    {!isVoided && (
                      <Button
                        variant='ghost'
                        size='icon'
                        className='h-8 w-8'
                        disabled={voidMut.isPending}
                        onClick={() => setVoidTarget(p)}
                        title='Void payment'
                        aria-label='Void payment'
                      >
                        {voidMut.isPending && voidMut.variables?.paymentId === p.id ? (
                          <EcoMateLoader size="sm" />
                        ) : (
                          <Ban className='h-3.5 w-3.5 text-rose-600 dark:text-rose-400' />
                        )}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      )}

      <Dialog open={!!voidTarget} onOpenChange={(o) => { if (!o) { setVoidTarget(null); setVoidReason('') } }}>
        <DialogContent className='sm:max-w-[480px]'>
          <DialogHeader>
            <DialogTitle>Void Payment</DialogTitle>
          </DialogHeader>
          <div className='grid gap-4 py-4 text-sm'>
            <p className='text-muted-foreground'>
              Voiding the {formatMoney(voidTarget?.amount)} payment of{' '}
              {formatDhakaDate(voidTarget?.paidAt)}. The payment is never deleted —
              an auditable void with a reason is recorded.
            </p>
            <div className='grid gap-2'>
              <Label>Reason (required)</Label>
              <Textarea
                value={voidReason}
                onChange={(e) => setVoidReason(e.target.value)}
                placeholder='e.g. Duplicate entry, incorrect amount'
                aria-label='Void reason'
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant='outline' onClick={() => { setVoidTarget(null); setVoidReason('') }}>
              Cancel
            </Button>
            <Button
              variant='destructive'
              onClick={handleVoid}
              disabled={voidMut.isPending || !voidReason.trim()}
            >
              {voidMut.isPending && <EcoMateLoader size="sm" className="text-white dark:text-white mr-1" />}
              Void Payment
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
