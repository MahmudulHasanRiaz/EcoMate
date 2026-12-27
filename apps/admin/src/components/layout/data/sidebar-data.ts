import {
  LayoutDashboard, Monitor, ListTodo, Package, Palette, Gift, Ruler,
  Users, ShieldCheck, HelpCircle, Percent,
  RefreshCw, Truck, AlertTriangle, Coins, Settings, Upload, FileText,
  Building2, ShoppingCart, Receipt, Bell,
  Megaphone, UserPlus, UserCog, DollarSign, BookOpen, Store, ShieldAlert,
  Target, Plug, Wallet, BarChart3, CreditCard, CalendarDays,
  CalendarCheck, LifeBuoy, ScanLine, KeyRound, Clock, TrendingUp, Briefcase,
  MapPin, Globe, MonitorSmartphone, MessageCircle, Phone,
  MessagesSquare, ScrollText,
} from 'lucide-react'
import { type SidebarData, type NavItem } from '../types'
import { getPosUrl } from '@/lib/utils'

/**
 * Attach a section label to an item (presentational grouping only — the
 * route, feature and permission gates on the item are untouched). One
 * tenant brand accent colours the active item; sections carry no hue.
 */
function inSection(item: NavItem, label: string): NavItem {
  return { ...item, section: label }
}

/**
 * Final sidebar structure (regroup only — every route, feature gate and
 * permission gate below is unchanged from the previous layout):
 *
 * Operational: Dashboard
 *   Sell: Orders, Dispatch, Scanner, Customers
 *   Money: Payments, Refunds, Courier Settlement, Expenses, Accounting
 *   Catalog: Products
 *   Stock & Purchasing: Inventory, Suppliers, Purchase Orders
 *   Channels: Sales Channels (Overview/Website/Point of Sale/Messaging/Phone Call)
 *   Growth: Coupons & Discounts, Marketing, Marketing Attribution,
 *           Referrals, Landing Pages (outside Sales Channels)
 *   Tools: POS Terminal, Tasks, Blocked, Media Gallery
 * HR: Dashboard
 *   People: Performance, Employees, Careers
 *   Payroll: Payroll, Commissions
 *   Time: Leave, Attendance, Shifts
 *   System: Settings, Help
 * Admin (monitoring): Dashboard
 *   Insights: Analytics
 *   Access & Security: Security Dashboard, Blocking Settings, User Management
 *   Content: Pages, Store Locations, Product Catalogs
 *   System: Notifications, Billing & Plan
 * Footer: Settings (monitoring), Help Center (operational + monitoring)
 */
