import {
  LayoutDashboard, Monitor, ListTodo, Package, Palette, Gift, Ruler,
  Users, ShieldCheck, HelpCircle, Percent,
  RefreshCw, Truck, AlertTriangle, Coins, Settings, Upload, FileText,
  Building2, ShoppingCart, Receipt,
  Megaphone, UserPlus, UserCog, DollarSign, BookOpen, Store, ShieldAlert,
  Target, Plug, Wallet, BarChart3, CreditCard, CalendarDays,
  CalendarCheck, LifeBuoy, ScanLine, Clock, TrendingUp, Briefcase,
  MapPin, Globe, MonitorSmartphone, MessageCircle, Phone,
  MessagesSquare, ScrollText, Bookmark, Boxes, PauseCircle, CheckCircle2,
} from 'lucide-react'
import { type SidebarData, type NavItem } from '../types'

function inSection(item: NavItem, label: string): NavItem {
  return { ...item, section: label }
}

/**
 * Workspace mapping (Boss-approved preview, 2026-12-30; implemented
 * 2026-12-31). Regroup only: every route is unchanged and every item
 * keeps its exact previous feature / permission gate, so a plan or
 * preset without the module hides the item at its new home exactly
 * as it did at the old one (hide, never lock).
 *
 * Operational: Dashboard | Sell | Money | Catalog | Stock & Purchasing | Tools
 * Admin: Dashboard, Analytics | Sales Channels | Growth | Finance |
 *        Content | Business | Access & Security | footer Billing/Settings/Help
 * HR Management: Dashboard | People | Time | Payroll | Settings/Help
 * Unified Inbox: Inbox, Saved Replies, Analytics & Performance
 *        (Channels/Auto Replies stay in the settings gear)
 * Packing Workspace: Queue, Packing Hold, Packed (one page, tab links)
 *
 * Not yet in the app, so no dead menu is shown for them: Blog Posts /
 * Post Categories (tenant blog feature does not exist yet).
 * Dedicated Media Library entries open the one Media Gallery locked
 * to their folder (?folder=…); Central is Admin > Content.
 */
