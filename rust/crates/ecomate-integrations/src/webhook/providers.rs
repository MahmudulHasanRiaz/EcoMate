//! Per-provider verification recipes, ported from Node main:
//! Meta/TikTok (`inbox/inbox-webhooks.controller.ts`), couriers
//! (`courier-manager/courier-webhook.controller.ts` +
//! `webhook-verifier.ts`), stores (`stores/webhooks/*` +
//! `stores/providers/webhook-crypto.ts`), payment callbacks
//! (`gateways/bkash-pgw.controller.ts`, `piprapay.controller.ts`).
//!
//! Header names below are the lowercase forms Node reads (Fastify
//! lowercases); callers pass already-extracted header values.

use serde_json::Value;

use super::errors::WebhookError;
use super::model::{Provider, store_delivery_key};
use super::signature::{
    hex_encode, hmac_sha256, is_timestamp_fresh, timing_safe_equal_text, verify_hmac_sha256_base64,
    verify_hmac_sha256_hex, verify_verbatim_secret,
};

/// Replay window for store deliveries (Node plan section 8.7).
pub const STORE_REPLAY_WINDOW_MS: i64 = 5 * 60 * 1000;
/// TikTok freshness window, seconds (Node: strictly `< 300`).
pub const TIKTOK_FRESHNESS_SECS: f64 = 300.0;

// ── Meta (Messenger / Instagram / WhatsApp) ─────────────────────────

/// Meta hub verification handshake (GET): mode must be `subscribe`,
/// verify token constant-time equal and non-empty; returns the
/// `hub.challenge` to echo with 200. Failure is Node's generic 401.
pub fn verify_meta_hub(
    mode: Option<&str>,
    provided_token: Option<&str>,
    challenge: Option<&str>,
    expected_token: &str,
) -> Result<String, WebhookError> {
    let provided = provided_token.unwrap_or("");
    let ok = mode == Some("subscribe")
        && !expected_token.is_empty()
        && timing_safe_equal_text(provided, expected_token);
    if !ok {
        return Err(WebhookError::HubVerificationFailed);
    }
    Ok(challenge.unwrap_or("").to_string())
}

/// Meta event POST: `X-Hub-Signature-256: sha256=<hex HMAC of raw
/// body, app secret>`. Missing raw body or missing `sha256=` prefix
/// fails closed (Node `assertMetaSignature`).
pub fn verify_meta_signature(
    header: Option<&str>,
    raw_body: Option<&[u8]>,
    app_secret: &str,
) -> Result<(), WebhookError> {
    let provided = header.and_then(|h| h.strip_prefix("sha256="));
    let Some(raw) = raw_body else {
        return Err(WebhookError::InvalidSignature);
    };
    verify_hmac_sha256_hex(app_secret, &[raw], provided)
}

/// Channel from Meta `object`: Node maps `instagram` -> INSTAGRAM,
/// everything else on the meta route -> MESSENGER (WhatsApp has its
/// own route). Kept exact; do not "fix" to reject unknown objects.
pub fn meta_channel(object: &str) -> Provider {
    if object == "instagram" {
        Provider::Instagram
    } else {
        Provider::Messenger
    }
}

// ── TikTok ──────────────────────────────────────────────────────────

/// TikTok event POST: `TikTok-Signature: t=<epoch>,s=<hex HMAC of
/// "t." + raw body, client secret>`, freshness strictly under 300s.
/// The `t` string is signed verbatim (Node signs `${t}.` + raw).
pub fn verify_tiktok_signature(
    header: Option<&str>,
    raw_body: &[u8],
    client_secret: &str,
    now_secs: f64,
) -> Result<(), WebhookError> {
    let header = header.unwrap_or("");
    let mut t = "";
    let mut s = "";
    for part in header.split(',') {
        let mut kv = part.splitn(2, '=');
        let (key, value) = (
            kv.next().unwrap_or("").trim(),
            kv.next().unwrap_or("").trim(),
        );
        match key {
            "t" => t = value,
            "s" => s = value,
            _ => {}
        }
    }
    let fresh = t
        .parse::<f64>()
        .is_ok_and(|ts| (now_secs - ts).abs() < TIKTOK_FRESHNESS_SECS);
    if !fresh {
        return Err(WebhookError::StaleTimestamp);
    }
    let prefix = format!("{t}.");
    verify_hmac_sha256_hex(client_secret, &[prefix.as_bytes(), raw_body], Some(s))
}

// ── Couriers ────────────────────────────────────────────────────────

