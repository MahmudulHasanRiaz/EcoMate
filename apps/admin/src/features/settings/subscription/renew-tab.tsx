import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { AlertTriangle, CalendarClock } from 'lucide-react'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import {
  applyInvoiceCoupon,
  earliestOpenInvoice,
  getBillingMethods,
  getEntitlements,
  getInvoices,
} from './api'
import { formatDate, money } from './lib'
import { ProofForm } from './proof-form'

export const STAFF_ACTION_NOTE =
  'Ask your store admin to renew or change the plan.'

interface RenewTabProps {
  canManage: boolean
}

export function RenewTab({ canManage }: RenewTabProps) {
  const queryClient = useQueryClient()
  const [couponCode, setCouponCode] = useState('')
  const couponMutation = useMutation({
    mutationFn: (input: { invoiceId: string; code: string }) =>
      applyInvoiceCoupon(input.invoiceId, input.code),
    onSuccess: (result) => {
      toast.success(
        result.invoiceStatus === 'PAID'
          ? `Coupon applied — ${money(result.discount, 'BDT')} discount. Invoice paid, plan active.`
          : `Coupon applied — ${money(result.discount, 'BDT')} discount.`,
      )
      setCouponCode('')
      queryClient.invalidateQueries({ queryKey: ['billing', 'invoices'] })
      queryClient.invalidateQueries({ queryKey: ['entitlements', 'me'] })
    },
    onError: (error: unknown) => {
      const message =
        (error as { response?: { data?: { message?: string } } })?.response
          ?.data?.message ?? 'This coupon could not be applied.'
      toast.error(Array.isArray(message) ? message.join(', ') : message)
    },
  })
  const snapshotQuery = useQuery({
    queryKey: ['entitlements', 'me'],
    queryFn: getEntitlements,
    staleTime: 60_000,
  })

  const invoicesQuery = useQuery({
    queryKey: ['billing', 'invoices'],
    queryFn: getInvoices,
  })

  const methodsQuery = useQuery({
    queryKey: ['billing', 'methods'],
    queryFn: getBillingMethods,
  })

  const invoices = invoicesQuery.data ?? []
  const methods = methodsQuery.data ?? []
  const openInvoice = earliestOpenInvoice(invoices)
  const isLoading =
    snapshotQuery.isLoading || invoicesQuery.isLoading || methodsQuery.isLoading

  if (isLoading) {
    return (
      <div className='space-y-4'>
        <Skeleton className='h-40 w-full rounded-lg' />
        <Skeleton className='h-64 w-full rounded-lg' />
      </div>
    )
  }

  if (!openInvoice) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className='flex items-center gap-2 text-lg'>
            <CalendarClock className='h-5 w-5 text-muted-foreground' />
            Next renewal
          </CardTitle>
          <CardDescription>
            There is no open renewal invoice right now.
          </CardDescription>
        </CardHeader>
        <CardContent className='space-y-2'>
          <p className='text-sm'>
            Your plan renews on{' '}
            <span className='font-medium'>
              {formatDate(snapshotQuery.data?.validUntil ?? null)}
            </span>
            .
          </p>
          <p className='text-sm text-muted-foreground'>
            The renewal invoice appears here before the renewal date — come
            back then to pay it.
          </p>
        </CardContent>
      </Card>
    )
  }

  const overdue = new Date(openInvoice.dueAt) < new Date()

  return (
    <div className='space-y-6'>
      <Card>
        <CardHeader>
          <CardTitle className='text-lg'>Renew now</CardTitle>
          <CardDescription>
            Pay the open renewal invoice to keep your plan active.
          </CardDescription>
        </CardHeader>
        <CardContent className='space-y-1 text-sm'>
          <div className='flex justify-between gap-4'>
            <span className='text-muted-foreground'>Invoice</span>
            <span className='font-medium'>{openInvoice.number}</span>
          </div>
          {openInvoice.discount > 0 ? (
            <div className='flex justify-between gap-4'>
              <span className='text-muted-foreground'>Discount</span>
              <span className='font-medium'>
                -{money(openInvoice.discount, openInvoice.currency)}
              </span>
            </div>
          ) : null}
          <div className='flex justify-between gap-4'>
            <span className='text-muted-foreground'>Amount due</span>
            <span className='font-medium'>
              {money(openInvoice.remaining, openInvoice.currency)}
            </span>
          </div>
          <div className='flex justify-between gap-4'>
            <span className='text-muted-foreground'>Due date</span>
            <span className='font-medium'>{formatDate(openInvoice.dueAt)}</span>
          </div>
          {overdue ? (
            <p className='flex items-center gap-1 pt-2 text-xs font-medium text-red-600'>
              <AlertTriangle className='h-3 w-3' />
              This invoice is overdue — renew as soon as possible to avoid
              losing access.
            </p>
          ) : null}
        </CardContent>
      </Card>

      {canManage ? (
        <Card>
          <CardHeader>
            <CardTitle className='text-lg'>Coupon code</CardTitle>
            <CardDescription>
              Have a coupon? Apply it to this invoice — a 100% coupon
              pays the invoice in full and activates your plan.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className='flex flex-wrap items-end gap-2'>
              <div className='min-w-48 flex-1 space-y-2'>
                <Label htmlFor='renew-coupon'>Coupon code</Label>
                <Input
                  id='renew-coupon'
                  value={couponCode}
                  onChange={(event) => setCouponCode(event.target.value)}
                  placeholder='Enter coupon code'
                  autoComplete='off'
                />
              </div>
              <Button
                onClick={() =>
                  couponMutation.mutate({
                    invoiceId: openInvoice.id,
                    code: couponCode.trim().toUpperCase(),
                  })
                }
                disabled={!couponCode.trim() || couponMutation.isPending}
              >
                {couponMutation.isPending ? 'Applying…' : 'Apply coupon'}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {methods.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className='text-lg'>Payment methods</CardTitle>
            <CardDescription>
              Pay with one of these methods, then submit the transaction id
              below.
            </CardDescription>
          </CardHeader>
          <CardContent className='space-y-3'>
            {methods.map((method) => (
              <div key={method.id} className='rounded-lg border p-3 text-sm'>
                <p className='font-medium'>{method.name}</p>
                {method.accountNumber ? (
                  <p className='text-muted-foreground'>
                    Send to {method.accountNumber}
                    {method.accountName ? ` (${method.accountName})` : ''}
                  </p>
                ) : null}
                {method.instructions ? (
                  <p className='mt-1 text-xs text-muted-foreground'>
                    {method.instructions}
                  </p>
                ) : null}
                {method.qrMediaUrl ? (
                  <img loading='lazy'
                    src={method.qrMediaUrl}
                    alt={`${method.name} QR code`}
                    className='mt-2 h-28 w-28 rounded-md border bg-white object-contain p-1'
                  />
                ) : null}
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {canManage ? (
        <ProofForm invoice={openInvoice} methods={methods} />
      ) : (
        <div className='flex items-start gap-3 rounded-lg border p-4 text-sm text-muted-foreground'>
          <AlertTriangle className='mt-0.5 h-5 w-5 shrink-0' />
          <p>{STAFF_ACTION_NOTE}</p>
        </div>
      )}
    </div>
  )
}
