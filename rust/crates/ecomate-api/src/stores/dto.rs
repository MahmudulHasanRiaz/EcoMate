//! Store DTO shapes (Node stores/dto/stores.dto.ts). Credentials
//! are write-only, never returned by any read.

use serde::Deserialize;
use serde_json::Value;

/// POST /api/stores body (CreateStoreDto).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateStoreDto {
    /// WOOCOMMERCE | SHOPIFY | CUSTOM.
    pub kind: String,
    /// Store name, max 255.
    pub name: String,
    /// Base URL or myshopify domain, max 512.
    pub domain: Option<String>,
    /// Provider-side store id, max 255.
    pub provider_store_id: Option<String>,
    /// Raw credentials, encrypted at rest, never echoed.
    pub credentials: Option<Value>,
    /// Callback base URL.
    pub callback_base_url: Option<String>,
}

/// PATCH /api/stores/{id} body (UpdateStoreDto). No delete-mode
/// field exists anywhere (BR-09).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateStoreDto {
    /// Store name, max 255.
    pub name: Option<String>,
    /// Settings object (merged server-side).
    pub settings: Option<Value>,
    /// Master auto-sync switch.
    pub auto_sync_enabled: Option<bool>,
    /// Logo URL/path; empty string clears.
    pub logo_url: Option<String>,
    /// Per-scope toggles into settings.syncScope.
    pub sync_scope: Option<Value>,
    /// Per-scope direction into settings.syncDirection.
    pub sync_direction: Option<Value>,
    /// Only adopt_existing accepted (BR-05).
    pub initial_sync_policy: Option<String>,
}
