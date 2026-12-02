/**
 * Staff roles assignable when creating or editing a user account.
 *
 * Single source of truth for the admin UI. `manager` was consolidated into
 * `employee` (the `manager` enum value no longer exists); `customer` is kept
 * so the users screen can still display and filter storefront accounts, but it
 * is not a staff role — a customer can never sign in to the admin app.
 */
export const USER_ROLES = [
  { value: 'superadmin', label: 'Super Admin' },
  { value: 'admin', label: 'Admin' },
  { value: 'employee', label: 'Employee' },
  { value: 'cashier', label: 'Cashier' },
  { value: 'packing_assistant', label: 'Packing Assistant' },
  { value: 'customer', label: 'Customer' },
] as const

/** Roles that can actually hold admin-application access. */
export const STAFF_ROLES = USER_ROLES.filter(
  (r) => r.value !== 'customer'
).map((r) => r.value) as readonly string[]

/**
 * Role options for NORMAL User Management (multi-app plan §4, Boss
 * 2026-12-02): only Owner / Admin / Employee. `superadmin` is the
 * backend value for the org Owner, shown as "Owner" here. Legacy
 * cashier/packing_assistant accounts keep working through module
 * access compatibility, but those roles are no longer assignable;
 * `customer` is display/filter-only, never assignable.
 */
export const STAFF_ROLE_OPTIONS = [
  { value: 'superadmin', label: 'Owner' },
  { value: 'admin', label: 'Admin' },
  { value: 'employee', label: 'Employee' },
] as const

/**
 * Module-access toggles shown in normal User Management ONLY for
 * tenants without HR/employee management (HR tenants grant access
 * through presets and never see these).
 */
export const MODULE_ACCESS_OPTIONS = [
  { value: 'packing', label: 'Packing Assistant' },
  { value: 'pos', label: 'POS Manager' },
  { value: 'orders', label: 'Order Manager' },
] as const

export const USER_ROLE_LABELS: Record<string, string> = Object.fromEntries(
  USER_ROLES.map((r) => [r.value, r.label])
)