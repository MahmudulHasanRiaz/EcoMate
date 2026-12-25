//! Store-bridge v1 (Node store-bridge.controller.ts +
//! store-bridge-tracking/companion services). Public signed routes:
//! generic 401 on EVERY auth failure (no oracle), HMAC-SHA256 hex
//! over the exact Node domain-separated strings, timing-safe
//! compare, 5-minute replay window. Secret/signature never logged
//! or returned (config server tokens are NOT emitted — divergence
//! from Node, named in coverage; task rule secret-never-returned).
//! Tenant: Node resolves via platform binding (ExternalStoreResolver)
//! before any tenant query; StoresState has no such seam, so the
//! host-resolved TenantContext is used and its absence fails closed
//! with the same generic 401 (named gap). Tracking capture pipeline
//! is not in StoresState: validation/gates real, capture leg 501.

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::with_tenant;
use ecomate_domain::orders::normalize_phone;
use ecomate_integrations::webhook::{
    hex_encode, hmac_sha256, is_timestamp_fresh, timing_safe_equal_text,
};
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, ro};
use super::handlers_bridge_companion::{rec, s_of};
use super::repo;
use crate::tenant_middleware::TenantContext;

pub(super) type Ctx = Option<Extension<TenantContext>>;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeQuery {
    pub(super) store_id: Option<String>,
    pub(super) phone: Option<String>,
    pub(super) ip: Option<String>,
    pub(super) timestamp: Option<String>,
    pub(super) signature: Option<String>,
}

pub(super) fn unauthorized() -> ApiError {
    ApiError(HttpError::unauthorized("Unauthorized"))
}
pub(super) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
pub(super) fn feature_entitled(ctx: &Ctx, feature: &str) -> bool {
    let held: std::collections::HashSet<String> = ctx
        .as_ref()
        .and_then(|Extension(c)| c.record.features.clone())
        .unwrap_or_default()
        .into_iter()
        .collect();
    crate::guard::can_use(&held, feature)
}

fn tenant(ctx: &Ctx) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse::<Uuid>().ok())
        .ok_or_else(unauthorized)
}

/// Node inTenant + verifySignature: presence/freshness, tenant,
/// store exists + not NATIVE + not DISCONNECTED, webhookSecret from
/// decrypted credentials, exact-message HMAC. All failures = 401.
/// Returns (tenant, store_id string as supplied).
pub(super) async fn verify(
    s: &StoresState,
    ctx: &Ctx,
    q: &BridgeQuery,
    message: &[u8],
) -> Result<(Uuid, String), ApiError> {
    let store_id = q
        .store_id
        .clone()
        .filter(|v| !v.is_empty())
        .ok_or_else(unauthorized)?;
    let ts = q
        .timestamp
        .as_deref()
        .filter(|v| !v.is_empty())
        .ok_or_else(unauthorized)?;
    // Node Number(timestamp): surrounding space tolerated.
    if !is_timestamp_fresh(Some(ts.trim()), now_ms(), 5 * 60 * 1000) {
        return Err(unauthorized());
    }
    let signature = q
        .signature
        .clone()
        .filter(|v| !v.is_empty())
        .ok_or_else(unauthorized)?;
    let t = tenant(ctx)?;
    let id: Uuid = store_id.parse().map_err(|_| unauthorized())?;
    let (kind, status, blob) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let store: Option<(String, String)> = sqlx::query_as(
                r#"SELECT s.kind::text, s.status::text FROM "Store" s
                   WHERE s.tenant_id=$1::uuid AND s.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|_| unauthorized())?;
            let Some((kind, status)) = store else {
                return Err(unauthorized());
            };
            let blob: Option<(Option<String>,)> = sqlx::query_as(
                r#"SELECT "credentialsEnc" FROM "StoreCredential"
                   WHERE tenant_id=$1::uuid AND "storeId"=$2
                   ORDER BY "createdAt" DESC LIMIT 1"#,
            )
            .bind(t)
            .bind(id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|_| unauthorized())?;
            Ok::<_, ApiError>((kind, status, blob.and_then(|r| r.0)))
        })
    })
    .await?;
    if kind == "NATIVE" || status == "DISCONNECTED" {
        return Err(unauthorized());
    }
    // Custom bridge store use needs admin_custom_stores (401
    // pattern: bridge failures never leak plan state).
    if kind == "CUSTOM" && !feature_entitled(ctx, "admin_custom_stores") {
        return Err(unauthorized());
    }
    let secret = blob
        .filter(|b| !b.is_empty())
        .and_then(|b| s.cipher.as_ref().and_then(|c| c.decrypt(&b).ok()))
        .and_then(|v| {
            v.get("webhookSecret")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .filter(|v| !v.is_empty())
        .ok_or_else(unauthorized)?;
    // Node safeEqual(signature, hex digest): case-sensitive.
    let expected = hex_encode(&hmac_sha256(&secret, &[message]));
    if !timing_safe_equal_text(&signature, &expected) {
        return Err(unauthorized());
    }
    Ok((t, store_id))
}

/// Manual/auto block verdicts shared by contact/restriction:
/// (ip_blocked, phone_blocked, account_suspended), Node order.
/// Suspended = User status suspended by normalized phone; Node also
/// exempts org members (staff) — membership seam absent, named gap
/// (same as orders lane).
pub(super) async fn block_reasons(
    s: &StoresState,
    t: Uuid,
    phone: &str,
    ip: &str,
) -> Result<Vec<&'static str>, ApiError> {
    let normalized = if phone.is_empty() {
        None
    } else {
        normalize_phone(phone)
    };
    let (ip_s, phone_s) = (ip.to_string(), normalized.clone());
    let (ip_hit, phone_hit, suspended) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let mut out = (false, false, false);
            if !ip_s.is_empty() {
                let n: i64 = sqlx::query_scalar(
                    r#"SELECT count(*) FROM "BlockedIp" b
                       WHERE b.tenant_id=$1::uuid AND b.ip=$2
                         AND b."isActive"=true AND b.whitelisted=false
                         AND b."blockType"='order'
                         AND (b."expiresAt" IS NULL
                              OR b."expiresAt" > (now() AT TIME ZONE 'UTC'))"#,
                )
                .bind(t)
                .bind(&ip_s)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                out.0 = n > 0;
            }
            if let Some(p) = &phone_s {
                let n: i64 = sqlx::query_scalar(
                    r#"SELECT count(*) FROM "BlockedPhone" b
                       WHERE b.tenant_id=$1::uuid AND b.phone=$2
                         AND b."isActive"=true AND b.whitelisted=false
                         AND (b."expiresAt" IS NULL
                              OR b."expiresAt" > (now() AT TIME ZONE 'UTC'))"#,
                )
                .bind(t)
                .bind(p)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                out.1 = n > 0;
                let n: i64 = sqlx::query_scalar(
                    r#"SELECT count(*) FROM "User" u
                       WHERE u.tenant_id=$1::uuid AND u."phoneNumber"=$2
                         AND u.status::text='suspended'"#,
                )
                .bind(t)
                .bind(p)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                out.2 = n > 0;
            }
            Ok::<_, ApiError>(out)
        })
    })
    .await?;
    let mut reasons = Vec::new();
    if ip_hit {
        reasons.push("ip_blocked");
    }
    if phone_hit {
        reasons.push("phone_blocked");
    }
    if suspended {
        reasons.push("account_suspended");
    }
    Ok(reasons)
}

