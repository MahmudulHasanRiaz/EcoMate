import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { AlertTriangle } from 'lucide-react'
import { apiClient } from '@/lib/api-client'
import { useAuthStore } from '@/stores/auth-store'
import { Button } from '@/components/ui/button'
import type { EntitlementSnapshot } from './api'

/**
 * C2b quota-end banner (2C): shown to ALL staff while the prepaid quota
 * is exhausted — the back office is blocked until the tenant pays.
 *
 * The wording is the Boss-specified staff popup text: professional and
 * official, never embarrassing the owner in front of staff. The payment
 * option is shown ONLY to tenant admin/manager roles (tenant roles, NOT
 * SaaS console roles; tenant "manager" = the admin role) — every other
 * role sees the contact-the-admin line only. No auto top-up exists:
 * top-up happens only when the customer pays + submits manually.
 *
 * Shares the ['entitlements', 'me'] query key with the subscription
 * widgets, so this adds no extra request.
 */
const PAYMENT_ROLES = new Set(['superadmin', 'admin'])

export function QuotaPauseBanner() {
  const role = useAuthStore((s) => s.auth.user?.role)
  const { data } = useQuery({
    queryKey: ['entitlements', 'me'],
    queryFn: () =>
      apiClient
        .get('/entitlements/me')
        .then((r) => r.data as EntitlementSnapshot),
    staleTime: 30_000,
  })

  const quota = data?.quotaState
  if (!quota?.exhausted) return null

  const canPay = role ? PAYMENT_ROLES.has(role) : false
  const message =
    quota.graceRemaining > 0
      ? `আপনার প্যাকেজের কোটা শেষ হয়ে গেছে। POS-এ আরও ${quota.graceRemaining}টি অর্ডার নেওয়া যাবে। পেমেন্ট ক্লিয়ার করুন অথবা এডমিনের সাথে যোগাযোগ করুন।`
      : 'আপনার প্যাকেজের কোটা শেষ হয়ে গেছে এবং POS বন্ধ হয়ে গেছে। পেমেন্ট ক্লিয়ার করুন অথবা এডমিনের সাথে যোগাযোগ করুন।'

  return (
    <div
      role="alert"
      className="flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/60 dark:text-amber-100"
    >
      <AlertTriangle className="h-4 w-4 shrink-0" />
      <p className="min-w-0 flex-1">{message}</p>
      {canPay ? (
        <Button asChild size="sm" className="h-7 shrink-0">
          <Link to="/mon/subscription" search={{ tab: 'renew' }}>
            পেমেন্ট করুন
          </Link>
        </Button>
      ) : null}
    </div>
  )
}
