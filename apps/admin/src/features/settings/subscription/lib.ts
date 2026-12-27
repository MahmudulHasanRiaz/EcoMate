export type AccessState =
  | 'full'
  | 'grace'
  | 'payment_pending'
  | 'read_only'
  | 'suspended'

export const ACCESS_STATE_META: Record<
  AccessState,
  { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' }
> = {
  full: { label: 'Active', variant: 'default' },
  grace: { label: 'Grace period', variant: 'secondary' },
  payment_pending: { label: 'Payment pending', variant: 'secondary' },
  read_only: { label: 'Read only', variant: 'destructive' },
  suspended: { label: 'Suspended', variant: 'destructive' },
}

/**
 * Billing & Plan access keys. Admin/superadmin hold both by role default;
 * an access preset is supreme, so a preset without them removes the menu,
 * the route and the APIs, and granting them delegates exactly that much.
 */
export const BILLING_VIEW_PERMISSION = 'view_billing'
export const BILLING_MANAGE_PERMISSION = 'manage_billing'

/** May open the Billing & Plan hub (menu + route gate). */
export function canViewSubscription(
  permissions: string[] | undefined | null,
): boolean {
  return (
    Array.isArray(permissions) &&
    (permissions.includes(BILLING_VIEW_PERMISSION) ||
      permissions.includes(BILLING_MANAGE_PERMISSION))
  )
}

/**
 * May take subscription actions (proof submit, plan-change request).
 * Permission-only on purpose: the effective permission list already
 * encodes role defaults (admin/superadmin = all keys) and preset
 * supremacy (a preset without manage_billing strips an admin too), so
 * re-checking the role here would reopen what the preset closed.
 */
export function canManageSubscription(
  permissions: string[] | undefined | null,
): boolean {
  return (
    Array.isArray(permissions) &&
    permissions.includes(BILLING_MANAGE_PERMISSION)
  )
}

const FEATURE_WORD_CASING: Record<string, string> = {
  bkash: 'bKash',
  nagad: 'Nagad',
  rocket: 'Rocket',
  sslcommerz: 'SSLCommerz',
  surjopay: 'ShurjoPay',
  aamarpay: 'aamarPay',
  hr: 'HR',
  db: 'DB',
  sms: 'SMS',
  smtp: 'SMTP',
  pos: 'POS',
  api: 'API',
  seo: 'SEO',
  og: 'OG',
  cod: 'COD',
  whatsapp: 'WhatsApp',
  facebook: 'Facebook',
  instagram: 'Instagram',
  tiktok: 'TikTok',
  ga4: 'GA4',
  s3: 'S3',
  pwa: 'PWA',
  ai: 'AI',
}

export function prettyFeature(feature: string): string {
  if (feature === 'storefront') return 'EcoMate Website'
  return feature
    .replace(/^(admin|storefront|gateway|courier|integration)_/, '')
    .split('_')
    .filter(Boolean)
    .map(
      (word) =>
        FEATURE_WORD_CASING[word.toLowerCase()] ??
        word.charAt(0).toUpperCase() + word.slice(1),
    )
    .join(' ')
}

/** Group feature keys by their leading area so billing shows sections, not a pill dump. */
export function groupFeatures(
  features: string[],
): { label: string; features: string[] }[] {
  const groups = new Map<string, string[]>()
  for (const feature of features) {
    if (feature === '*') continue
    const label = feature === 'storefront' || feature.startsWith('storefront_')
      ? 'EcoMate Website'
      : feature.startsWith('gateway_')
        ? 'Payment gateways'
        : feature.startsWith('courier_')
          ? 'Courier'
          : feature.startsWith('integration_') || feature.startsWith('channel')
            ? 'Channels & integrations'
            : feature.startsWith('hr_') || feature.includes('payroll') || feature.includes('attendance') || feature.includes('leave')
              ? 'HR & people'
              : feature.startsWith('admin_')
                ? 'Admin'
                : 'Other'
    groups.set(label, [...(groups.get(label) ?? []), feature])
  }
  const order = ['Admin', 'EcoMate Website', 'HR & people', 'Payment gateways', 'Courier', 'Channels & integrations', 'Other']
  return order
    .filter((label) => groups.has(label))
    .map((label) => ({ label, features: groups.get(label)! }))
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleDateString('en-GB', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'Asia/Dhaka',
  })
}

export function money(amount: number | string, currency: string): string {
  return `${currency} ${Number(amount).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`
}

/**
 * Whole calendar days from today until `validUntil`. A renewal later today
 * is 0 ("Renews today"), tomorrow is 1, yesterday is -1. Returns null when
 * there is no (parseable) renewal date.
 */
export function daysUntil(validUntil: string | null | undefined): number | null {
  if (!validUntil) return null
  const date = new Date(validUntil)
  if (Number.isNaN(date.getTime())) return null
  const startOfDay = (d: Date) => {
    const copy = new Date(d)
    copy.setHours(0, 0, 0, 0)
    return copy.getTime()
  }
  return Math.round(
    (startOfDay(date) - startOfDay(new Date())) / (24 * 60 * 60 * 1000),
  )
}

/** Plain-language countdown for the renewal date. */
export function daysLeftLabel(validUntil: string | null | undefined): string {
  const days = daysUntil(validUntil)
  if (days === null) return 'No renewal date'
  if (days < 0) return 'Expired'
  if (days === 0) return 'Renews today'
  if (days === 1) return '1 day left'
  return `${days} days left`
}

/** The dashboard warning banner shows when renewal is near or access is degraded. */
export function needsSubscriptionWarning(
  validUntil: string | null | undefined,
  accessState: AccessState | null | undefined,
): boolean {
  if (accessState && accessState !== 'full') return true
  const days = daysUntil(validUntil)
  return days !== null && days <= 7
}
