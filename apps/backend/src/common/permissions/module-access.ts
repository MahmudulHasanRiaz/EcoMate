/**
 * Module-access marks for tenants WITHOUT HR / employee management
 * (Boss decision 2026-12-02, multi-app plan §4).
 *
 * Normal User Management shows three toggle options beside the
 * Owner/Admin/Employee roles — Packing Assistant, POS Manager, Order
 * Manager. The marks are stored on the staff row
 * (`UserProfile.moduleAccess`, values below) and resolved into
 * permission keys by `computeEffectivePermissions`: any mark means the
 * user gets ONLY the marked module(s), not normal employee access.
 *
 * Permission keys stay snake_case (catalogue convention) — dotted keys
 * would strip live grants. `manage_packing`, `manage_pos_sessions` and
 * `view_pos_analytics` are declared verbatim in the permission
 * catalogue's legacy-key list so `sanitizePermissions` recognises them.
 */

export const MODULE_ACCESS_VALUES = ['packing', 'pos', 'orders'] as const;

export type ModuleAccess = (typeof MODULE_ACCESS_VALUES)[number];

/** Toggle options as shown in normal User Management. */
export const MODULE_ACCESS_OPTIONS: readonly {
  value: ModuleAccess;
  label: string;
}[] = [
  { value: 'packing', label: 'Packing Assistant' },
  { value: 'pos', label: 'POS Manager' },
  { value: 'orders', label: 'Order Manager' },
];

/**
 * Permission keys each marked module grants. Deliberately module-level
 * only: finer capabilities (order refunds, discounts) stay grantable
 * through HR presets, not through these toggles.
 */
export const MODULE_PERMISSION_KEYS: Record<ModuleAccess, readonly string[]> =
  {
    packing: ['manage_packing'],
    pos: ['manage_pos_sessions', 'view_pos_analytics'],
    orders: [
      'view_orders',
      'edit_orders',
      'assign_orders',
      'change_status_orders',
      'book_courier_orders',
    ],
  };

/**
 * Coerce a stored module-access value to a clean, deduplicated list.
 * Unknown values are dropped — a malformed row must degrade to "no
 * marks", never crash the per-request permission computation.
 */
export function sanitizeModuleAccess(value: unknown): ModuleAccess[] {
  if (!Array.isArray(value)) return [];
  const out: ModuleAccess[] = [];
  for (const entry of value) {
    if (
      typeof entry === 'string' &&
      (MODULE_ACCESS_VALUES as readonly string[]).includes(entry) &&
      !out.includes(entry as ModuleAccess)
    ) {
      out.push(entry as ModuleAccess);
    }
  }
  return out;
}

/** Permission keys granted by a set of module marks, in option order. */
export function permissionsForModuleAccess(value: unknown): string[] {
  const marks = sanitizeModuleAccess(value);
  const out: string[] = [];
  for (const option of MODULE_ACCESS_OPTIONS) {
    if (!marks.includes(option.value)) continue;
    for (const key of MODULE_PERMISSION_KEYS[option.value]) {
      if (!out.includes(key)) out.push(key);
    }
  }
  return out;
}
