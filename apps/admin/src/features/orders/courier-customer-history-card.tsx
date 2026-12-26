import { Fragment, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { apiClient } from '@/lib/api-client'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { courierLogos } from '@/features/settings/courier/courier-logos'
import { toast } from 'sonner'
import { Shield, ShieldAlert, ShieldCheck, RefreshCw, ChevronDown, ChevronUp } from 'lucide-react'


import { EcoMateLoader } from '@/assets/ecomate-loader'
const courierMeta: Record<string, { name: string }> = {
  steadfast: { name: 'Steadfast' },
  pathao: { name: 'Pathao' },
  redx: { name: 'RedX' },
  carrybee: { name: 'Carrybee' },
}

type ReportSource = 'actual' | 'normalized' | 'new' | 'none'

interface SteadfastFraudDetail {
  deliveryRatio: number | null
  cancellationRatio: number | null
  volumeBand: string | null
  volumeRange: string | null
  deliveredCount: number | null
  cancelledCount: number | null
  totalReports: number
  fraudCategories: Record<string, number>
}

interface CourierReport {
  success: number
  cancel: number
  total: number
  successRatio: number | null
  source: ReportSource
  rating?: string
  steadfastFraud?: SteadfastFraudDetail | null
}

interface CourierHistoryEntry {
  report: CourierReport | null
  cached: boolean
  fresh: boolean
  fetchedAt?: string | null
}

function riskLevel(successRatio: number): { label: string; color: string; icon: typeof Shield } {
  if (successRatio >= 90) return { label: 'Low Risk', color: '#22C55E', icon: ShieldCheck }
  if (successRatio >= 70) return { label: 'Medium Risk', color: '#F59E0B', icon: Shield }
  return { label: 'High Risk', color: '#EF4444', icon: ShieldAlert }
}

function pct(ratio: number): string {
  return `${ratio.toFixed(1)}%`
}

function aggregateOverall(
  reports: CourierReport[],
): { delivered: number; cancel: number; total: number; ratio: number } | null {
  const rows = reports.filter(r => r.successRatio != null && r.total > 0)
  if (!rows.length) return null
  const delivered = rows.reduce((acc, r) => acc + r.success, 0)
  const cancel = rows.reduce((acc, r) => acc + r.cancel, 0)
  const total = rows.reduce((acc, r) => acc + r.total, 0)
  return { delivered, cancel, total, ratio: total > 0 ? Math.round((delivered / total) * 10000) / 100 : 0 }
}

const GRID = 'grid grid-cols-[minmax(0,1.5fr)_minmax(34px,0.7fr)_minmax(58px,1.15fr)_minmax(58px,1.15fr)] gap-x-2 items-center'

function RefreshRow({ label, onRefresh, pending }: { label: string; onRefresh: () => void; pending: boolean }) {
  return (
    <div className='flex items-center justify-between gap-2 rounded px-1.5 py-1 hover:bg-muted/60 transition-colors'>
      <span className='text-[11px] font-medium text-foreground'>{label}</span>
      <Button
        variant='outline'
        size='sm'
        className='h-6 gap-1 px-2 text-[10px]'
        onClick={onRefresh}
        disabled={pending}
        aria-label={`Refresh ${label}`}
      >
        {pending ? <EcoMateLoader size="sm" /> : <RefreshCw className='h-3 w-3' />}
        {pending ? 'Refreshing…' : 'Refresh'}
      </Button>
    </div>
  )
}

export function CourierCustomerHistoryCard({
  phone,
  defaultOpen = true,
}: {
  phone?: string | null
  /** Part 6: order detail passes false so history starts collapsed. */
  defaultOpen?: boolean
}) {
  const queryClient = useQueryClient()
  const [refreshing, setRefreshing] = useState<string | null>(null)
  const [open, setOpen] = useState(defaultOpen)

  const { data, isLoading } = useQuery({
    queryKey: ['courier-customer-history', phone],
    queryFn: () => apiClient.get(`/couriers/customer-history?phone=${encodeURIComponent(phone || '')}`).then(r => r.data),
    enabled: !!phone,
    refetchInterval: false,
  })

  if (!phone) return null

  const couriers: Record<string, CourierHistoryEntry | null> = data || {}
  const reports = Object.values(couriers)
    .map(e => e?.report)
    .filter((r): r is CourierReport => !!r)
  const overall = aggregateOverall(reports)
  const risk = overall ? riskLevel(overall.ratio) : null

  const latestFetched = Object.values(couriers)
    .map(e => (e?.fetchedAt ? new Date(e.fetchedAt).getTime() : 0))
    .reduce((max, t) => Math.max(max, t), 0)
  const lastUpdated = latestFetched > 0 ? new Date(latestFetched) : null

  async function revalidate(target: string | null) {
    if (refreshing) return
    setRefreshing(target ?? 'all')
    try {
      await apiClient.post('/couriers/customer-history/refresh', {
        phone,
        ...(target ? { courier: target } : {}),
      })
      await queryClient.invalidateQueries({ queryKey: ['courier-customer-history', phone] })
    } catch {
      toast.error('Refresh failed — try again')
    } finally {
      setRefreshing(null)
    }
  }

  return (
    <Card className='rounded-[4px] border border-border/70 bg-card shadow-2xs overflow-hidden'>
      <CardHeader className='p-4 pb-2.5 space-y-1.5'>
        <div className='flex items-center justify-between gap-2'>
          <CardTitle className='text-sm font-semibold tracking-tight'>Customer History</CardTitle>
          <div className='flex items-center gap-1.5'>
            {risk && (
              <Badge
                variant='outline'
                className='h-5 shrink-0 gap-1 px-2 text-[10px] font-medium leading-none'
                style={{ color: risk.color, borderColor: `${risk.color}40`, backgroundColor: `${risk.color}0d` }}
              >
                <risk.icon className='h-3 w-3' /> {risk.label}
              </Badge>
            )}
            <Button
              variant='ghost'
              size='icon'
              className='h-7 w-7 shrink-0 text-muted-foreground'
              aria-expanded={open}
              aria-label={open ? 'Collapse courier customer history' : 'Expand courier customer history'}
              onClick={() => setOpen((v) => !v)}
            >
              {open ? <ChevronUp className='h-4 w-4' /> : <ChevronDown className='h-4 w-4' />}
            </Button>
          </div>
        </div>
        {overall && (
          <p className='text-[11px] text-muted-foreground'>
            <b className='text-foreground tabular-nums'>{overall.total} parcels</b> ·{' '}
            <b className='text-foreground tabular-nums'>{pct(overall.ratio)}</b> Delivery ·{' '}
            <b className='text-foreground tabular-nums'>{pct(100 - overall.ratio)}</b> Cancellation
          </p>
        )}
      </CardHeader>
      {open && (
      <CardContent className='px-4 pb-3.5 pt-0'>
        {isLoading ? (
          <div className='flex justify-center py-5'><EcoMateLoader size="sm" /></div>
        ) : (
          <div className='space-y-0.5'>
            <div className={`${GRID} border-b border-border/60 pb-1.5 mb-1 text-[10px] font-medium text-muted-foreground`}>
              <span className='leading-none'>Courier</span>
              <span className='text-right leading-none'>Total</span>
              <span className='text-right leading-none'>Delivered</span>
              <span className='text-right leading-none'>Cancelled</span>
            </div>

            {Object.entries(courierMeta).map(([key, meta]) => {
              const entry = couriers[key]
              const report = entry?.report
              // Steadfast fraud record (GET /fraud_check/score): the two ratios
              // are independent whole percents — the cancelled cell MUST read
              // cancellationRatio, never 100 - delivery (that rounds up).
              const fraud = key === 'steadfast' ? (report?.steadfastFraud ?? null) : null
              const rated = report && report.successRatio != null
              // Fraud rows explain themselves in the detail block below
              // (No data for nulls) — never a bare 'No History'.
              const status = !report || (report.source === 'none' && !fraud)
                ? 'No History'
                : report.source === 'new'
                  ? 'New Customer'
                  : null

              return (
                <Fragment key={key}>
                <div className={`${GRID} py-1 px-1 -mx-1 rounded-[4px] hover:bg-muted/30 transition-colors`}>
                  <div className='flex min-w-0 items-center gap-2'>
                    <img loading='lazy'
                      src={courierLogos[key]}
                      alt={`${meta.name} logo`}
                      className='h-4.5 w-4.5 shrink-0 rounded-xs bg-muted/60 object-contain p-0.5'
                    />
                    <div className='flex flex-col min-w-0 leading-tight'>
                      <span className='text-[11px] font-medium text-foreground truncate'>{meta.name}</span>
                      {status && <span className='text-[9px] text-muted-foreground font-normal leading-none pt-0.5'>{status}</span>}
                    </div>
                  </div>

                  <span className='text-right text-[11px] tabular-nums font-medium text-foreground/90'>{report?.total ?? '—'}</span>

                  {fraud ? (
                    <>
                      <span className='flex items-center justify-end gap-1 text-right'>
                        <b className='text-[11px] tabular-nums font-semibold text-emerald-600 dark:text-emerald-400'>{fraud.deliveredCount ?? '—'}</b>
                        <span className='text-[10px] tabular-nums text-muted-foreground'>
                          ({fraud.deliveryRatio != null ? `${fraud.deliveryRatio}%` : '—'})
                        </span>
                      </span>
                      <span className='flex items-center justify-end gap-1 text-right'>
                        <b className='text-[11px] tabular-nums font-semibold text-rose-600 dark:text-rose-400'>{fraud.cancelledCount ?? '—'}</b>
                        <span className='text-[10px] tabular-nums text-muted-foreground'>
                          ({fraud.cancellationRatio != null ? `${fraud.cancellationRatio}%` : '—'})
                        </span>
                      </span>
                    </>
                  ) : rated ? (
                    <>
                      <span className='flex items-center justify-end gap-1 text-right'>
                        <b className='text-[11px] tabular-nums font-semibold text-emerald-600 dark:text-emerald-400'>{report.success}</b>
                        <span
                          className='text-[10px] tabular-nums text-muted-foreground'
                          title={report.source === 'normalized' ? 'Normalized (calibrated estimate)' : undefined}
                        >
                          ({pct(report.successRatio!)})
                        </span>
                      </span>
                      <span className='flex items-center justify-end gap-1 text-right'>
                        <b className='text-[11px] tabular-nums font-semibold text-rose-600 dark:text-rose-400'>{report.cancel}</b>
                        <span className='text-[10px] tabular-nums text-muted-foreground'>({pct(100 - report.successRatio!)})</span>
                      </span>
                    </>
                  ) : (
                    <>
                      <span className='text-right text-[11px] tabular-nums text-muted-foreground'>—</span>
                      <span className='text-right text-[11px] tabular-nums text-muted-foreground'>—</span>
                    </>
                  )}
                </div>
                {fraud && (
                  <div className='ml-7 -mt-0.5 mb-1 flex flex-col gap-0.5 rounded-[4px] bg-muted/30 px-2 py-1.5'>
                    <span className='text-[10px] tabular-nums text-foreground/90'>
                      Delivery {fraud.deliveryRatio != null ? `${fraud.deliveryRatio}%` : 'No data'} · Cancelled{' '}
                      {fraud.cancellationRatio != null ? `${fraud.cancellationRatio}%` : 'No data'}
                    </span>
                    <span className='text-[10px] tabular-nums text-muted-foreground'>
                      {fraud.volumeBand ?? 'No data'}
                      {fraud.volumeRange ? ` · ${fraud.volumeRange}` : ''} ·{' '}
                      {fraud.deliveredCount != null ? `${fraud.deliveredCount} delivered` : 'No data'} ·{' '}
                      {fraud.cancelledCount != null ? `${fraud.cancelledCount} cancelled` : 'No data'} ·{' '}
                      {fraud.totalReports} reports
                    </span>
                    {Object.keys(fraud.fraudCategories).length > 0 && (
                      <span className='text-[10px] tabular-nums text-muted-foreground'>
                        {Object.entries(fraud.fraudCategories)
                          .map(([code, times]) => `${code} ×${times}`)
                          .join(' · ')}
                      </span>
                    )}
                  </div>
                )}
                </Fragment>
              )
            })}

            {overall ? (
              <div className={`${GRID} mt-2 rounded-[4px] border border-border/70 bg-muted/40 px-2 py-1.5`}>
                <span className='text-[11px] font-semibold text-foreground'>Overall</span>
                <span className='text-right text-[11px] font-semibold tabular-nums text-foreground'>{overall.total}</span>
                <span className='flex items-center justify-end gap-1 text-right'>
                  <b className='text-[11px] font-semibold tabular-nums text-emerald-600 dark:text-emerald-400'>{overall.delivered}</b>
                  <span className='text-[10px] tabular-nums text-muted-foreground'>({pct(overall.ratio)})</span>
                </span>
                <span className='flex items-center justify-end gap-1 text-right'>
                  <b className='text-[11px] font-semibold tabular-nums text-rose-600 dark:text-rose-400'>{overall.cancel}</b>
                  <span className='text-[10px] tabular-nums text-muted-foreground'>({pct(100 - overall.ratio)})</span>
                </span>
              </div>
            ) : (
              <p className='pt-1.5 text-[11px] text-muted-foreground'>No history across couriers</p>
            )}

            {lastUpdated && (
              <div className='mt-2.5 flex items-center justify-between gap-2 border-t border-border/40 pt-2'>
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      variant='ghost'
                      size='sm'
                      className='h-6 gap-1 px-1.5 text-[10px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted/50 rounded-[4px] transition-colors'
                    >
                      <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} /> Live
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align='start' side='top' className='w-52 p-2 shadow-lg border-border/80'>
                    <p className='px-1 pb-1.5 text-[10px] font-semibold text-muted-foreground uppercase tracking-wider'>Refresh courier data</p>
                    <div className='space-y-0.5'>
                      <RefreshRow label='All Couriers' pending={refreshing === 'all'} onRefresh={() => revalidate(null)} />
                      {Object.entries(courierMeta).map(([key, meta]) => (
                        <RefreshRow key={key} label={meta.name} pending={refreshing === key} onRefresh={() => revalidate(key)} />
                      ))}
                    </div>
                  </PopoverContent>
                </Popover>
                <span className='text-[9px] leading-none text-muted-foreground/75 tabular-nums'>
                  Last updated ·{' '}
                  {lastUpdated.toLocaleString(undefined, {
                    day: '2-digit',
                    month: 'short',
                    year: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit',
                  })}
                </span>
              </div>
            )}
          </div>
        )}
      </CardContent>
      )}
    </Card>
  )
}