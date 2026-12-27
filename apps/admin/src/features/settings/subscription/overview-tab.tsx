import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ShieldAlert,
  ChevronDown,
  Sparkles,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { getEntitlements, getTrialReview, getUsage } from './api'
import {
  ACCESS_STATE_META,
  daysLeftLabel,
  formatDate,
  money,
  groupFeatures,
  prettyFeature,
} from './lib'

interface OverviewTabProps {
  /** Jump to the Plans tab (trial-ended banner action). */
  onSelectPlans?: () => void
}

export function OverviewTab({ onSelectPlans }: OverviewTabProps) {
  const snapshotQuery = useQuery({
    queryKey: ['entitlements', 'me'],
    queryFn: getEntitlements,
    staleTime: 60_000,
  })

  const usageQuery = useQuery({
    queryKey: ['entitlements', 'usage'],
    queryFn: getUsage,
    staleTime: 60_000,
  })

  // Same query key as the Plans tab — one cached fetch serves both.
  const trialReviewQuery = useQuery({
    queryKey: ['subscription', 'trial-review'],
    queryFn: getTrialReview,
    staleTime: 60_000,
  })

  // Usage must never sit on "Loading usage…" forever: after 10s show
  // an honest retry instead of a stuck spinner.
  const [usageTimedOut, setUsageTimedOut] = useState(false)
  useEffect(() => {
    if (!usageQuery.isLoading) {
      setUsageTimedOut(false)
      return
    }
    const timer = window.setTimeout(() => setUsageTimedOut(true), 10_000)
    return () => window.clearTimeout(timer)
  }, [usageQuery.isLoading, usageQuery.fetchStatus])

  const snapshot = snapshotQuery.data
  const trustedPostpaid = snapshot?.trustedPostpaid
  const accessState = snapshot?.accessState ?? 'full'
  const stateMeta = ACCESS_STATE_META[accessState]
  const features = snapshot?.features ?? []
  const hasWildcard = features.includes('*')
  const usageRows = usageQuery.data?.limits ?? []
  // D3: the U1 order split — ALL orders count toward the one allowance,
  // including orders imported from connected stores. The split is shown,
  // never billed separately.
  const ordersBreakdown = usageQuery.data?.ordersBreakdown ?? null
  // D4: the sync meter is defined and counted, not yet priced.
  const syncMeter = usageQuery.data?.meters?.find(
    (meter) => meter.key === 'sync_operations',
  )
  // Still on the trial plan but no longer in trial: the trial ended
  // (PAST_DUE = grace window, SUSPENDED = grace over or immediate
  // suspension). An active trial has status TRIAL, not these.
  const trialEnded =
    trialReviewQuery.data?.isTrialPlan === true &&
    (snapshot?.subscriptionStatus === 'PAST_DUE' ||
      snapshot?.subscriptionStatus === 'SUSPENDED')

  if (snapshotQuery.isLoading) {
    return (
      <div className='space-y-4'>
        <Skeleton className='h-40 w-full rounded-lg' />
        <Skeleton className='h-64 w-full rounded-lg' />
      </div>
    )
  }

  return (
    <div className='space-y-6'>
      {trialEnded ? (
        <div
          className={
            accessState === 'grace'
              ? 'flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100'
              : 'flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-100'
          }
        >
          {accessState === 'grace' ? (
            <AlertTriangle className='mt-0.5 h-5 w-5 shrink-0' />
          ) : (
            <ShieldAlert className='mt-0.5 h-5 w-5 shrink-0' />
          )}
          <div className='space-y-2'>
            <p className='text-sm font-semibold'>Your trial has ended</p>
            <p className='text-xs'>
              {accessState === 'grace'
                ? `Your shop stays online until ${formatDate(snapshot?.graceEndsAt ?? null)}. Choose a plan before then to keep it running — you can review your trial add-ons and pick which ones to keep.`
                : 'Your workspace is suspended. Choose a plan to restore full access — your products, orders and EcoMate Website content are safe.'}
            </p>
            {onSelectPlans ? (
              <Button size='sm' variant='outline' onClick={onSelectPlans}>
                Choose a plan
              </Button>
            ) : null}
          </div>
        </div>
      ) : accessState !== 'full' ? (
        <div
          className={
            accessState === 'grace' || accessState === 'payment_pending'
              ? 'flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100'
              : 'flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-100'
          }
        >
          {accessState === 'grace' || accessState === 'payment_pending' ? (
            <AlertTriangle className='mt-0.5 h-5 w-5 shrink-0' />
          ) : (
            <ShieldAlert className='mt-0.5 h-5 w-5 shrink-0' />
          )}
          <div>
            <p className='text-sm font-semibold'>
              {accessState === 'grace'
                ? 'Your plan is in its grace period'
                : accessState === 'payment_pending'
                  ? 'Payment approval pending'
                  : 'Your workspace is read-only'}
            </p>
            <p className='mt-1 text-xs'>
              {accessState === 'grace'
                ? 'Update your payment details before the grace period ends to keep full access.'
                : accessState === 'payment_pending'
                  ? 'Basic setup and billing are open. Everything else opens as soon as the payment is approved.'
                  : 'You can keep viewing data, but changes are blocked until the subscription is restored.'}
            </p>
          </div>
        </div>
      ) : null}

      <div className='grid gap-4 md:grid-cols-3'>
        <Card>
          <CardHeader className='pb-2'>
            <CardDescription>Current plan</CardDescription>
            <CardTitle className='flex items-center gap-2 text-xl'>
              <Sparkles className='h-4 w-4 text-primary' />
              {snapshot?.planName || 'No active plan'}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className='text-xs text-muted-foreground'>
              {snapshot?.subscriptionStatus || 'No subscription record'}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className='pb-2'>
            <CardDescription>Access</CardDescription>
            <CardTitle className='text-xl'>
              <Badge variant={stateMeta.variant}>{stateMeta.label}</Badge>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className='text-xs text-muted-foreground'>
              {accessState === 'full'
                ? 'All plan features are writable.'
                : accessState === 'payment_pending'
                  ? 'Modules open after payment approval.'
                  : 'Writes are limited while the subscription is not active.'}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className='pb-2'>
            <CardDescription>Renews / valid until</CardDescription>
            <CardTitle className='flex items-center gap-2 text-xl'>
              <CalendarClock className='h-4 w-4 text-muted-foreground' />
              {formatDate(snapshot?.validUntil ?? null)}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className='text-sm font-medium'>
              {daysLeftLabel(snapshot?.validUntil ?? null)}
            </p>
            <p className='text-xs text-muted-foreground'>
              Plan changes appear here after the next entitlement refresh.
            </p>
          </CardContent>
        </Card>
      </div>

      {trustedPostpaid?.enabled ? (
        <Card className='gap-3 rounded py-4'>
          <CardHeader className='px-5 pb-0'>
            <CardTitle className='text-base'>Trusted postpaid</CardTitle>
          </CardHeader>
          <CardContent className='space-y-3 px-5'>
            <div className='flex flex-wrap gap-x-10 gap-y-3'>
              <div>
                <p className='text-xs text-muted-foreground'>Deposit held</p>
                <p className='text-sm font-semibold'>
                  {money(
                    trustedPostpaid.depositHeld,
                    trustedPostpaid.currency,
                  )}
                </p>
              </div>
              <div>
                <p className='text-xs text-muted-foreground'>
                  Highest monthly bill
                </p>
                <p className='text-sm font-semibold'>
                  {money(
                    trustedPostpaid.peakMonthly,
                    trustedPostpaid.currency,
                  )}
                </p>
              </div>
              <div>
                <p className='text-xs text-muted-foreground'>
                  Required deposit
                </p>
                <p className='text-sm font-semibold'>
                  {money(
                    trustedPostpaid.requiredDeposit,
                    trustedPostpaid.currency,
                  )}
                </p>
              </div>
              {trustedPostpaid.unpaidDepositDue > 0 ? (
                <div>
                  <p className='text-xs text-muted-foreground'>Deposit due</p>
                  <p className='text-sm font-semibold text-amber-600 dark:text-amber-400'>
                    {money(
                      trustedPostpaid.unpaidDepositDue,
                      trustedPostpaid.currency,
                    )}
                  </p>
                </div>
              ) : null}
            </div>
            <p className='text-xs text-muted-foreground'>
              {
                'You pay each month-end for what you used. Your held deposit always equals your highest monthly bill — if a month goes higher, only the difference is added.'
              }
            </p>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className='text-lg'>Usage</CardTitle>
          <CardDescription>
            Limits from your plan. Workspaces at 80% or more are highlighted.
          </CardDescription>
        </CardHeader>
        <CardContent className='space-y-4'>
          {usageRows.length === 0 ? (
            usageQuery.isError || usageTimedOut ? (
              <div className='flex flex-wrap items-center gap-3'>
                <p className='text-sm text-muted-foreground'>
                  Usage could not be loaded.
                </p>
                <Button
                  size='sm'
                  variant='outline'
                  disabled={usageQuery.isFetching}
                  onClick={() => {
                    setUsageTimedOut(false)
                    void usageQuery.refetch()
                  }}
                >
                  Retry
                </Button>
              </div>
            ) : (
              <p className='text-sm text-muted-foreground'>
                {usageQuery.isLoading
                  ? 'Loading usage…'
                  : 'No usage limits on this plan.'}
              </p>
            )
          ) : (
            usageRows.map((row) => (
              <div key={row.key} className='space-y-1.5'>
                <div className='flex items-baseline justify-between gap-3'>
                  <span className='text-sm font-medium'>{row.label}</span>
                  <span
                    className={
                      row.warning
                        ? 'text-xs font-semibold text-amber-600'
                        : 'text-xs text-muted-foreground'
                    }
                  >
                    {row.limit === null
                      ? `${row.used} used · unlimited`
                      : `${row.used} / ${row.limit}${row.percent !== null ? ` · ${row.percent}%` : ''}`}
                  </span>
                </div>
                <div className='h-2 w-full overflow-hidden rounded-full bg-muted'>
                  <div
                    className={
                      row.warning
                        ? 'h-full rounded-full bg-amber-500 transition-all'
                        : 'h-full rounded-full bg-primary transition-all'
                    }
                    style={{ width: `${Math.min(100, row.percent ?? 0)}%` }}
                  />
                </div>
                {row.warning && (
                  <p className='flex items-center gap-1 text-[11px] font-medium text-amber-600'>
                    <AlertTriangle className='h-3 w-3' />
                    Approaching your plan limit. Upgrade to keep creating.
                  </p>
                )}
              </div>
            ))
          )}
          {ordersBreakdown ? (
            <div className='space-y-1 rounded-lg border p-3'>
              <p className='text-xs font-medium'>
                Orders this month: EcoMate Website {ordersBreakdown.storefront} ·
                Imported {ordersBreakdown.imported} · POS &amp; manual{' '}
                {ordersBreakdown.other}
              </p>
              <p className='text-xs text-muted-foreground'>
                Orders imported from your connected WooCommerce/Shopify stores
                count toward your order allowance — EcoMate Website and imported
                orders share one allowance.
              </p>
            </div>
          ) : null}
          {syncMeter ? (
            <p className='text-xs text-muted-foreground'>
              {syncMeter.label} this month: {syncMeter.used}. {syncMeter.note}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className='pb-2'>
          <CardTitle className='flex items-baseline gap-2 text-lg'>
            Unlocked features
            {!hasWildcard && features.length > 0 && (
              <span className='text-sm font-medium tabular-nums text-muted-foreground'>
                {features.length}
              </span>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {features.length === 0 ? (
            <p className='text-sm text-muted-foreground'>
              No features are enabled for this workspace.
            </p>
          ) : hasWildcard ? (
            <Badge className='gap-1'>
              <CheckCircle2 className='h-3 w-3' />
              All features
            </Badge>
          ) : (
            /* Grouped + collapsed (cycle-7 lane A): the full feature
               list is ~93 badges — glanceable group rows first, expand
               only what you need. Native <details>: keyboard-safe. */
            <div className='divide-y divide-border/60'>
              {groupFeatures(features).map((group, index) => (
                <details key={group.label} open={index === 0} className='group py-1'>
                  <summary className='flex cursor-pointer list-none items-center gap-2 rounded-[4px] px-1 py-1.5 text-[13px] font-semibold hover:bg-accent focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden'>
                    <ChevronDown
                      aria-hidden
                      className='size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out group-open:rotate-180'
                    />
                    {group.label}
                    <span className='ms-auto text-xs font-medium tabular-nums text-muted-foreground'>
                      {group.features.length}
                    </span>
                  </summary>
                  <div className='flex flex-wrap gap-1.5 px-1 pt-1.5 pb-2'>
                    {group.features.map((feature) => (
                      <Badge
                        key={feature}
                        variant='secondary'
                        className='rounded-[4px] font-normal'
                      >
                        {prettyFeature(feature)}
                      </Badge>
                    ))}
                  </div>
                </details>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