export const sidebarData: SidebarData = {
  user: { name: 'Admin', email: 'admin@ecomate.com', avatar: '/avatars/avatar.svg' },
  teams: [
    { name: 'Operational', logo: Package, plan: 'Day-to-Day Operations' },
    { name: 'Admin', logo: ShieldCheck, plan: 'Monitoring & Settings' },
  ],
  navGroups: [
    // ===== OPERATIONAL PANEL =====
    {
      title: '',
      panel: 'operational',
      items: [
        { title: 'Dashboard', url: '/op/overview', icon: LayoutDashboard },
        // ── Sell ──
        inSection({
          title: 'Orders', icon: ListTodo, feature: 'admin_orders',
          items: [
            { title: 'All Orders', url: '/op/orders' },
            { title: 'Returns', url: '/op/returns' },
            { title: 'Exchanges', url: '/op/exchanges' },
            { title: 'Incomplete Leads', url: '/op/orders/incomplete-leads', feature: 'admin_incomplete_orders' },
            { title: 'Reviews', url: '/op/reviews', feature: 'storefront_reviews' },
          ],
        }, 'Sell'),
        inSection({
          // Dispatch is courier work: admin_dispatch alone (plan
          // without admin_courier) must not surface the nav.
          title: 'Dispatch', icon: Truck, allFeatures: ['admin_dispatch', 'admin_courier'],
          items: [
            { title: 'Dispatch List', url: '/op/dispatch' },
            { title: 'Duplication Review', url: '/op/dispatch/duplicate-review' },
          ],
        }, 'Sell'),
        inSection({ title: 'Scanner', url: '/op/scanner', icon: ScanLine, feature: 'admin_barcode_search' }, 'Sell'),
        inSection({ title: 'Customers', url: '/op/customers', icon: Users, feature: 'admin_customers' }, 'Sell'),
        // ── Money (order money + finance) ──
        inSection({ title: 'Payments', url: '/op/payments', icon: Coins, feature: 'admin_payments' }, 'Money'),
        inSection({ title: 'Refunds', url: '/op/refunds', icon: RefreshCw, feature: 'admin_refunds' }, 'Money'),
        inSection({ title: 'Courier Settlement', url: '/op/courier-settlement', icon: Wallet, feature: 'admin_courier_settlement' }, 'Money'),
        inSection({
          title: 'Expenses', icon: Receipt, feature: 'admin_expenses',
          items: [
            { title: 'All Expenses', url: '/op/expenses' },
            { title: 'Categories', url: '/op/expense-categories' },
          ],
        }, 'Money'),
        inSection({
          title: 'Accounting', icon: BookOpen, feature: 'admin_accounting',
          items: [
            { title: 'Chart of Accounts', url: '/op/accounting' },
            { title: 'Journal Entries', url: '/op/accounting/journal-entries', permissions: ['view_accounting'] },
            { title: 'Reports', url: '/op/accounting/reports' },
          ],
        }, 'Money'),
        // ── Catalog ──
        inSection({
          title: 'Products', icon: Package, feature: 'admin_products',
          items: [
            { title: 'All Products', url: '/op/products' },
            { title: 'Store Availability', url: '/op/products/store-availability', feature: 'admin_stores' },
            { title: 'Combos', url: '/op/combos', icon: Gift, feature: 'admin_combos' },
            { title: 'Categories', url: '/op/categories' },
            { title: 'Brands', url: '/op/brands', feature: 'admin_brands' },
            { title: 'Tags', url: '/op/tags' },
            { title: 'Attributes', url: '/op/attributes', icon: Palette },
            { title: 'Size Charts', url: '/op/size-charts', icon: Ruler, feature: 'admin_size_charts' },
          ],
        }, 'Catalog'),
        // ── Stock & Purchasing ──
        inSection({
          title: 'Inventory', icon: AlertTriangle, feature: 'admin_inventory',
          items: [
            { title: 'Stock', url: '/op/inventory' },
            { title: 'Overview', url: '/op/inventory/overview' },
            { title: 'Adjustments', url: '/op/inventory/adjustments' },
            { title: 'Reservations', url: '/op/inventory/physical/reservations', feature: 'admin_advanced_inventory' },
            { title: 'Transfers', url: '/op/inventory/transfers', feature: 'admin_advanced_inventory' },
            { title: 'Valuation', url: '/op/inventory/valuation', feature: 'admin_inventory_valuation' },
            { title: 'Reports', url: '/op/inventory/reports' },
            { title: 'Reconciliation', url: '/op/inventory/reconciliation', feature: 'admin_advanced_inventory', permissions: ['run_stock_reconciliation'] },
            { title: 'Movement History', url: '/op/inventory/history' },
            { title: 'Warehouses', url: '/op/inventory/warehouses', feature: 'admin_warehouses' },
            { title: 'Bin Locations', url: '/op/inventory/bin-locations', feature: 'admin_warehouses' },
            { title: 'Warehouse Hierarchy', url: '/op/inventory/hierarchy', feature: 'admin_warehouses' },
          ],
        }, 'Stock & Purchasing'),
        inSection({ title: 'Suppliers', url: '/op/suppliers', icon: Building2, feature: 'admin_suppliers' }, 'Stock & Purchasing'),
        inSection({ title: 'Purchase Orders', url: '/op/purchases', icon: ShoppingCart, feature: 'admin_purchases' }, 'Stock & Purchasing'),
        // ── Channels (where the store sells; Landing Pages stays in Growth) ──
        inSection({
          // No parent feature: each channel carries its own gate, so a
          // POS-only or Inbox-only tenant still sees their channel here.
          // External-store providers (WooCommerce/Shopify/Custom) are
          // gated per-provider inside the connect dialog.
          title: 'Sales Channels', icon: Store,
          items: [
            { title: 'Overview', url: '/op/channels', icon: LayoutDashboard },
            { title: 'EcoMate Website', url: '/op/channels/website', icon: Globe, anyFeatures: ['storefront', 'admin_stores'] },
            { title: 'Point of Sale', url: '/op/channels/pos', icon: MonitorSmartphone, feature: 'pos_system' },
            { title: 'Messaging', url: '/op/channels/messaging', icon: MessageCircle, feature: 'admin_unified_inbox' },
            { title: 'Phone Call', url: '/op/channels/phone', icon: Phone },
          ],
        }, 'Channels'),
        // ── Growth ──
        inSection({ title: 'Coupons & Discounts', url: '/op/coupons', icon: Percent, feature: 'admin_coupons' }, 'Growth'),
        inSection({
          title: 'Marketing', icon: Megaphone, feature: 'admin_campaigns',
          items: [{ title: 'Campaigns', url: '/op/campaigns', icon: Megaphone }],
        }, 'Growth'),
        inSection({
          title: 'Marketing Attribution', icon: Target, feature: 'marketing_attribution', permissions: ['view_marketing', 'manage_marketing'],
          items: [
            { title: 'Dashboard', url: '/op/marketing', icon: LayoutDashboard },
            { title: 'Connections', url: '/op/marketing/connections', icon: Plug },
            { title: 'Ad Accounts', url: '/op/marketing/ad-accounts', icon: Monitor },
            { title: 'Campaigns', url: '/op/marketing/campaigns', icon: Megaphone },
            { title: 'Funding', url: '/op/marketing/funding', icon: Wallet },
            { title: 'Payments', url: '/op/marketing/payments', icon: CreditCard },
            { title: 'Attribution', url: '/op/marketing/attribution', icon: Target },
            { title: 'Reports', url: '/op/marketing/reports', icon: BarChart3 },
            { title: 'Help', url: '/op/marketing/help', icon: HelpCircle },
          ],
        }, 'Growth'),
        inSection({ title: 'Referrals', url: '/op/referrals', icon: UserPlus, feature: 'storefront_referral' }, 'Growth'),
        // Landing Pages is its own Growth item, NOT part of Sales Channels
        // (Boss decision; route unchanged).
        inSection({ title: 'Landing Pages', url: '/op/landing-pages', icon: FileText, feature: 'admin_landing_pages' }, 'Growth'),
        // ── Tools ──
        // Absolute POS origin (pos.xyz.com/pos), never a same-origin /pos:
        // on the admin host a relative link would 404 inside the admin app.
        // Opens in a new tab (external-link rendering in nav-group).
        // SSO: POS shares the Better Auth session cookie, so on the
        // tenant host (…/pos) staff land signed in — POS shows a loader
        // while the session resolves, never a login flash. A cross-
        // subdomain VITE_POS_URL (pos.*) cannot see the host-only cookie
        // and would need a backend one-time handoff endpoint (only
        // social/impersonation handoffs exist today) — do not point
        // VITE_POS_URL at another host until that lands.
        inSection({ title: 'POS Terminal', url: getPosUrl(), icon: Store, feature: 'pos_system' }, 'Tools'),
        inSection({ title: 'Tasks', url: '/op/tasks', icon: ListTodo, feature: 'admin_tasks' }, 'Tools'),
        inSection({ title: 'Blocked', url: '/op/blocked', icon: ShieldCheck, feature: 'admin_blocking' }, 'Tools'),
        inSection({ title: 'Media Gallery', url: '/op/media', icon: Monitor, feature: 'admin_media' }, 'Tools'),
      ],
    },
    // ===== HR MANAGEMENT PANEL =====
    {
      title: '',
      panel: 'hr',
      items: [
        { title: 'Dashboard', url: '/hr/overview', icon: LayoutDashboard, feature: 'admin_hr', permissions: ['view_hr'] },
        // ── People ──
        inSection({ title: 'Performance', url: '/hr/performance', icon: TrendingUp, feature: 'admin_hr', permissions: ['view_hr'] }, 'People'),
        inSection({
          title: 'Employees', icon: UserCog, feature: 'admin_employees', permissions: ['view_hr'],
          items: [
            { title: 'All Employees', url: '/hr/employees' },
            { title: 'Create Employee', url: '/hr/employees/create' },
            { title: 'Access Presets', url: '/hr/presets', feature: 'admin_access_presets', permissions: ['manage_presets'] },
            { title: 'Departments', url: '/hr/employees/departments', feature: 'admin_employees' },
            { title: 'Designations', url: '/hr/employees/designations' },
          ],
        }, 'People'),
        inSection({
          title: 'Careers', icon: Briefcase, feature: 'admin_hr_careers', permissions: ['view_hr'],
          items: [
            { title: 'Job Postings', url: '/hr/careers' },
            { title: 'Applications', url: '/hr/careers/applications' },
          ],
        }, 'People'),
        // ── Payroll ──
        inSection({ title: 'Payroll', url: '/hr/payroll', icon: DollarSign, feature: 'admin_payroll', permissions: ['view_hr'] }, 'Payroll'),
        inSection({ title: 'Commissions', url: '/hr/commissions', icon: Percent, feature: 'admin_payroll', permissions: ['view_hr'] }, 'Payroll'),
        // ── Time ──
        inSection({ title: 'Leave', url: '/hr/leave', icon: CalendarDays, feature: 'admin_hr', permissions: ['view_hr'] }, 'Time'),
        inSection({ title: 'Attendance', url: '/hr/attendance', icon: CalendarCheck, feature: 'admin_hr', permissions: ['manage_attendance'] }, 'Time'),
        inSection({ title: 'Shifts', url: '/hr/shifts', icon: Clock, feature: 'admin_hr', permissions: ['view_hr'] }, 'Time'),
        // ── System ──
        inSection({ title: 'Settings', url: '/hr/settings', icon: Settings, feature: 'admin_hr', permissions: ['manage_hr_settings'] }, 'System'),
        inSection({ title: 'Help', url: '/hr/help', icon: LifeBuoy, feature: 'admin_hr', permissions: ['view_hr'] }, 'System'),
      ],
    },
    // ===== UNIFIED INBOX PANEL =====
    // Add-on workspace: the sidebar stays minimal (Inbox only).
    // Channels / saved replies / auto replies / analytics live under
    // the bottom-corner settings gear in AppSidebar; their routes and
    // deep links are unchanged.
    {
      title: '',
      panel: 'inbox',
      items: [
        { title: 'Inbox', url: '/inbox', icon: MessagesSquare, feature: 'admin_unified_inbox', permissions: ['view_inbox'] },
      ],
    },
    // ===== MONITORING / ADMIN PANEL =====
    {
      title: '',
      panel: 'monitoring',
      items: [
        { title: 'Dashboard', url: '/mon/overview', icon: LayoutDashboard },
        // ── Insights ──
        inSection({
          title: 'Analytics', icon: BarChart3, feature: 'admin_analytics',
          items: [
            { title: 'Business Overview', url: '/mon/analytics' },
            { title: 'Sales & Orders', url: '/mon/analytics/sales' },
            { title: 'Products', url: '/mon/analytics/products' },
            { title: 'Customers', url: '/mon/analytics/customers' },
            { title: 'Marketing', url: '/mon/analytics/marketing' },
            { title: 'Inventory', url: '/mon/analytics/inventory' },
            { title: 'Expenses', url: '/mon/analytics/expenses' },
            { title: 'Help', url: '/mon/analytics/help' },
          ],
        }, 'Insights'),
        // ── Access & Security ──
        inSection({ title: 'Security Dashboard', url: '/mon/security', icon: ShieldAlert, permissions: ['view_security_dashboard'] }, 'Access & Security'),
        inSection({ title: 'Activity Logs', url: '/mon/activity-logs', icon: ScrollText, feature: 'admin_activity_logs', permissions: ['view_users'] }, 'Access & Security'),
        inSection({ title: 'Blocking Settings', url: '/mon/blocking-settings', icon: ShieldCheck, feature: 'admin_blocking' }, 'Access & Security'),
        // User administration lives here rather than under HR, since it governs
        // who can reach the app — not who is on payroll. Access Presets stay
        // under Employees in the HR panel, next to the employees they govern.
        // Gated by `view_users` (owner 2026-10-24): normal User Management is
        // for people WITHOUT the HR module, so it must never require view_hr.
        // The user list itself lives at /mon/users — HR has no duplicate.
        inSection({
          title: 'User Management', icon: Users, feature: 'admin_users', permissions: ['view_users'],
          items: [
            { title: 'All Users', url: '/mon/users' },
            { title: 'User Creation', url: '/mon/users/create' },
          ],
        }, 'Access & Security'),
        // ── Content ──
        // NOTE (Phase 8): the Backup & Restore nav entry was removed with the
        // tenant backup UI — backups are a platform/ops-only job now (the
        // tenant-facing backup endpoints dumped the whole shared DB).
        inSection({ title: 'Pages', url: '/mon/pages', icon: FileText, feature: 'admin_cms' }, 'Content'),
        inSection({ title: 'Store Locations', url: '/mon/settings/store-locations', icon: MapPin, feature: 'admin_cms' }, 'Content'),
        inSection({ title: 'Product Catalogs', url: '/mon/marketing/catalog', icon: Upload, feature: 'admin_product_feeds' }, 'Content'),
        // ── System ──
        inSection({ title: 'Notifications', url: '/mon/notifications', icon: Bell, feature: 'admin_notifications' }, 'System'),
        // Billing & Plan: permission-gated, not feature-gated — every
        // tenant has a plan, but only admin/superadmin (role default) or a
        // preset granting view/manage_billing may open it. The route
        // beforeLoad and the billing APIs enforce the same keys.
        inSection({ title: 'Billing & Plan', url: '/mon/subscription', icon: CreditCard, permissions: ['view_billing', 'manage_billing'] }, 'System'),
      ],
    },

    // ===== SHARED FOOTER =====
    {
      title: 'Secondary',
      items: [
        { title: 'Settings', url: '/mon/settings/general', icon: Settings, panel: 'monitoring', feature: 'admin_settings' },
        { title: 'Help Center', url: '/op/help-center', icon: HelpCircle, panel: 'operational' },
        { title: 'Help Center', url: '/mon/help-center', icon: HelpCircle, panel: 'monitoring' },
      ],
    },
  ],
}
