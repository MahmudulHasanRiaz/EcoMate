//! Tracking settings SQL (SystemSetting key/value, Node
//! order-source-policy.ts + tracking-settings.service.ts).
use super::dto::ApiError;
use ecomate_core::error::HttpError;
pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error=%e,"tracking query failed");
    ApiError(HttpError::internal())
}
pub(super) const CATEGORIES: [(&str, &str, bool, &str, &str); 5] = [
    (
        "DIRECT_WEBSITE",
        "tracking_send_website_orders",
        true,
        "Direct Website Orders",
        "Orders placed directly through the website checkout. These are standard e-commerce orders.",
    ),
    (
        "POS",
        "tracking_send_pos_orders",
        false,
        "POS Orders",
        "Orders created through the Point-of-Sale system in physical showrooms.",
    ),
    (
        "INCOMPLETE_CONVERSION",
        "tracking_send_incomplete_conversion_orders",
        false,
        "Incomplete Conversion Orders",
        "Orders converted from incomplete checkout leads or phone orders.",
    ),
    (
        "MANUAL",
        "tracking_send_manual_orders",
        false,
        "Manual/Admin Orders",
        "Orders manually created by admin/operators through the admin panel.",
    ),
    (
        "EXTERNAL_STORE",
        "tracking_send_external_store_orders",
        false,
        "External Store Orders",
        "Orders ingested from connected external stores (WooCommerce / Shopify / bridge). Off by default so the store pixel and EcoMate never double-count (BR-24).",
    ),
];
pub(super) fn enabled(stored: Option<&str>, def: bool) -> bool {
    match stored {
        Some("true") => true,
        Some("false") => false,
        _ => def,
    }
}
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn e() {
        assert!(enabled(Some("true"), false));
        assert!(!enabled(None, false));
        assert!(enabled(None, true));
    }
}