/// GET contact-check: HMAC over `{phone}.{ip}.{timestamp}` (no
/// domain word — the original route). Read-only.
pub async fn contact_check(
    State(s): State<StoresState>,
    ctx: Ctx,
    Query(q): Query<BridgeQuery>,
) -> HandlerResult {
    let phone = q.phone.clone().unwrap_or_default();
    let ip = q.ip.clone().unwrap_or_default();
    let msg = format!("{}.{}.{}", phone, ip, q.timestamp.as_deref().unwrap_or(""));
    let (t, _) = verify(&s, &ctx, &q, msg.as_bytes()).await?;
    let reasons = block_reasons(&s, t, &phone, &ip).await?;
    Ok(Json(
        json!({"blocked": !reasons.is_empty(), "reasons": reasons}),
    ))
}

// ---- companion settings (Node normalizeWordpressCompanion) ----

/// POST tracking/events: HMAC `{storeId}.{ts}.`+rawBody (no route
/// word). Validation/gates Node-exact; capture leg conditional 501.
pub async fn tracking_events(
    State(s): State<StoresState>,
    ctx: Ctx,
    Query(q): Query<BridgeQuery>,
    body: Bytes,
) -> HandlerResult {
    if body.is_empty() {
        return Err(unauthorized());
    }
    let prefix = format!(
        "{}.{}.",
        q.store_id.as_deref().unwrap_or(""),
        q.timestamp.as_deref().unwrap_or("")
    );
    let mut msg = prefix.into_bytes();
    msg.extend_from_slice(&body);
    let (t, _store_id) = verify(&s, &ctx, &q, &msg).await?;
    let parsed: Value =
        serde_json::from_slice(&body).map_err(|_| ApiError::bad("Body must be valid JSON"))?;
    let b = rec(Some(&parsed));
    let event_name = s_of(b.get("eventName"), 64);
    let event_type = match event_name.as_str() {
        "page_view" => "PageView",
        "view_content" => "ViewContent",
        "add_to_cart" => "AddToCart",
        "add_to_wishlist" => "AddToWishlist",
        "initiate_checkout" => "InitiateCheckout",
        "add_payment_info" => "AddPaymentInfo",
        "purchase" => "Purchase",
        "refund" => "Refund",
        "search" => "Search",
        "complete_registration" => "CompleteRegistration",
        "lead" => "Lead",
        _ => {
            return Err(ApiError::bad(format!(
                "Unknown eventName: {}",
                if event_name.is_empty() {
                    "(empty)"
                } else {
                    &event_name
                }
            )));
        }
    };
    let event_id = s_of(b.get("eventId"), 128);
    let id_ok = !event_id.is_empty()
        && event_id.len() <= 128
        && event_id
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && event_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._:-".contains(c));
    if !id_ok {
        return Err(ApiError::bad(
            "eventId is required and must be the deterministic id shared with the browser pixel",
        ));
    }
    if rec(b.get("consent")).get("trackingOptOut") == Some(&Value::Bool(true)) {
        return Ok(Json(
            json!({"accepted": false, "status": "opted_out", "eventId": event_id}),
        ));
    }
    let now_s = now_ms() / 1000;
    let event_time = match b.get("eventTime") {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(x)) => x.trim().parse::<f64>().ok(),
        _ => None,
    }
    .filter(|n| n.is_finite())
    .unwrap_or(now_s as f64);
    if event_time < (now_s - 7 * 24 * 3600) as f64 || event_time > (now_s + 300) as f64 {
        return Ok(Json(json!({"accepted": false,
            "status": "event_time_out_of_window", "eventId": event_id})));
    }
    if event_type == "Purchase" {
        return Ok(Json(json!({"accepted": false,
            "status": "purchase_sent_by_ecomate_only", "eventId": event_id})));
    }
    if event_type == "Refund" {
        let external = {
            let a = s_of(b.get("externalOrderId"), 64);
            if a.is_empty() {
                s_of(rec(b.get("customData")).get("order_id"), 64)
            } else {
                a
            }
        };
        if external.is_empty() {
            return Err(ApiError::bad(
                "externalOrderId is required for purchase/refund events",
            ));
        }
        // BR-24: default OFF, fail-closed.
        let enabled = with_tenant(&s.db, t, ro(), |conn| {
            Box::pin(async move {
                let row: Option<(String,)> = sqlx::query_as(
                    r#"SELECT s.value FROM "SystemSetting" s
                       WHERE s.tenant_id=$1::uuid
                         AND s.key='tracking_send_external_store_orders'
                       LIMIT 1"#,
                )
                .bind(t)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(row.is_some_and(|r| r.0 == "true"))
            })
        })
        .await?;
        if !enabled {
            return Ok(Json(json!({"accepted": false,
                "status": "external_store_tracking_disabled", "eventId": event_id})));
        }
    }
    Err(ApiError::not_implemented(
        "store bridge tracking capture pipeline not wired in stores state",
    ))
}

