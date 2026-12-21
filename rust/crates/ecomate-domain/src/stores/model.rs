//! Store connection types (Node stores/dto/stores.dto.ts,
//! stores.service.ts status vocabulary, store-flags.ts,
//! store-sync-scope.ts).

/// External store kinds (STORE_KINDS, exact).
pub const STORE_KINDS: [&str; 3] = ["WOOCOMMERCE", "SHOPIFY", "CUSTOM"];

/// Store connection status (Node `Store.status` strings).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreStatus {
    /// Created, not yet connected.
    Pending,
    /// Connected and syncing.
    Connected,
    /// Disconnected; mappings/credentials retained (BR-09, D9).
    Disconnected,
}

impl StoreStatus {
    /// Node string value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Connected => "CONNECTED",
            Self::Disconnected => "DISCONNECTED",
        }
    }

    /// Parse Node string; unknown yields None (never guessed).
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "PENDING" => Some(Self::Pending),
            "CONNECTED" => Some(Self::Connected),
            "DISCONNECTED" => Some(Self::Disconnected),
            _ => None,
        }
    }

    /// Disconnect retains binding/mappings/credentials, flips status
    /// only (Node D9); reconnect reuses the same row/fingerprint.
    pub fn can_transition_to(self, next: Self) -> bool {
        use StoreStatus::{Connected, Disconnected, Pending};
        matches!(
            (self, next),
            (Pending, Connected)
                | (Pending, Disconnected)
                | (Connected, Disconnected)
                | (Disconnected, Connected)
        )
    }
}

/// Runtime kill-switch flags (STORE_RUNTIME_FLAGS, exact order).
pub const STORE_RUNTIME_FLAGS: [&str; 11] = [
    "THIRD_PARTY_STORES_ENABLED",
    "store_sync_enabled",
    "store_product_sync_enabled",
    "store_product_import_enabled",
    "store_order_sync_enabled",
    "store_stock_sync_enabled",
    "store_order_push_enabled",
    "store_reconcile_enabled",
    "store_reconcile_widening_enabled",
    "store_stock_audit_enabled",
    "tracking_send_external_store_orders",
];

/// Default webhook body cap (STORE_WEBHOOK_MAX_BODY_BYTES_DEFAULT).
pub const STORE_WEBHOOK_MAX_BODY_BYTES_DEFAULT: u64 = 256 * 1024;

/// Per-scope sync toggles (`settings.syncScope`); None = unset =
/// enabled (only explicit false disables).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct StoreSyncScope {
    /// Products scope.
    pub products: Option<bool>,
    /// Orders scope.
    pub orders: Option<bool>,
    /// Stock scope.
    pub stock: Option<bool>,
}

/// Per-scope sync direction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncDirection {
    /// Both ways.
    Both,
    /// Pull only (external -> EcoMate).
    Pull,
    /// Push only (EcoMate -> external).
    Push,
}

impl SyncDirection {
    /// Push allowed unless pull-only.
    pub fn can_push(self) -> bool {
        self != Self::Pull
    }

    /// Pull allowed unless push-only.
    pub fn can_pull(self) -> bool {
        self != Self::Push
    }

    /// Parse Node string; anything else is unset.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "both" => Some(Self::Both),
            "pull" => Some(Self::Pull),
            "push" => Some(Self::Push),
            _ => None,
        }
    }
}

/// Resolved directions; defaults products/stock both, orders pull.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StoreSyncDirections {
    /// Products direction.
    pub products: SyncDirection,
    /// Orders direction.
    pub orders: SyncDirection,
    /// Stock direction.
    pub stock: SyncDirection,
}

impl Default for StoreSyncDirections {
    fn default() -> Self {
        Self {
            products: SyncDirection::Both,
            orders: SyncDirection::Pull,
            stock: SyncDirection::Both,
        }
    }
}

/// Why order sync is off for a store (Node OrderSyncSkipReason).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderSyncSkipReason {
    /// autoSyncEnabled === false (master switch wins).
    AutoSyncDisabled,
    /// settings.syncScope.orders === false.
    OrderSyncScopeDisabled,
    /// orders direction is push-only (cannot pull).
    OrderSyncDirectionDisabled,
}

impl OrderSyncSkipReason {
    /// Node string value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AutoSyncDisabled => "AUTO_SYNC_DISABLED",
            Self::OrderSyncScopeDisabled => "ORDER_SYNC_SCOPE_DISABLED",
            Self::OrderSyncDirectionDisabled => "ORDER_SYNC_DIRECTION_DISABLED",
        }
    }
}

/// Why product import (pull) is off (Node ProductImportSkipReason).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProductImportSkipReason {
    /// settings.syncScope.products === false.
    ProductSyncScopeDisabled,
    /// products direction is push-only.
    ProductSyncDirectionDisabled,
}

impl ProductImportSkipReason {
    /// Node string value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ProductSyncScopeDisabled => "PRODUCT_SYNC_SCOPE_DISABLED",
            Self::ProductSyncDirectionDisabled => "PRODUCT_SYNC_DIRECTION_DISABLED",
        }
    }
}

/// Why product sync (push) is off (Node ProductSyncSkipReason).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProductSyncSkipReason {
    /// autoSyncEnabled === false.
    AutoSyncDisabled,
    /// settings.syncScope.products === false.
    ProductSyncScopeDisabled,
    /// products direction is pull-only.
    ProductSyncDirectionDisabled,
}

impl ProductSyncSkipReason {
    /// Node string value.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AutoSyncDisabled => "AUTO_SYNC_DISABLED",
            Self::ProductSyncScopeDisabled => "PRODUCT_SYNC_SCOPE_DISABLED",
            Self::ProductSyncDirectionDisabled => "PRODUCT_SYNC_DIRECTION_DISABLED",
        }
    }
}