/// Courier signature headers as Node reads them (all optional;
/// whichever the courier sends).
#[derive(Debug, Default, Clone, Copy)]
pub struct CourierHeaders<'a> {
    /// Steadfast `x-signature` (HMAC hex).
    pub x_signature: Option<&'a str>,
    /// Pathao `x-pathao-signature` (verbatim secret).
    pub x_pathao_signature: Option<&'a str>,
    /// Carrybee `x-carrybee-webhook-signature` (verbatim secret).
    pub x_carrybee_signature: Option<&'a str>,
    /// Carrybee `x-cb-webhook-integration-header` (verbatim secret).
    pub x_cb_integration_header: Option<&'a str>,
    /// RedX `x-redx-signature` (HMAC hex).
    pub x_redx_signature: Option<&'a str>,
    /// RedX callback-URL token (verbatim fallback when no HMAC).
    pub query_token: Option<&'a str>,
}

/// Verify a courier delivery against every configured account secret
/// (multi-account: any candidate may match; Node compares per
/// candidate constant-time and the matched account supplies the echo
/// secret). Returns the matched candidate index.
///
/// Recipes: Steadfast/RedX HMAC-SHA256 hex over raw body; Pathao and
/// Carrybee verbatim secret (Carrybee: whichever of its two headers
/// arrives, both must match the SAME account when both arrive);
/// RedX falls back to the callback-URL token only when no HMAC
/// header is present. No configured secret at all fails closed
/// (Node UNCONFIGURED -> reject since 2026-12-11).
pub fn verify_courier(
    courier: Provider,
    headers: &CourierHeaders<'_>,
    raw_body: &[u8],
    candidate_secrets: &[&str],
) -> Result<usize, WebhookError> {
    let candidates: Vec<(usize, &str)> = candidate_secrets
        .iter()
        .enumerate()
        .filter(|(_, secret)| !secret.trim().is_empty())
        .map(|(index, secret)| (index, *secret))
        .collect();
    if candidates.is_empty() {
        return Err(WebhookError::MissingSecret);
    }
    for (index, secret) in candidates {
        let matched = match courier {
            Provider::Steadfast => {
                verify_hmac_sha256_hex(secret, &[raw_body], headers.x_signature).is_ok()
            }
            Provider::RedX => match headers.x_redx_signature {
                Some(_) => {
                    verify_hmac_sha256_hex(secret, &[raw_body], headers.x_redx_signature).is_ok()
                }
                None => verify_verbatim_secret(headers.query_token, Some(secret)).is_ok(),
            },
            Provider::Pathao => {
                verify_verbatim_secret(headers.x_pathao_signature, Some(secret)).is_ok()
            }
            Provider::Carrybee => {
                let presented: Vec<&str> = [
                    headers.x_carrybee_signature,
                    headers.x_cb_integration_header,
                ]
                .into_iter()
                .flatten()
                .collect();
                !presented.is_empty()
                    && presented
                        .iter()
                        .all(|h| verify_verbatim_secret(Some(h), Some(secret)).is_ok())
            }
            _ => return Err(WebhookError::MalformedHeader("not a courier provider")),
        };
        if matched {
            return Ok(index);
        }
    }
    Err(WebhookError::InvalidSignature)
}

// ── External stores (WooCommerce / Shopify / custom bridge) ────────

/// Store delivery headers (Node `store-webhook.service.ts` header
/// tables; first value wins for repeated headers).
#[derive(Debug, Default, Clone, Copy)]
pub struct StoreHeaders<'a> {
    /// Woo `x-wc-webhook-signature` / Shopify `x-shopify-hmac-sha256`
    /// (base64 HMAC) / custom `x-ecomate-signature` (hex HMAC).
    pub signature: Option<&'a str>,
    /// Woo `x-wc-webhook-delivery-id` / Shopify `x-shopify-webhook-id`
    /// / custom `x-ecomate-delivery-id`.
    pub delivery_id: Option<&'a str>,
    /// Woo `x-wc-webhook-topic` / Shopify `x-shopify-topic` /
    /// custom `x-ecomate-topic` (claimed topic; trusted only after
    /// verification).
    pub topic: Option<&'a str>,
    /// Replay timestamp, epoch seconds: Woo `x-wc-webhook-timestamp`,
    /// Shopify `x-shopify-timestamp`, any `x-ecomate-timestamp`.
    pub timestamp: Option<&'a str>,
}

/// A verified store delivery: dedupe identity + claimed topic.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreDelivery {
    /// Provider delivery id.
    pub delivery_id: String,
    /// Provider topic (empty when header absent).
    pub topic: String,
    /// Node `StoreWebhookDelivery.deliveryKey` (UNIQUE dedupe).
    pub delivery_key: String,
}