export const sidebarData: SidebarData = {
  user: { name: 'Admin', email: 'admin@ecomate.com', avatar: '/avatars/avatar.svg' },
  teams: [
    { name: 'Operational', logo: Package, plan: 'Day-to-Day Operations' },
    { name: 'Admin', logo: ShieldCheck, plan: 'Monitoring & Settings' },
  ],
  navGroups: [
    // ===== OPERATIONAL =====
    {
      title: '',
      panel: 'operational',
      items: [
        { title: 'Dashboard', url: '/op/overview', icon: LayoutDashboard },
        inSection({
          title: 'Orders', icon: ListTodo, feature: 'admin_orders',
          items: [
            { title: 'All Orders', url: '/op/orders' },
            { title: 'Returns', url: '/op/returns' },
            { title: 'Exchanges', url: '/op/exchanges' },
            { title: 'Incomplete Leads', url: '/op/orders/incomplete-leads', feature: 'admin_incomplete_orders' },
          ],
        }, 'Sell'),
        inSection({
          title: 'Dispatch', icon: Truck, allFeatures: ['admin_dispatch', 'admin_courier'],
          items: [
            { title: 'Dispatch List', url: '/op/dispatch' },
            { title: 'Duplication Review', url: '/op/dispatch/duplicate-review' },
          ],
        }, 'Sell'),
        inSection({ title: 'Scanner', url: '/op/scanner', icon: ScanLine, feature: 'admin_barcode_search' }, 'Sell'),
        inSection({ title: 'Customers', url: '/op/customers', icon: Users, feature: 'admin_customers' }, 'Sell'),
        inSection({ title: 'Payments', url: '/op/payments', icon: Coins, feature: 'admin_payments' }, 'Money'),
        inSection({ title: 'Refunds', url: '/op/refunds', icon: RefreshCw, feature: 'admin_refunds' }, 'Money'),
        inSection({ title: 'Courier Settlement', url: '/op/courier-settlement', icon: Wallet, feature: 'admin_courier_settlement' }, 'Money'),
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
        // Dedicated library: locked to the Products folder. Gated by
        // admin_media alone — product media must work with no website.
        inSection({ title: 'Media Library', url: '/op/media?folder=products', icon: Monitor, feature: 'admin_media' }, 'Catalog'),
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
        inSection({ title: 'Tasks', url: '/op/tasks', icon: ListTodo, feature: 'admin_tasks' }, 'Tools'),
      ],
    },
    // ===== ADMIN =====
    {
      title: '',
      panel: 'monitoring',
      items: [
        { title: 'Dashboard', url: '/mon/overview', icon: LayoutDashboard },
        {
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
        },
        // Sales Channels IS the group (no separate Channels group).
        // No parent feature: each channel keeps its own gate.
        inSection({ title: 'Overview', url: '/op/channels', icon: LayoutDashboard }, 'Sales Channels'),
        inSection({
          title: 'Website', icon: Globe, anyFeatures: ['storefront', 'admin_stores'],
          items: [
            { title: 'Website', url: '/op/channels/website', icon: Globe, anyFeatures: ['storefront', 'admin_stores'] },
            { title: 'Pages', url: '/mon/pages', icon: FileText, feature: 'admin_cms' },
          ],
        }, 'Sales Channels'),
        inSection({ title: 'Messaging', url: '/op/channels/messaging', icon: MessageCircle, feature: 'admin_unified_inbox' }, 'Sales Channels'),
        inSection({ title: 'Phone Call', url: '/op/channels/phone', icon: Phone }, 'Sales Channels'),
        inSection({ title: 'Point of Sale', url: '/op/channels/pos', icon: MonitorSmartphone, feature: 'pos_system' }, 'Sales Channels'),
        inSection({ title: 'Media Library', url: '/op/media?folder=websites', icon: Monitor, feature: 'admin_media' }, 'Sales Channels'),
        // Growth
        inSection({ title: 'Reviews', url: '/op/reviews', icon: MessagesSquare, feature: 'storefront_reviews' }, 'Growth'),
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
        inSection({
          title: 'Landing Pages', icon: FileText,
          items: [
            { title: 'Landing Pages', url: '/op/landing-pages', icon: FileText, feature: 'admin_landing_pages' },
            { title: 'Media Library', url: '/op/media?folder=landing-pages', icon: Monitor, feature: 'admin_media' },
          ],
        }, 'Growth'),
        inSection({ title: 'Product Catalogs', url: '/mon/marketing/catalog', icon: Upload, feature: 'admin_product_feeds' }, 'Growth'),
        // Finance
        inSection({
          title: 'Expenses', icon: Receipt, feature: 'admin_expenses',
          items: [
            { title: 'All Expenses', url: '/op/expenses' },
            { title: 'Categories', url: '/op/expense-categories' },
          ],
        }, 'Finance'),
        inSection({
          title: 'Accounting', icon: BookOpen, feature: 'admin_accounting',
          items: [
            { title: 'Chart of Accounts', url: '/op/accounting' },
            { title: 'Journal Entries', url: '/op/accounting/journal-entries', permissions: ['view_accounting'] },
            { title: 'Reports', url: '/op/accounting/reports' },
          ],
        }, 'Finance'),
        // Content: Central media library (all folders). Blog Posts /
        // Post Categories land here when the tenant blog feature exists.
        inSection({ title: 'Media Gallery', url: '/op/media', icon: Monitor, feature: 'admin_media' }, 'Content'),
        // Business
        inSection({ title: 'Store Locations', url: '/mon/settings/store-locations', icon: MapPin, feature: 'admin_cms' }, 'Business'),
        // Access & Security
        inSection({ title: 'Security Dashboard', url: '/mon/security', icon: ShieldAlert, permissions: ['view_security_dashboard'] }, 'Access & Security'),
        inSection({ title: 'Activity Logs', url: '/mon/activity-logs', icon: ScrollText, feature: 'admin_activity_logs', permissions: ['view_users'] }, 'Access & Security'),
        inSection({ title: 'Blocking Settings', url: '/mon/blocking-settings', icon: ShieldCheck, feature: 'admin_blocking' }, 'Access & Security'),
        inSection({ title: 'Blocked', url: '/op/blocked', icon: ShieldCheck, feature: 'admin_blocking' }, 'Access & Security'),
        inSection({
          title: 'User Management', icon: Users, feature: 'admin_users', permissions: ['view_users'],
          items: [
            { title: 'All Users', url: '/mon/users' },
            { title: 'User Creation', url: '/mon/users/create' },
            // Link only: Access Presets live in HR > Employees (HR-module
            // advanced access for listed employees). This entry keeps the
            // same feature + permission gate, so it hides without them.
            { title: 'Access Presets', url: '/hr/presets', feature: 'admin_access_presets', permissions: ['manage_presets'] },
          ],
        }, 'Access & Security'),
      ],
    },
    // ===== HR MANAGEMENT =====
    {
      title: '',
      panel: 'hr',
      items: [
        { title: 'Dashboard', url: '/hr/overview', icon: LayoutDashboard, feature: 'admin_hr', permissions: ['view_hr'] },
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
        // HR media: employee documents/CV/photos + career images.
        // Requires media + HR module + HR permission (all three).
        inSection({ title: 'Media Library', url: '/op/media?folder=hr', icon: Monitor, allFeatures: ['admin_media', 'admin_hr'], permissions: ['view_hr'] }, 'People'),
        inSection({ title: 'Leave', url: '/hr/leave', icon: CalendarDays, feature: 'admin_hr', permissions: ['view_hr'] }, 'Time'),
        inSection({ title: 'Attendance', url: '/hr/attendance', icon: CalendarCheck, feature: 'admin_hr', permissions: ['manage_attendance'] }, 'Time'),
        inSection({ title: 'Shifts', url: '/hr/shifts', icon: Clock, feature: 'admin_hr', permissions: ['view_hr'] }, 'Time'),
        inSection({ title: 'Payroll', url: '/hr/payroll', icon: DollarSign, feature: 'admin_payroll', permissions: ['view_hr'] }, 'Payroll'),
        inSection({ title: 'Commissions', url: '/hr/commissions', icon: Percent, feature: 'admin_payroll', permissions: ['view_hr'] }, 'Payroll'),
        { title: 'Settings', url: '/hr/settings', icon: Settings, feature: 'admin_hr', permissions: ['manage_hr_settings'] },
        { title: 'Help', url: '/hr/help', icon: LifeBuoy, feature: 'admin_hr', permissions: ['view_hr'] },
      ],
    },
    // ===== UNIFIED INBOX =====
    // Saved Replies + Analytics & Performance are daily/report menus,
    // not Settings. Channels/Auto Replies stay in the settings gear.
    // No Media Library menu here (noise rule).
    {
      title: '',
      panel: 'inbox',
      items: [
        { title: 'Inbox', url: '/inbox', icon: MessagesSquare, feature: 'admin_unified_inbox', permissions: ['view_inbox'] },
        { title: 'Saved Replies', url: '/inbox/saved-replies', icon: Bookmark, feature: 'admin_unified_inbox', permissions: ['view_inbox'] },
        { title: 'Analytics & Performance', url: '/inbox/performance', icon: TrendingUp, feature: 'admin_unified_inbox', permissions: ['view_inbox'] },
      ],
    },
    // ===== PACKING WORKSPACE =====
    // One page (/op/packing), three status tabs.
    {
      title: '',
      panel: 'packing',
      items: [
        { title: 'Queue', url: '/op/packing?tab=queue', icon: Boxes, feature: 'admin_packing' },
        { title: 'Packing Hold', url: '/op/packing?tab=held', icon: PauseCircle, feature: 'admin_packing' },
        { title: 'Packed', url: '/op/packing?tab=packed', icon: CheckCircle2, feature: 'admin_packing' },
      ],
    },
    // ===== FOOTER (no group name shown) =====
    {
      title: 'Footer',
      items: [
        { title: 'Billing & Plan', url: '/mon/subscription', icon: CreditCard, panel: 'monitoring', permissions: ['view_billing', 'manage_billing'] },
        { title: 'Settings', url: '/mon/settings/general', icon: Settings, panel: 'monitoring', feature: 'admin_settings' },
        { title: 'Help Center', url: '/op/help-center', icon: HelpCircle, panel: 'operational' },
        { title: 'Help Center', url: '/mon/help-center', icon: HelpCircle, panel: 'monitoring' },
      ],
    },
  ],
}
