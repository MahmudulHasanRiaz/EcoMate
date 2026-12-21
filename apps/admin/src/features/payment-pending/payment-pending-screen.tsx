import { Link } from '@tanstack/react-router'
import { Clock3 } from 'lucide-react'
import { useAdminLanguage } from '@/lib/language'
import { PAYMENT_PENDING_COPY } from './payment-pending'
import { useAuthStore } from '@/stores/auth-store'
import { canViewSubscription } from '@/features/settings/subscription/lib'

/**
 * Whole-tenant payment-pending screen (Boss, 2026-12-14). Rendered by
 * the authenticated layout INSTEAD of the requested module route, so
 * a direct URL to orders/POS/inbox/… never mounts that module (and
 * never fires its API calls into the backend's PAYMENT_PENDING 403).
 * Compact, radius 4px, no explanatory subtitle clutter: status, one
 * line, and the open doors (payment for billing holders, basic setup).
 */
export function PaymentPendingScreen({
  onRecheck,
}: {
  /** Re-read /entitlements/me now (approval lifts the gate at once). */
  onRecheck?: () => void
}) {
  const { language } = useAdminLanguage()
  const copy = PAYMENT_PENDING_COPY[language === 'bn' ? 'bn' : 'en']
  const permissions = useAuthStore((s) => s.auth.user?.permissions)
  const canOpenBilling = canViewSubscription(permissions)

  return (
    <div className='flex min-h-[50dvh] items-center justify-center p-4'>
      <div className='w-full max-w-sm rounded-[4px] border bg-card p-5 text-center'>
        <Clock3 className='mx-auto h-6 w-6 text-muted-foreground' aria-hidden />
        <h1 className='mt-3 text-base font-semibold'>{copy.title}</h1>
        <p className='mt-2 text-sm text-muted-foreground'>{copy.body}</p>
        <div className='mt-4 flex flex-col gap-2'>
          {canOpenBilling ? (
            <Link
              to='/mon/subscription'
              search={{ tab: 'renew' }}
              className='flex h-9 items-center justify-center rounded-[4px] bg-primary px-3 text-sm font-medium text-primary-foreground'
            >
              {copy.paymentAction}
            </Link>
          ) : null}
          <Link
            to='/mon/settings/general'
            className='flex h-9 items-center justify-center rounded-[4px] border px-3 text-sm font-medium'
          >
            {copy.setupAction}
          </Link>
          {onRecheck ? (
            <button
              type='button'
              onClick={onRecheck}
              className='h-9 rounded-[4px] px-3 text-sm font-medium text-muted-foreground hover:text-foreground'
            >
              {copy.recheckAction}
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