/// Verify a store delivery. Woo/Shopify: base64 HMAC of raw body.
/// Custom bridge: hex HMAC of `deliveryId.timestamp.rawBody` with a
/// mandatory 5-minute replay window (signed payload cannot be
/// transplanted to another delivery or replayed later). For
/// Woo/Shopify the timestamp header is optional in Node's intake;
/// when present it must be fresh (replay protection where supplied).
/// Missing delivery id is its own error (Node 400 + anomaly row).
pub fn verify_store_delivery(
    provider: Provider,
    store_id: &str,
    headers: &StoreHeaders<'_>,
    raw_body: &[u8],
    secret: &str,
    now_ms: i64,
) -> Result<StoreDelivery, WebhookError> {
    let delivery_id = headers
        .delivery_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or(WebhookError::MissingDeliveryId)?;
    match provider {
        Provider::WooCommerce | Provider::Shopify => {
            verify_hmac_sha256_base64(secret, raw_body, headers.signature)?;
            if headers.timestamp.is_some()
                && !is_timestamp_fresh(headers.timestamp, now_ms, STORE_REPLAY_WINDOW_MS)
            {
                return Err(WebhookError::StaleTimestamp);
            }
        }
        Provider::CustomBridge => {
            let timestamp = headers
                .timestamp
                .ok_or(WebhookError::MalformedHeader("x-ecomate-timestamp"))?;
            if !is_timestamp_fresh(Some(timestamp), now_ms, STORE_REPLAY_WINDOW_MS) {
                return Err(WebhookError::StaleTimestamp);
            }
            let prefix = format!("{delivery_id}.{timestamp}.");
            verify_hmac_sha256_hex(secret, &[prefix.as_bytes(), raw_body], headers.signature)?;
        }
        _ => return Err(WebhookError::MalformedHeader("not a store provider")),
    }
    Ok(StoreDelivery {
        delivery_id: delivery_id.to_string(),
        topic: headers.topic.unwrap_or("").to_string(),
        delivery_key: store_delivery_key(store_id, delivery_id),
    })
}

/// Shopify install-callback HMAC (app-install redirect): drop
/// `hmac`/`signature`, sort remaining keys, join `key=value` with
/// `&`, HMAC-SHA256 hex with the app secret, constant-time compare.
/// Query pairs are raw (already URL-decoded) values, first wins.
pub fn verify_shopify_install_hmac(
    query: &[(&str, &str)],
    secret: &str,
) -> Result<(), WebhookError> {
    if secret.is_empty() {
        return Err(WebhookError::MissingSecret);
    }
    let provided = query
        .iter()
        .find(|(key, _)| *key == "hmac")
        .map(|(_, value)| *value)
        .filter(|value| !value.is_empty())
        .ok_or(WebhookError::InvalidSignature)?;
    let mut pairs: Vec<(&str, &str)> = query
        .iter()
        .copied()
        .filter(|(key, _)| *key != "hmac" && *key != "signature")
        .collect();
    pairs.sort_by(|a, b| a.0.cmp(b.0));
    let message = pairs
        .iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect::<Vec<_>>()
        .join("&");
    let expected = hex_encode(&hmac_sha256(secret, &[message.as_bytes()]));
    if timing_safe_equal_text(provided, &expected) {
        Ok(())
    } else {
        Err(WebhookError::InvalidSignature)
    }
}

// ── Payment gateways (unsigned callbacks; verify server-side) ──────

/// bKash PGW browser callback (`GET /api/payments/bkash/callback`):
/// UNSIGNED. `status=success` + `paymentID` only trigger the
/// server-side execute-payment; amount/currency/payerReference are
/// checked against the PENDING row there, never trusted here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BkashCallback {
    /// Provider payment id (`paymentID` query param).
    pub payment_id: String,
    /// Raw `status` query param.
    pub status: String,
}

impl BkashCallback {
    /// Parse query pairs; None when paymentID/status absent (Node
    /// redirects as failure without touching the payment row).
    pub fn from_query(query: &[(&str, &str)]) -> Option<Self> {
        let get = |name: &str| {
            query
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.to_string())
                .filter(|value| !value.is_empty())
        };
        Some(Self {
            payment_id: get("paymentID")?,
            status: get("status")?,
        })
    }

    /// Node proceeds to execute only on exact `success`.
    pub fn is_success(&self) -> bool {
        self.status == "success"
    }
}

/// PipraPay webhook/return trigger: UNSIGNED, body `pp_id` (return
/// URL also accepts `transaction_ref`). Only triggers server-side
/// verify-payment; settlement checks status/amount/currency/metadata
/// there. Returns the provider payment id to verify, if any.
pub fn piprapay_trigger_id(body: &Value) -> Option<String> {
    body.get("pp_id").and_then(|value| match value {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    })
}
