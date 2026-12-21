//! Webhook intake foundation: signature verification, envelopes,
//! idempotency keys. Persist-first intake and per-module handling
//! live in api/worker; this module proves a delivery is authentic
//! and gives it a dedupe identity. No IO, no DB, no tenant lookup —
//! tenant resolves from the platform account binding after
//! verification, exactly as Node (unknown account / bad signature =
//! generic 401, no oracle).

mod errors;
mod model;
mod providers;
mod signature;
#[cfg(test)]
mod tests;

pub use errors::WebhookError;
pub use model::{
    MetaChange, MetaEntry, MetaEnvelope, MetaEventKind, Provider, WebhookEnvelope, WhatsAppStatus,
    classify_meta_event, idempotency_key, store_delivery_key,
};
pub use providers::{
    BkashCallback, CourierHeaders, STORE_REPLAY_WINDOW_MS, StoreDelivery, StoreHeaders,
    TIKTOK_FRESHNESS_SECS, meta_channel, piprapay_trigger_id, verify_courier, verify_meta_hub,
    verify_meta_signature, verify_shopify_install_hmac, verify_store_delivery,
    verify_tiktok_signature,
};
pub use signature::{
    hex_encode, hmac_sha256, is_timestamp_fresh, sha256_hex, timing_safe_equal_text,
    verify_hmac_sha256_base64, verify_hmac_sha256_hex, verify_verbatim_secret,
};
