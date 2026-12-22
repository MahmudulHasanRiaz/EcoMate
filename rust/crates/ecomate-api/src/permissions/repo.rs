//! Permission catalogue data + tree/keys builders (Node
//! `permissions/permission-catalogue.ts`, main as fetched wave13).
//! 77 modules, 25 legacy keys, 302 catalogue entries — the same key
//! set as `guard::all_permissions()` (302), in catalogue order
//! (guard order is legacy-groups-first; `getKeys()` is this order).
use serde_json::{Value, json};

pub(super) struct Module {
    pub key: &'static str,
    pub label: &'static str,
    pub group: &'static str,
    pub feature: Option<&'static str>,
    pub crud: bool,
    pub extras: &'static [(&'static str, &'static str)],
}

/// Node CATALOGUE_MODULES, verbatim order.
pub(super) const MODULES: &[Module] = &[
    Module {
        key: "analytics",
        label: "Analytics",
        group: "DASHBOARD",
        feature: Some("admin_analytics"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "users",
        label: "Users",
        group: "USER_MGMT",
        feature: Some("admin_users"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "access_presets",
        label: "Access Presets",
        group: "USER_MGMT",
        feature: Some("admin_access_presets"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "permissions",
        label: "Permission Catalogue",
        group: "USER_MGMT",
        feature: None,
        crud: false,
        extras: &[("view", "View Permission Catalogue")],
    },
    Module {
        key: "customers",
        label: "Customers",
        group: "CUSTOMER",
        feature: Some("admin_customers"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "customer_addresses",
        label: "Customer Addresses",
        group: "CUSTOMER",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "customer_reviews",
        label: "Reviews",
        group: "CUSTOMER",
        feature: Some("storefront_reviews"),
        crud: true,
        extras: &[("approve", "Approve Reviews")],
    },
    Module {
        key: "employees",
        label: "Employees",
        group: "EMPLOYEE",
        feature: Some("admin_employees"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "departments",
        label: "Departments",
        group: "EMPLOYEE",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "designations",
        label: "Designations",
        group: "EMPLOYEE",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "employee_bank_accounts",
        label: "Employee Bank Accounts",
        group: "EMPLOYEE",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "orders",
        label: "Orders",
        group: "SALES",
        feature: Some("admin_orders"),
        crud: true,
        extras: &[
            ("assign", "Assign Orders"),
            ("change_status", "Change Order Status"),
            ("apply_discount", "Apply Discounts"),
            ("refund", "Refund Orders"),
            ("trash", "Trash Orders"),
            ("book_courier", "Book Courier"),
        ],
    },
    Module {
        key: "pos",
        label: "POS",
        group: "SALES",
        feature: Some("admin_pos"),
        crud: false,
        extras: &[
            ("manage_pos_sessions", "Manage POS Sessions"),
            ("view_pos_analytics", "View POS Analytics"),
        ],
    },
    Module {
        key: "packing",
        label: "Packing",
        group: "SALES",
        feature: Some("admin_packing"),
        crud: false,
        extras: &[("manage_packing", "Manage Packing")],
    },
    Module {
        key: "checkout_leads",
        label: "Checkout Leads",
        group: "SALES",
        feature: Some("admin_leads"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "refunds",
        label: "Refunds",
        group: "SALES",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "payments",
        label: "Payments",
        group: "SALES",
        feature: None,
        crud: true,
        extras: &[("approve", "Approve payment verifications")],
    },
    Module {
        key: "gateways",
        label: "Payment Gateways",
        group: "SALES",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "accounts",
        label: "Accounts",
        group: "SALES",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "accounting",
        label: "Accounting",
        group: "SALES",
        feature: None,
        crud: false,
        extras: &[
            ("view", "View Accounting"),
            ("post_journal", "Post Journal Entries"),
        ],
    },
    Module {
        key: "commissions",
        label: "Commissions",
        group: "SALES",
        feature: Some("admin_commissions"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "external_stores",
        label: "External Stores",
        group: "SALES",
        feature: Some("admin_stores"),
        crud: false,
        extras: &[("import_products", "Import Products from External Stores")],
    },
    Module {
        key: "hr",
        label: "HR Dashboard",
        group: "HR",
        feature: Some("admin_hr"),
        crud: false,
        extras: &[("view", "View HR")],
    },
    Module {
        key: "payroll",
        label: "Payroll",
        group: "HR",
        feature: Some("admin_payroll"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "hr_leave",
        label: "Leave",
        group: "HR",
        feature: Some("admin_hr"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "hr_schedule",
        label: "Schedules",
        group: "HR",
        feature: Some("admin_hr"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "hr_shifts",
        label: "Shifts",
        group: "HR",
        feature: Some("admin_hr"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "hr_attendance",
        label: "Attendance",
        group: "HR",
        feature: Some("admin_hr"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "hr_attendance_devices",
        label: "Attendance Devices",
        group: "HR",
        feature: Some("admin_hr"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "hr_settings",
        label: "HR Settings",
        group: "HR",
        feature: Some("admin_hr"),
        crud: false,
        extras: &[],
    },
    Module {
        key: "hr_ledgers",
        label: "HR Ledgers",
        group: "HR",
        feature: Some("admin_hr"),
        crud: false,
        extras: &[("view", "View HR Ledgers")],
    },
    Module {
        key: "careers",
        label: "Careers",
        group: "HR",
        feature: Some("admin_hr_careers"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "products",
        label: "Products",
        group: "INVENTORY",
        feature: Some("admin_products"),
        crud: true,
        extras: &[("manage_stock", "Manage Stock")],
    },
    Module {
        key: "categories",
        label: "Categories",
        group: "INVENTORY",
        feature: Some("admin_products"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "brands",
        label: "Brands",
        group: "INVENTORY",
        feature: Some("admin_products"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "tags",
        label: "Tags",
        group: "INVENTORY",
        feature: Some("admin_products"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "attributes",
        label: "Attributes",
        group: "INVENTORY",
        feature: Some("admin_products"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "combos",
        label: "Combos",
        group: "INVENTORY",
        feature: Some("admin_products"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "size_charts",
        label: "Size Charts",
        group: "INVENTORY",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "warehouses",
        label: "Warehouses",
        group: "INVENTORY",
        feature: Some("admin_inventory"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "inventory",
        label: "Stock & Transfers",
        group: "INVENTORY",
        feature: Some("admin_inventory"),
        crud: true,
        extras: &[
            ("approve_transfer", "Approve Transfers"),
            ("adjust_stock", "Adjust Physical Stock"),
        ],
    },
    Module {
        key: "suppliers",
        label: "Suppliers",
        group: "INVENTORY",
        feature: Some("admin_purchases"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "purchases",
        label: "Purchases",
        group: "INVENTORY",
        feature: Some("admin_purchases"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "opening_balances",
        label: "Opening Balances",
        group: "INVENTORY",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "shipment",
        label: "Shipments",
        group: "FULFILMENT",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "shipping",
        label: "Shipping Methods",
        group: "FULFILMENT",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "delivery_areas",
        label: "Delivery Areas",
        group: "FULFILMENT",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "dispatch",
        label: "Dispatch",
        group: "FULFILMENT",
        feature: Some("admin_dispatch"),
        crud: false,
        extras: &[("manage_dispatch", "Manage Dispatch")],
    },
    Module {
        key: "couriers",
        label: "Couriers",
        group: "FULFILMENT",
        feature: Some("admin_couriers"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "courier_settlement",
        label: "Courier Settlement",
        group: "FULFILMENT",
        feature: Some("admin_courier_settlement"),
        crud: false,
        extras: &[
            ("view", "View Courier Settlement"),
            ("import", "Import Courier Settlement"),
            ("finalize", "Finalize Courier Settlement"),
            ("adjust", "Adjust Courier Settlement"),
        ],
    },
    Module {
        key: "tracking",
        label: "Order Tracking",
        group: "FULFILMENT",
        feature: None,
        crud: false,
        extras: &[
            ("view", "View Order Tracking"),
            ("manage_tracking_policy", "Manage Tracking Policy"),
            ("replay_tracking", "Replay Tracking Events"),
        ],
    },
    Module {
        key: "rtn",
        label: "Returns (RTO)",
        group: "FULFILMENT",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "exchange",
        label: "Exchange Orders",
        group: "FULFILMENT",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "cod_mismatch",
        label: "COD Mismatches",
        group: "FULFILMENT",
        feature: None,
        crud: false,
        extras: &[
            ("view", "View COD Mismatches"),
            ("resolve", "Resolve COD Mismatches"),
        ],
    },
    Module {
        key: "campaigns",
        label: "Campaigns",
        group: "MARKETING",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "coupons",
        label: "Coupons",
        group: "MARKETING",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "discounts",
        label: "Discounts",
        group: "MARKETING",
        feature: Some("admin_discount_campaigns"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "landing_pages",
        label: "Landing Pages",
        group: "MARKETING",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "cms_pages",
        label: "CMS Pages",
        group: "MARKETING",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "referrals",
        label: "Referrals",
        group: "MARKETING",
        feature: Some("storefront_referral"),
        crud: true,
        extras: &[],
    },
    Module {
        key: "sales_channel",
        label: "Sales Channels",
        group: "MARKETING",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "inbox",
        label: "Unified Inbox",
        group: "MARKETING",
        feature: Some("admin_unified_inbox"),
        crud: true,
        extras: &[
            ("assign", "Assign Inbox Conversations"),
            ("manage_channels", "Manage Inbox Channels"),
        ],
    },
    Module {
        key: "marketing",
        label: "Marketing Attribution",
        group: "MARKETING",
        feature: Some("marketing_attribution"),
        crud: false,
        extras: &[
            ("view", "View Marketing Attribution"),
            ("manage", "Manage Ad Accounts & Campaigns"),
        ],
    },
    Module {
        key: "expenses",
        label: "Expenses",
        group: "MARKETING",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "expense_categories",
        label: "Expense Categories",
        group: "MARKETING",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "financial_periods",
        label: "Financial Periods",
        group: "MARKETING",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "system_settings",
        label: "System Settings",
        group: "SETTINGS",
        feature: None,
        crud: true,
        extras: &[("modify_integrations", "Modify Integrations")],
    },
    Module {
        key: "auth_settings",
        label: "Authentication Settings",
        group: "SETTINGS",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "block_settings",
        label: "Blocking Settings",
        group: "SETTINGS",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "blocked_entries",
        label: "Blocked Entries",
        group: "SETTINGS",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "tasks",
        label: "Tasks",
        group: "SETTINGS",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "notifications",
        label: "Notifications",
        group: "SETTINGS",
        feature: None,
        crud: true,
        extras: &[],
    },
    Module {
        key: "media",
        label: "Media Library",
        group: "SETTINGS",
        feature: None,
        crud: true,
        extras: &[("maintain", "Maintain Media")],
    },
    Module {
        key: "backup",
        label: "Backup",
        group: "SETTINGS",
        feature: None,
        crud: false,
        extras: &[("manage_backup", "Manage Backups")],
    },
    Module {
        key: "import",
        label: "Data Import",
        group: "SETTINGS",
        feature: None,
        crud: false,
        extras: &[("run_import", "Run Imports")],
    },
    Module {
        key: "security",
        label: "Security",
        group: "SETTINGS",
        feature: None,
        crud: false,
        extras: &[("view_security_dashboard", "View Security Dashboard")],
    },
    Module {
        key: "billing",
        label: "Billing & Plan",
        group: "SETTINGS",
        feature: None,
        crud: false,
        extras: &[
            ("view", "View Billing & Plan"),
            ("manage", "Manage Billing & Plan"),
        ],
    },
];

/// Node LEGACY_PERMISSION_KEYS + LEGACY_DETAILS (key, label, module).
/// Entries whose key is already generated by a module extra are
/// filtered out at build time, exactly as Node LEGACY_ENTRIES.
pub(super) const LEGACY: &[(&str, &str, &str)] = &[
    (
        "view_financial_summary",
        "View Financial Summary",
        "analytics",
    ),
    ("manage_designations", "Manage Designations", "designations"),
    ("manage_presets", "Manage Access Presets", "access_presets"),
    ("refund_orders", "Refund Orders", "orders"),
    ("apply_discounts", "Apply Discounts", "orders"),
    ("manage_employees", "Manage Employees", "employees"),
    ("manage_payroll", "Manage Payroll", "payroll"),
    ("manage_commissions", "Manage Commissions", "commissions"),
    ("manage_leave", "Manage Leave", "hr_leave"),
    ("manage_schedule", "Manage Schedule", "hr_schedule"),
    ("manage_attendance", "Manage Attendance", "hr_attendance"),
    ("manage_hr_settings", "Manage HR Settings", "hr_settings"),
    (
        "manage_attendance_devices",
        "Manage Attendance Devices",
        "hr_attendance_devices",
    ),
    (
        "manage_attendance_adjustments",
        "Manage Attendance Adjustments",
        "hr_attendance",
    ),
    (
        "import_courier_settlement",
        "Import Courier Settlement",
        "courier_settlement",
    ),
    (
        "finalize_courier_settlement",
        "Finalize Courier Settlement",
        "courier_settlement",
    ),
    (
        "adjust_courier_settlement",
        "Adjust Courier Settlement",
        "courier_settlement",
    ),
    ("manage_stock", "Manage Stock", "inventory"),
    (
        "modify_integrations",
        "Modify Integrations",
        "system_settings",
    ),
    ("run_import", "Run Imports", "import"),
    (
        "view_security_dashboard",
        "View Security Dashboard",
        "security",
    ),
    (
        "run_stock_reconciliation",
        "Run Stock Reconciliation",
        "inventory",
    ),
    ("manage_packing", "Manage Packing", "packing"),
    ("manage_pos_sessions", "Manage POS Sessions", "pos"),
    ("view_pos_analytics", "View POS Analytics", "pos"),
];

const CRUD_VERBS: &[(&str, &str)] = &[
    ("view", "View"),
    ("create", "Create"),
    ("edit", "Edit"),
    ("delete", "Delete"),
];

struct Entry {
    key: String,
    label: String,
    module: &'static str,
}

/// Node PERMISSION_CATALOGUE: generated CRUD/extras per module in
/// module order, then non-generated legacy entries.
fn entries() -> Vec<Entry> {
    let mut out: Vec<Entry> = Vec::with_capacity(302);
    for m in MODULES {
        if m.crud {
            for (verb, label) in CRUD_VERBS {
                out.push(Entry {
                    key: format!("{verb}_{}", m.key),
                    label: format!("{label} {}", m.label),
                    module: m.key,
                });
            }
        }
        for (verb, label) in m.extras {
            out.push(Entry {
                key: format!("{verb}_{}", m.key),
                label: (*label).to_string(),
                module: m.key,
            });
        }
    }
    for (key, label, module) in LEGACY {
        if !out.iter().any(|e| e.key == *key) {
            out.push(Entry {
                key: (*key).to_string(),
                label: (*label).to_string(),
                module,
            });
        }
    }
    out
}

/// Node getAllCatalogueKeys().
pub(super) fn catalogue_keys() -> Vec<String> {
    entries().into_iter().map(|e| e.key).collect()
}

/// Node getCatalogueTree(): modules with >=1 permission, legacy
/// entries folded into their module; feature null when absent.
pub(super) fn catalogue_tree() -> Value {
    let all = entries();
    let groups: Vec<Value> = MODULES
        .iter()
        .map(|m| {
            let permissions: Vec<Value> = all
                .iter()
                .filter(|e| e.module == m.key)
                .map(|e| json!({"key": e.key, "label": e.label}))
                .collect();
            json!({
                "key": m.key,
                "label": m.label,
                "group": m.group,
                "feature": m.feature,
                "permissions": permissions,
            })
        })
        .filter(|g| g["permissions"].as_array().is_some_and(|p| !p.is_empty()))
        .collect();
    Value::Array(groups)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn catalogue_is_302_unique_keys_matching_guard_set() {
        let keys = catalogue_keys();
        assert_eq!(keys.len(), 302);
        let mut sorted = keys.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), 302);
        // Same set as the guard catalogue (order differs by design).
        let mut guard = crate::guard::all_permissions();
        guard.sort();
        assert_eq!(sorted, guard);
        assert_eq!(keys[0], "view_analytics");
        assert_eq!(keys[301], "view_pos_analytics");
    }

    #[test]
    fn tree_has_all_77_modules_with_legacy_folded_in() {
        let tree = catalogue_tree();
        let groups = tree.as_array().unwrap();
        assert_eq!(groups.len(), 77);
        // hr_settings has no CRUD/extras; only legacy
        // manage_hr_settings keeps it in the tree.
        let hr = groups.iter().find(|g| g["key"] == "hr_settings").unwrap();
        assert_eq!(hr["permissions"].as_array().unwrap().len(), 1);
        assert_eq!(hr["permissions"][0]["key"], "manage_hr_settings");
        assert_eq!(hr["feature"], "admin_hr");
        let total: usize = groups
            .iter()
            .map(|g| g["permissions"].as_array().unwrap().len())
            .sum();
        assert_eq!(total, 302);
    }
}
