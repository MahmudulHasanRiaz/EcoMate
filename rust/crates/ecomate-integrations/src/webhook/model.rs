//! Webhook envelope types: the verified, provider-shaped event as it
//! enters persist-first intake (PLAN section 7: intake -> persist ->
//! ack fast -> worker processes). Payloads stay `serde_json::Value`
//! where Node treats them as open records; identity fields are typed.

use serde::Deserialize;
use serde_json::Value;

use super::signature::sha256_hex;

/// Inbound channel/provider a delivery belongs to. Exhaustive enum,
/// never stringly-typed routing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Provider {
    /// Meta Messenger (Page).
    Messenger,
    /// Meta Instagram.
    Instagram,
    /// Meta WhatsApp Business.
    WhatsApp,
    /// TikTok Business messaging.
    TikTok,
    /// Pathao courier.
    Pathao,
    /// Steadfast courier.
    Steadfast,
    /// RedX courier.
    RedX,
    /// Carrybee courier.
    Carrybee,
    /// WooCommerce external store.
    WooCommerce,
    /// Shopify external store.
    Shopify,
    /// Custom bridge external store.
    CustomBridge,
    /// bKash PGW (unsigned browser callback; server-side execute is
    /// the trust anchor, never the callback itself).
    BkashPgw,
    /// PipraPay (unsigned webhook; server-side verify-payment is the
    /// trust anchor).
    PipraPay,
}

impl Provider {
    /// Stable lowercase slug for logs/metrics/idempotency keys.
    pub fn slug(&self) -> &'static str {
        match self {
            Self::Messenger => "messenger",
            Self::Instagram => "instagram",
            Self::WhatsApp => "whatsapp",
            Self::TikTok => "tiktok",
            Self::Pathao => "pathao",
            Self::Steadfast => "steadfast",
            Self::RedX => "redx",
            Self::Carrybee => "carrybee",
            Self::WooCommerce => "woocommerce",
            Self::Shopify => "shopify",
            Self::CustomBridge => "custom",
            Self::BkashPgw => "bkash_pgw",
            Self::PipraPay => "piprapay",
        }
    }
}

/// A verified delivery ready for persist-first intake. `raw_body` is
/// the exact signed bytes; `payload` is its parsed JSON (Value::Null
/// when the provider sends non-JSON, e.g. courier form posts).
#[derive(Debug, Clone)]
pub struct WebhookEnvelope {
    /// Provider that sent the delivery.
    pub provider: Provider,
    /// Provider delivery/event id when the provider supplies one
    /// (store delivery id, Meta message id, courier consignment id).
    pub delivery_id: Option<String>,
    /// Provider topic/event type when supplied (store topic header,
    /// TikTok event, courier event).
    pub topic: Option<String>,
    /// Exact raw request body bytes (signature input, audit copy).
    pub raw_body: Vec<u8>,
    /// Parsed JSON payload.
    pub payload: Value,
    /// Dedupe identity: see [`idempotency_key`].
    pub idempotency_key: String,
}

/// Dedupe identity for a delivery. Store deliveries keep Node's exact
/// key (`buildStoreDeliveryKey`: sha256 hex of `storeId:deliveryId`,
/// the UNIQUE `StoreWebhookDelivery.deliveryKey`). Other providers
/// derive `sha256(provider \0 account \0 delivery_id)` so the same
/// message id on two Pages/tenants never collides; a body hash is
/// never an event identity (same payload can be two real deliveries).
pub fn idempotency_key(provider: Provider, account_id: &str, delivery_id: &str) -> String {
    sha256_hex(&[
        provider.slug().as_bytes(),
        b"\0",
        account_id.as_bytes(),
        b"\0",
        delivery_id.as_bytes(),
    ])
}

/// Node store delivery key, byte-exact: sha256 hex of
/// `"{store_id}:{delivery_id}"`.
pub fn store_delivery_key(store_id: &str, delivery_id: &str) -> String {
    sha256_hex(&[store_id.as_bytes(), b":", delivery_id.as_bytes()])
}

