//! External stores (WooCommerce/Shopify/custom bridge): connection
//! state, runtime flags, identity, sync scope/direction (Batch 6
//! lane C). Node evidence (main 69d487c): stores/store-flags.ts,
//! store-identity.ts, store-sync-scope.ts, dto/stores.dto.ts,
//! stores.service.ts status vocabulary. Sync engines, OAuth,
//! webhooks intake and SQL legs remain (coverage doc).

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::StoresError;
pub use model::{
    OrderSyncSkipReason, ProductImportSkipReason, ProductSyncSkipReason, STORE_KINDS,
    STORE_RUNTIME_FLAGS, STORE_WEBHOOK_MAX_BODY_BYTES_DEFAULT, StoreStatus, StoreSyncDirections,
    StoreSyncScope, SyncDirection,
};
pub use rules::{
    Env, external_store_tracking_enabled, identity_fingerprint, is_flag_on, is_order_sync_allowed,
    normalise_domain, order_push_enabled, order_sync_enabled, order_sync_skip_reason,
    product_import_enabled, product_import_skip_reason, product_sync_enabled,
    product_sync_skip_reason, read_sync_direction, read_sync_scope, reconcile_enabled,
    reconcile_widening_enabled, stock_audit_enabled, stock_sync_enabled,
    store_webhook_max_body_bytes, stores_enabled,
};
