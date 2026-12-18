/**
 * Payment-pending gate (Boss, 2026-12-14).
 *
 * An initial manual/cash buyer whose payment is not approved yet is
 * gated as a WHOLE tenant: login, payment status, basic setup and
 * billing only — no module usable. The backend enforces this in
 * TenantSubscriptionGuard (403, code `PAYMENT_PENDING`, open prefixes
 * /auth /billing /subscription /entitlements /settings
 * /auth-settings /customization /media /users/me /profile …). This
 * module is the admin-side mirror: it decides, from the
 * server-reported `accessState` of GET /entitlements/me, which admin
 * routes may render at all. It never invents the state — an unknown
 * or absent accessState is NOT payment-pending here (the backend
 * still 403s), so a transient entitlements failure can never lock an
 * active tenant out of its own admin.
 */

export const PAYMENT_PENDING_ACCESS_STATE = 'payment_pending'

export function isPaymentPending(
  accessState: string | null | undefined,
): boolean {
  return accessState === PAYMENT_PENDING_ACCESS_STATE
}

/**
 * Admin routes that stay open while payment-pending. Each maps to a
 * backend prefix the guard leaves open:
 * - /mon/subscription (+ the two legacy redirects) → /billing,
 *   /subscription, /entitlements (status, proof, coupon)
 * - basic setup → /settings, /auth-settings, /customization
 * - /op/my-profile → /users/me, /profile
 * Everything else (orders, products, POS, inbox, HR, analytics,
 * media gallery, integrations…) waits for approval, even by direct
 * URL. Feature gates still apply inside the open setup pages: a
 * setup page the plan does not include stays hidden as before.
 */
export const PAYMENT_PENDING_ALLOWED_PATHS = [
  '/mon/subscription',
  '/mon/settings/subscription',
  '/mon/settings/billing',
  '/mon/settings/general',
  '/mon/settings/branding',
  '/mon/settings/storefront',
  '/mon/settings/homepage',
  '/mon/settings/auth',
  '/op/my-profile',
] as const

function normalisePath(pathname: string): string {
  let path = pathname.split('?')[0].split('#')[0]
  // The admin app is also served under an /admin base on some hosts.
  if (path === '/admin') path = '/'
  else if (path.startsWith('/admin/')) path = path.slice('/admin'.length)
  if (path.length > 1) path = path.replace(/\/+$/, '')
  return path || '/'
}

export function isPaymentPendingAllowedPath(pathname: string): boolean {
  const path = normalisePath(pathname)
  return PAYMENT_PENDING_ALLOWED_PATHS.some(
    (allowed) => path === allowed || path.startsWith(`${allowed}/`),
  )
}

/** Route-guard decision for one pathname in one access state. */
export function shouldShowPaymentPendingScreen(
  accessState: string | null | undefined,
  pathname: string,
): boolean {
  return isPaymentPending(accessState) && !isPaymentPendingAllowedPath(pathname)
}

export interface PaymentPendingCopy {
  title: string
  body: string
  paymentAction: string
  setupAction: string
  recheckAction: string
  navPayment: string
  navSetup: string
  navProfile: string
}

/**
 * One language per surface (Boss's rule): the screen renders exactly
 * one of these, chosen by the admin language — never a mix. Bangla is
 * everyday spoken Bangla with the English terms people already use
 * (পেমেন্ট, সেটআপ, প্রোফাইল) transliterated, আপনি-form for money.
 */
export const PAYMENT_PENDING_COPY: Record<'en' | 'bn', PaymentPendingCopy> = {
  en: {
    title: 'Payment approval pending',
    body: 'Your payment is being checked. Basic setup and billing are open — everything else opens as soon as the payment is approved.',
    paymentAction: 'Go to payment',
    setupAction: 'Basic setup',
    recheckAction: 'Check again',
    navPayment: 'Payment',
    navSetup: 'Basic setup',
    navProfile: 'My Profile',
  },
  bn: {
    title: 'পেমেন্ট অনুমোদনের অপেক্ষায়',
    body: 'আপনার পেমেন্ট যাচাই করা হচ্ছে। বেসিক সেটআপ আর বিলিং খোলা আছে — পেমেন্ট অনুমোদন হলেই বাকি সব খুলে যাবে।',
    paymentAction: 'পেমেন্টে যান',
    setupAction: 'বেসিক সেটআপ',
    recheckAction: 'আবার দেখুন',
    navPayment: 'পেমেন্ট',
    navSetup: 'বেসিক সেটআপ',
    navProfile: 'আমার প্রোফাইল',
  },
}
