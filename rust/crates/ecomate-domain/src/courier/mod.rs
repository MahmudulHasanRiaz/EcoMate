//! Courier-manager pure logic: booking COD amounts, status
//! mapping, return signals, settle guard, text/address rules
//! (Batch 6 lane C). Node evidence (main 69d487c):
//! courier-manager/courier-status-mapper.ts,
//! courier-settle-guard.ts, address-format.ts,
//! courier-manager.service.ts getCollectableAmount. Provider API
//! clients, credential encryption, webhook intake and SQL legs
//! remain (coverage doc).

pub mod errors;
pub mod model;
pub mod rules;
#[cfg(test)]
mod tests;

pub use errors::CourierError;
pub use model::{
    CARRYBEE_COLLECTABLE_CAP_TAKA, CollectableInput, CourierReturnSignal, DispatchStatus,
    SUPPORTED_COURIERS, SteadfastReturnMapping, courier_address_limit, field_limits,
    is_supported_courier,
};
pub use rules::{
    collectable_poisha, format_courier_address, is_unsettled_courier_status,
    map_courier_return_signal, map_courier_status, map_steadfast_return_status,
    normalize_courier_key, normalize_invoice_for_compare, sanitize_courier_text,
};