#[cfg(test)]
mod tests {
    use super::super::handlers_bridge_companion::normalize_companion;
    use super::super::handlers_bridge_config::{canonical_bd, platform_enabled};
    use super::*;

    #[test]
    fn companion_defaults_and_modes() {
        let c = normalize_companion(&json!({}));
        assert_eq!(c["orderRestriction"]["mode"], "global");
        assert_eq!(c["orderRestriction"]["maxOrders"], 1);
        assert_eq!(c["incompleteCapture"]["enabled"], true);
        assert_eq!(c["cod"]["mode"], "both");
        assert_eq!(c["thankYou"]["trackingLabel"], "Track your order");
        let c = normalize_companion(&json!({"wordpressCompanion": {
            "orderRestriction": {"enabled": true, "mode": "site_only", "maxOrders": 3},
            "cod": {"enabled": false}},
            "shopifyCompanion": {"cod": {"mode": "native"}}}));
        assert_eq!(c["orderRestriction"]["mode"], "site_only");
        assert_eq!(c["cod"]["mode"], "native");
        assert_eq!(c["cod"]["popupEnabled"], false);
    }

    #[test]
    fn bridge_platform_needs_entitlement_and_config() {
        assert!(platform_enabled(true, true));
        assert!(!platform_enabled(false, true));
        assert!(!platform_enabled(true, false));
        assert!(!platform_enabled(false, false));
    }

    #[test]
    fn canonical_bd_forms() {
        assert_eq!(
            canonical_bd("01712345678").as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(
            canonical_bd("+8801712345678").as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(canonical_bd("01212345678"), None);
        assert_eq!(canonical_bd("123"), None);
    }

    #[test]
    fn hmac_message_shapes_are_domain_separated() {
        // Same secret/ts: route messages must not collide.
        let a = hex_encode(&hmac_sha256("s", &[b"config.store.123"]));
        let b = hex_encode(&hmac_sha256("s", &[b"store.123.{}"]));
        assert_ne!(a, b);
        assert!(timing_safe_equal_text(&a, &a));
        assert!(!timing_safe_equal_text(&a.to_uppercase(), &a));
    }
}
