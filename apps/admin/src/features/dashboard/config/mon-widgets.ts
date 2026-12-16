import type { WidgetConfig } from '../types'
import { OperationalKpiStrip } from '../widgets/OperationalKpiStrip'
import { SubscriptionStatus } from '../widgets/SubscriptionStatus'
import { OrderStatusChart } from '../widgets/OrderStatusChart'
import { NewCustomers } from '../widgets/NewCustomers'
import { LowStockAlert } from '../widgets/LowStockAlert'
import { RecentOrders } from '../widgets/RecentOrders'
import { ActivityLog } from '../widgets/ActivityLog'

/**
 * Monitoring Dashboard = now / what needs attention (operational health,
 * in-flight orders, exceptions, recent activity). Historical financial
 * analysis — revenue trends, payment-method revenue, product P&L/margins —
 * lives canonically in Analytics (/mon/analytics) and is intentionally
 * absent here, so no metric is kept twice.
 */
export const monWidgets: WidgetConfig[] = [
  { id: 'today-kpi', component: OperationalKpiStrip, minRole: 'employee', defaultSpan: 12, sizes: { md: 2, lg: 6, xl: 12 }, title: 'Operational KPIs' },
  // View-only for every role (minRole 'customer' = the lowest rung, so no
  // staff role is filtered out) — staff seeing the renewal state is the point.
  { id: 'subscription', component: SubscriptionStatus, minRole: 'customer', defaultSpan: 3, sizes: { md: 1, lg: 3, xl: 3 }, title: 'Subscription' },
  { id: 'order-status', component: OrderStatusChart, minRole: 'employee', defaultSpan: 3, sizes: { md: 1, lg: 3, xl: 3 }, title: 'Order Status' },
  { id: 'new-customers', component: NewCustomers, minRole: 'employee', defaultSpan: 3, sizes: { md: 1, lg: 3, xl: 3 }, title: 'New Customers' },
  { id: 'low-stock', component: LowStockAlert, minRole: 'employee', defaultSpan: 3, sizes: { md: 1, lg: 3, xl: 3 }, title: 'Low Stock' },
  { id: 'recent-orders', component: RecentOrders, minRole: 'employee', defaultSpan: 6, sizes: { md: 2, lg: 3, xl: 6 }, title: 'Recent Orders' },
  { id: 'activity', component: ActivityLog, minRole: 'employee', defaultSpan: 6, sizes: { md: 2, lg: 3, xl: 6 }, title: 'Activity Log' },
]
