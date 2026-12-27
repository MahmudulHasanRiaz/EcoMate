'use client'

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Eye, Play, Truck, CheckCircle2, Hourglass } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { StatusBadge, orderStatusTone } from '@/components/ui/dashboard'
import { WidgetShell } from '../components/WidgetShell'
import { dashboardApi } from '../api'
import { SAFETY_POLL_MS } from '@/lib/use-tenant-realtime'
import { ordersApi } from '@/features/orders/api'
import { apiClient } from '@/lib/api-client'
import { formatCurrency, formatDate } from '../utils'
import { PERIOD_LABELS } from './OperationalKpiStrip'
import type { WidgetProps } from '../types'
import { toast } from 'sonner'

export function PendingOrders({ dateRange, preset }: WidgetProps) {
  const queryClient = useQueryClient()
  const startStr = dateRange.start.toISOString()
  const endStr = dateRange.end.toISOString()

  // Fetch pending orders
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['dashboard-pending-orders', startStr, endStr],
    queryFn: () => dashboardApi.getPendingOrders(startStr, endStr),
    refetchInterval: SAFETY_POLL_MS,
  })

  // Fetch all order statuses for transition lookups
  const { data: statusesData } = useQuery({
    queryKey: ['order-statuses'],
    queryFn: () => apiClient.get('/order-statuses').then(r => r.data as any[]),
  })

  const orders = (data?.data || []).filter((o: any) => !/shadow|synthetic|synth/i.test(String(o.status ?? '')))

  // Status transitions. The lifecycle status is 'Shipping' — there is no
  // status named 'Shipped', so looking it up always missed and the Ship
  // button always toasted "configuration not loaded".
  const confirmedStatus = statusesData?.find(s => s.name === 'Confirmed')
  const shippingStatus = statusesData?.find(s => s.name === 'Shipping')

  const updateStatusMut = useMutation({
    mutationFn: ({ orderId, statusId, statusName }: { orderId: string; statusId: string; statusName: string }) =>
      ordersApi.updateStatus(orderId, statusId, `Transitioned to ${statusName} from Operations Dashboard`),
    onSuccess: (_, variables) => {
      toast.success(`Order status updated to ${variables.statusName}`)
      // Prefix invalidation: covers both activity and pipeline KPI entries.
      queryClient.invalidateQueries({ queryKey: ['operational-kpis'] })
      queryClient.invalidateQueries({ queryKey: ['dashboard-stats-kpi', startStr, endStr] })
      queryClient.invalidateQueries({ queryKey: ['dashboard-activity'] })
      queryClient.invalidateQueries({ queryKey: ['dashboard-pending-payments-alerts'] })
    },
    onError: (err: any) => {
      toast.error(err?.response?.data?.message || 'Failed to update order status')
    },
  })

  const handleProcess = (orderId: string) => {
    if (!confirmedStatus) {
      toast.error('Confirmed status configuration not loaded')
      return
    }
    updateStatusMut.mutate({ orderId, statusId: confirmedStatus.id, statusName: 'Confirmed' })
  }

  const handleShip = (orderId: string) => {
    if (!shippingStatus) {
      toast.error('Shipping status configuration not loaded')
      return
    }
    updateStatusMut.mutate({ orderId, statusId: shippingStatus.id, statusName: 'Shipping' })
  }

  // G2/G6: one description, true in both views — the backend lists orders
  // created in the selected period that are STILL in a pre-confirmation
  // status (Pending, Payment Pending, Recall, No Response), capped at 20.
  // The widget takes no view-specific data, so it must not claim a
  // view-specific basis; the period and the cap are stated up front.
  const periodLabel = PERIOD_LABELS[preset] ?? PERIOD_LABELS.last_30_days
  const capReached = orders.length >= 20

  return (
    <WidgetShell
      title="Pending Orders"
      description={`Created ${periodLabel} · Still awaiting processing · First 20 shown`}
      isLoading={isLoading}
      error={error ?? undefined} hasData={data != null}
      onRetry={() => refetch()}
      icon={<Hourglass className="h-4 w-4" />}
      iconTone="warning"
    >
      {orders.length === 0 ? (
        <div className="flex flex-col items-center py-4 text-center">
          <div className="h-10 w-10 rounded-full bg-success-soft border border-success/25 flex items-center justify-center mb-3">
            <CheckCircle2 className="h-6 w-6 text-success" />
          </div>
          {/* Honest empty state: this widget lists pre-confirmation orders
              (Pending, Payment Pending, Recall, No Response) created in
              the selected period, capped at 20 — empty means none in this
              period, not that every order everywhere is processed. */}
          <p className="text-sm font-semibold text-foreground">No pending orders in the selected period</p>
          <p className="text-xs text-muted-foreground mt-1">Pre-confirmation orders appear here when they arrive.</p>
          <Link to="/op/orders"><Button variant="outline" size="sm" className="mt-3 h-8 text-xs">View all orders</Button></Link>
        </div>
      ) : (
        <>
          {/* Desktop/Tablet Table View */}
          <div className="hidden md:block overflow-x-auto">
            <Table className="dash-table">
              <TableHeader>
                <TableRow>
                  <TableHead className="text-xs font-bold uppercase tracking-wider">Order ID</TableHead>
                  <TableHead className="text-xs font-bold uppercase tracking-wider">Customer Name</TableHead>
                  <TableHead className="text-xs font-bold uppercase tracking-wider">Created Time</TableHead>
                  <TableHead className="text-xs font-bold uppercase tracking-wider text-right">Amount</TableHead>
                  <TableHead className="text-xs font-bold uppercase tracking-wider">Status</TableHead>
                  <TableHead className="text-xs font-bold uppercase tracking-wider text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {orders.map(order => (
                  <TableRow key={order.id} className="hover:bg-muted/30">
                    <TableCell className="font-semibold text-xs text-foreground font-mono">{order.displayId}</TableCell>
                    <TableCell className="text-xs font-medium text-foreground">{order.customerName}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{formatDate(order.createdAt)}</TableCell>
                    <TableCell className="text-xs font-bold text-foreground text-right">{formatCurrency(order.total)}</TableCell>
                    <TableCell>
                      <StatusBadge tone={orderStatusTone(order.status)} className="text-[10px] font-bold capitalize">
                        {order.status}
                      </StatusBadge>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center justify-end gap-1.5">
                        <Link to="/op/orders/$id" params={{ id: order.id }}>
                          <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-foreground" title="View details" aria-label="View order details">
                            <Eye className="h-4 w-4" />
                          </Button>
                        </Link>
                        <Button
                          variant="outline"
                          size="icon"
                          onClick={() => handleProcess(order.id)}
                          disabled={updateStatusMut.isPending}
                          className="h-8 w-8 text-info hover:text-info hover:bg-info-soft"
                          title="Confirm & Process Order"
                        >
                          <Play className="h-4 w-4 fill-info" />
                        </Button>
                        <Button
                          variant="outline"
                          size="icon"
                          onClick={() => handleShip(order.id)}
                          disabled={updateStatusMut.isPending}
                          className="h-8 w-8 text-success hover:text-success hover:bg-success-soft"
                          title="Ship Order"
                        >
                          <Truck className="h-4 w-4" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          {/* Mobile Card Layout (<768px) */}
          <div className="block md:hidden space-y-3">
            {orders.map(order => (
              <div key={order.id} className="rounded border border-border bg-card p-4 space-y-3 shadow-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-bold text-foreground truncate min-w-0">{order.displayId}</span>
                  <StatusBadge tone={orderStatusTone(order.status)} className="text-[10px] font-bold capitalize shrink-0">
                    {order.status}
                  </StatusBadge>
                </div>

                <div className="grid grid-cols-2 gap-y-2 text-xs">
                  <div>
                    <span className="text-muted-foreground block text-[10px] uppercase font-bold tracking-wider">Customer</span>
                    <span className="font-medium text-foreground">{order.customerName}</span>
                  </div>
                  <div className="text-right">
                    <span className="text-muted-foreground block text-[10px] uppercase font-bold tracking-wider text-right">Amount</span>
                    <span className="font-bold text-foreground">{formatCurrency(order.total)}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block text-[10px] uppercase font-bold tracking-wider">Created</span>
                    <span className="text-muted-foreground">{formatDate(order.createdAt)}</span>
                  </div>
                </div>

                {/* Mobile Touch Actions (Min 44px height targets) */}
                <div className="flex items-center gap-2 pt-2 border-t border-border/50">
                  <Link to="/op/orders/$id" params={{ id: order.id }} className="flex-1">
                    <Button variant="outline" className="w-full h-11 text-xs gap-1.5 font-bold">
                      <Eye className="h-4 w-4" />
                      View
                    </Button>
                  </Link>
                  <Button
                    variant="outline"
                    onClick={() => handleProcess(order.id)}
                    disabled={updateStatusMut.isPending}
                    className="flex-1 h-11 text-xs gap-1.5 font-bold text-info hover:text-info hover:bg-info-soft"
                  >
                    <Play className="h-4 w-4 fill-info" />
                    Process
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => handleShip(order.id)}
                    disabled={updateStatusMut.isPending}
                    className="flex-1 h-11 text-xs gap-1.5 font-bold text-success hover:text-success hover:bg-success-soft"
                  >
                    <Truck className="h-4 w-4" />
                    Ship
                  </Button>
                </div>
              </div>
            ))}
          </div>

          {/* G2: the backend caps this list at 20 — say so when the cap bites. */}
          {capReached && (
            <p className="text-[11px] text-muted-foreground font-medium pt-3 border-t border-border/50 mt-4">
              Showing the first 20 — open the order list for the full set.
            </p>
          )}
        </>
      )}
    </WidgetShell>
  )
}