/// Meta webhook envelope (`object` + `entry[]`), Messenger/Instagram/
/// WhatsApp share this outer shape.
#[derive(Debug, Clone, Deserialize)]
pub struct MetaEnvelope {
    /// `page` (Messenger), `instagram`, or `whatsapp_business_account`.
    #[serde(default)]
    pub object: String,
    /// Batched entries; each entry is one Page/IG account/WABA.
    #[serde(default)]
    pub entry: Vec<MetaEntry>,
}

/// One Meta entry: `messaging`/`standby` for Messenger+Instagram,
/// `changes` for WhatsApp.
#[derive(Debug, Clone, Deserialize)]
pub struct MetaEntry {
    /// Page id / Instagram account id / WABA id (binding lookup key).
    #[serde(default)]
    pub id: String,
    /// Entry timestamp, epoch milliseconds.
    #[serde(default)]
    pub time: Option<i64>,
    /// Primary-receiver messaging events.
    #[serde(default)]
    pub messaging: Vec<Value>,
    /// Standby-receiver events (secondary receiver; Node still
    /// ingests, dedupe makes primary+standby double delivery safe).
    #[serde(default)]
    pub standby: Vec<Value>,
    /// WhatsApp change blocks (`field` + `value`).
    #[serde(default)]
    pub changes: Vec<MetaChange>,
}

/// One WhatsApp change block. Binding is per change block
/// (`value.metadata.phone_number_id`) so statuses stay tenant-scoped.
#[derive(Debug, Clone, Deserialize)]
pub struct MetaChange {
    /// Changed field, e.g. `messages`.
    #[serde(default)]
    pub field: String,
    /// Change value: metadata/contacts/messages/statuses.
    #[serde(default)]
    pub value: Value,
}

/// Classification of one Messenger/Instagram messaging event, by the
/// keys Node's `handleMetaEvent` branches on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MetaEventKind {
    /// `message` (incl. echo/deleted flags inside).
    Message,
    /// `message_edit`.
    MessageEdit,
    /// `reaction`.
    Reaction,
    /// `delivery` (mids -> DELIVERED).
    Delivery,
    /// `read` watermark.
    Read,
    /// `postback`.
    Postback,
    /// Handover protocol (`pass/take/request_thread_control`,
    /// `app_roles`).
    Handover,
    /// `optin` / `referral`.
    OptinReferral,
    /// Anything else: audit-record, never crash intake.
    Unknown,
}

/// Classify a messaging event object by its top-level keys.
pub fn classify_meta_event(event: &Value) -> MetaEventKind {
    let has = |key: &str| event.get(key).is_some_and(|v| !v.is_null());
    if has("message_edit") {
        MetaEventKind::MessageEdit
    } else if has("reaction") {
        MetaEventKind::Reaction
    } else if has("delivery") {
        MetaEventKind::Delivery
    } else if has("read") {
        MetaEventKind::Read
    } else if has("postback") {
        MetaEventKind::Postback
    } else if has("pass_thread_control")
        || has("take_thread_control")
        || has("request_thread_control")
        || has("app_roles")
    {
        MetaEventKind::Handover
    } else if has("optin") || has("referral") {
        MetaEventKind::OptinReferral
    } else if has("message") {
        MetaEventKind::Message
    } else {
        MetaEventKind::Unknown
    }
}

/// WhatsApp message status as Node maps it for `ingestStatus`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WhatsAppStatus {
    /// `sent`.
    Sent,
    /// `delivered`.
    Delivered,
    /// `read`.
    Read,
    /// `played` (voice note played).
    Played,
    /// `failed`.
    Failed,
}

impl WhatsAppStatus {
    /// Map the provider status string; unknown -> None (Node skips).
    pub fn from_provider(raw: &str) -> Option<Self> {
        match raw {
            "sent" => Some(Self::Sent),
            "delivered" => Some(Self::Delivered),
            "read" => Some(Self::Read),
            "played" => Some(Self::Played),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }

    /// Node persisted spelling.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Sent => "SENT",
            Self::Delivered => "DELIVERED",
            Self::Read => "READ",
            Self::Played => "PLAYED",
            Self::Failed => "FAILED",
        }
    }
}
