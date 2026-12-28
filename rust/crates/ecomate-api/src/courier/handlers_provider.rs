//! Provider legs (wave 14+19a): geo/balance/track/cancel/booking/bulk via
//! ecomate-integrations ProviderHttp. Credential resolution is
//! centralized: manual credentialSetId -> channel assignment ->
//! default account -> legacy single row (implicit default when no
//! named accounts exist). Encrypted blobs only via cipher seam.
//! Provider None = honest 501. Secrets never logged/returned.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use ecomate_integrations::outbound::provider::{Credentials, ProviderError};
use serde_json::{Value, json};

use super::dto::{ApiError, HandlerResult};
use super::handlers::{CourierState, ro, rw, tenant};
use super::handlers_accounts::decrypted_fields;
use super::repo;
use crate::tenant_middleware::TenantContext;

fn perr(e: ProviderError) -> ApiError {
    ApiError::bad(e.0)
}
pub(super) fn need_provider(
    s: &CourierState,
) -> Result<Arc<ecomate_integrations::outbound::provider::ProviderHttp>, ApiError> {
    s.provider
        .clone()
        .ok_or_else(|| ApiError::not_implemented("courier provider client not wired"))
}

/// One resolved booking identity: credentials + attribution.
pub(super) struct Resolved {
    creds: Credentials,
    credential_set_id: Option<uuid::Uuid>,
    store_shop_id: Option<String>,
}

/// Accounts + assignments + legacy row for one courier, loaded
/// once per request so bulk orders resolve per order in memory.
struct AccountBook {
    accounts: Vec<Value>,
    assignments: Vec<Value>,
    legacy: Option<Value>,
}

async fn load_book(
    s: &CourierState,
    t: uuid::Uuid,
    courier: &str,
) -> Result<AccountBook, ApiError> {
    let courier = courier.to_string();
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            // All couriers' accounts: manual-id validation must be
            // able to say "wrong courier", not just "not found".
            let accounts: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(a) FROM "CourierCredentialSet" a
                   WHERE a.tenant_id=$1::uuid ORDER BY a."createdAt" ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let assignments: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(a) FROM "CourierChannelAssignment" a
                   WHERE a.tenant_id=$1::uuid AND a.courier=$2"#,
            )
            .bind(t)
            .bind(&courier)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let legacy: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(c) FROM "CourierCredentials" c
                   WHERE c.tenant_id=$1::uuid AND c.courier=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&courier)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(AccountBook {
                accounts: accounts.into_iter().map(|r| r.0).collect(),
                assignments: assignments.into_iter().map(|r| r.0).collect(),
                legacy: legacy.map(|r| r.0),
            })
        })
    })
    .await
}

/// Apply the resolved Store/Shop ID to credential fields.
/// Steadfast: none ever (fields stripped). RedX books with
/// pickup_store_id, so shopId mirrors there.
fn apply_store_shop(courier: &str, fields: &mut HashMap<String, String>, id: &Option<String>) {
    match repo::store_shop_field(courier) {
        None => {
            fields.remove("storeId");
            fields.remove("shopId");
            fields.remove("pickupStoreId");
            fields.remove("pickup_store_id");
        }
        Some(field) => {
            if let Some(id) = id {
                fields.insert(field.to_string(), id.clone());
                if courier == "redx" {
                    fields.insert("pickupStoreId".into(), id.clone());
                }
            }
        }
    }
}

fn account_resolved(
    s: &CourierState,
    courier: &str,
    account: &Value,
    separate: Option<String>,
) -> Result<Resolved, ApiError> {
    let map = decrypted_fields(s, account)?;
    let mut fields: HashMap<String, String> = map
        .iter()
        .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())))
        .collect();
    let store_shop_id = match repo::store_shop_field(courier) {
        None => None,
        Some(field) => separate
            .filter(|v| !v.trim().is_empty())
            .or_else(|| fields.get(field).cloned())
            .filter(|v| !v.trim().is_empty()),
    };
    apply_store_shop(courier, &mut fields, &store_shop_id);
    let mode = account
        .get("mode")
        .and_then(Value::as_str)
        .filter(|m| !m.is_empty())
        .unwrap_or("production")
        .to_string();
    Ok(Resolved {
        creds: Credentials { fields, mode },
        credential_set_id: account
            .get("id")
            .and_then(Value::as_str)
            .and_then(|v| v.parse().ok()),
        store_shop_id,
    })
}

/// Legacy single row as implicit default: column > legacy JSON >
/// encrypted blob (Node getCreds). None when missing/disabled.
fn legacy_resolved(
    s: &CourierState,
    courier: &str,
    row: &Value,
) -> Result<Option<Resolved>, ApiError> {
    if row.get("enabled").and_then(Value::as_bool) != Some(true) {
        return Ok(None);
    }
    let legacy = row.get("credentials").cloned().unwrap_or_else(|| json!({}));
    let mut fields = HashMap::new();
    for f in repo::SECRET_FIELDS
        .iter()
        .chain(["mode", "clientContext", "pickupStoreId", "pickup_store_id"].iter())
    {
        let col = row.get(f).and_then(Value::as_str).unwrap_or("");
        let leg = legacy.get(f).and_then(Value::as_str).unwrap_or("");
        let v = if col.is_empty() { leg } else { col };
        if !v.is_empty() {
            fields.insert(f.to_string(), v.to_string());
        }
    }
    if let Some(blob) = row
        .get("credentialsEnc")
        .and_then(Value::as_str)
        .filter(|b| !b.is_empty())
    {
        let cipher = s
            .cipher
            .as_ref()
            .ok_or_else(|| ApiError::not_implemented("credential decrypt seam not wired"))?;
        let plain = cipher
            .decrypt(blob)
            .map_err(|_| ApiError::not_implemented("credential decrypt seam not wired"))?;
        if let Some(obj) = plain.as_object() {
            for (k, v) in obj {
                if let Some(v) = v.as_str().filter(|v| !v.is_empty()) {
                    fields.insert(k.clone(), v.to_string());
                }
            }
        }
    }
    let store_shop_id = repo::store_shop_field(courier)
        .and_then(|f| fields.get(f).cloned())
        .filter(|v| !v.trim().is_empty());
    apply_store_shop(courier, &mut fields, &store_shop_id);
    let mode = fields
        .get("mode")
        .cloned()
        .unwrap_or_else(|| "production".into());
    Ok(Some(Resolved {
        creds: Credentials { fields, mode },
        credential_set_id: None,
        store_shop_id,
    }))
}

/// Channel candidates of an order, most specific first:
/// EcoMate Website (website_id) -> landing page -> connected
/// store -> showroom -> messaging / call-center entity.
/// channelEntity/sourceEntity store the entity NAME snapshot, so
/// assignments match by ref id or stored name.
fn order_channel_keys(order: &Value) -> Vec<(&'static str, String)> {
    let mut keys = Vec::new();
    let text = |k: &str| {
        order
            .get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    if let Some(id) = text("website_id") {
        keys.push(("website", id));
    }
    // Landing / connected-store orders: explicit ids when the
    // ingest stamped them, else the entity-name snapshot (the
    // assignment lookup matches stored channelName too).
    for field in ["landingPageId", "landing_page_id", "landingId"] {
        if let Some(id) = text(field) {
            keys.push(("landing", id));
            break;
        }
    }
    let store_kind = match text("sourceStoreKind")
        .or_else(|| text("storeKind"))
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "woocommerce" => Some("woocommerce"),
        "shopify" => Some("shopify"),
        "custom" => Some("custom"),
        _ => None,
    };
    if let Some(kind) = store_kind {
        for field in ["sourceStoreId", "connectedStoreId", "store_id"] {
            if let Some(id) = text(field) {
                keys.push((kind, id));
                break;
            }
        }
    }
    if let Some(id) = text("showroomId") {
        keys.push(("showroom", id));
    }
    let channel = text("channel").unwrap_or_default().to_uppercase();
    if let Some(entity) = text("channelEntity") {
        match channel.as_str() {
            "MESSAGING" => keys.push(("messaging", entity)),
            "PHONE_CALL" => keys.push(("call_center", entity)),
            // Legacy website orders without website_id: match the
            // assignment's stored website name.
            "WEBSITE" if keys.is_empty() => keys.push(("website", entity)),
            "LANDING" | "LANDING_PAGE" => keys.push(("landing", entity)),
            "WOOCOMMERCE" => keys.push(("woocommerce", entity)),
            "SHOPIFY" => keys.push(("shopify", entity)),
            "CUSTOM" | "CUSTOM_STORE" => keys.push(("custom", entity)),
            _ => {}
        }
    }
    // Generic-channel orders whose entity snapshot names a landing
    // page / connected store: try those kinds by name after every
    // specific kind above. Assignment rows store the canonical
    // name, so a name that matches nothing simply falls through
    // to the default account.
    if let Some(entity) = text("channelEntity").or_else(|| text("sourceEntity")) {
        for kind in ["landing", "woocommerce", "shopify", "custom"] {
            if !keys.iter().any(|(k, v)| *k == kind && *v == entity) {
                keys.push((kind, entity.clone()));
            }
        }
    }
    keys
}

impl AccountBook {
    fn account(&self, id: &str) -> Option<&Value> {
        self.accounts
            .iter()
            .find(|a| a.get("id").and_then(Value::as_str) == Some(id))
    }

    /// manual -> channel assignment -> default -> legacy.
    fn resolve(
        &self,
        s: &CourierState,
        courier: &str,
        order: Option<&Value>,
        manual: Option<uuid::Uuid>,
    ) -> Result<Resolved, ApiError> {
        if let Some(manual) = manual {
            let account = self
                .account(&manual.to_string())
                .ok_or_else(|| ApiError::bad("Selected courier account was not found"))?;
            if account.get("courier").and_then(Value::as_str) != Some(courier) {
                return Err(ApiError::bad(format!(
                    "Selected account does not belong to courier {courier}"
                )));
            }
            if account.get("enabled").and_then(Value::as_bool) == Some(false) {
                return Err(ApiError::bad(format!(
                    "Selected {courier} account '{}' is disabled",
                    account
                        .get("label")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                )));
            }
            return account_resolved(s, courier, account, None);
        }
        if let Some(order) = order {
            for (kind, key) in order_channel_keys(order) {
                let assignment = self.assignments.iter().find(|a| {
                    a.get("channelKind").and_then(Value::as_str) == Some(kind)
                        && (a.get("channelRefId").and_then(Value::as_str) == Some(key.as_str())
                            || a.get("channelName").and_then(Value::as_str) == Some(key.as_str()))
                });
                if let Some(assignment) = assignment {
                    let account_id = assignment
                        .get("accountId")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    match self.account(account_id) {
                        Some(account)
                            if account.get("enabled").and_then(Value::as_bool) != Some(false) =>
                        {
                            let separate = assignment
                                .get("separateStoreShopId")
                                .and_then(Value::as_str)
                                .map(str::to_string);
                            return account_resolved(s, courier, account, separate);
                        }
                        _ => {
                            tracing::warn!(
                                courier,
                                kind,
                                "assigned courier account missing/disabled; using default"
                            );
                        }
                    }
                }
            }
        }
        if let Some(default) = self.accounts.iter().find(|a| {
            a.get("courier").and_then(Value::as_str) == Some(courier)
                && a.get("isDefault").and_then(Value::as_bool) == Some(true)
                && a.get("enabled").and_then(Value::as_bool) != Some(false)
        }) {
            return account_resolved(s, courier, default, None);
        }
        if let Some(legacy) = &self.legacy
            && let Some(resolved) = legacy_resolved(s, courier, legacy)?
        {
            return Ok(resolved);
        }
        Err(ApiError::bad(format!(
            "{courier} is not configured or disabled"
        )))
    }
}

/// Credentials for non-order legs (balance/geo/track/cancel):
/// default account, else legacy row.
pub(super) async fn creds(
    s: &CourierState,
    t: uuid::Uuid,
    courier: &str,
) -> Result<Credentials, ApiError> {
    let book = load_book(s, t, courier).await?;
    Ok(book.resolve(s, courier, None, None)?.creds)
}

type Ctx = Option<Extension<TenantContext>>;

/// GET cities — pathao first else carrybee; none = Node empty shape.
pub async fn cities(State(s): State<CourierState>, ctx: Ctx) -> HandlerResult {
    geo(&s, &ctx, None).await
}
/// GET zones?cityId=
pub async fn zones(
    State(s): State<CourierState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    let city = q.get("cityId").cloned().unwrap_or_default();
    geo(&s, &ctx, Some(city)).await
}
async fn geo(s: &CourierState, ctx: &Ctx, city: Option<String>) -> HandlerResult {
    let t = tenant(ctx)?;
    let kind = if city.is_some() { "zones" } else { "cities" };
    // Configured-but-failing must not masquerade as "not configured"
    // (empty list, no retry) nor 400 the create-order form: try the
    // next courier, and if every configured courier fails answer
    // 503 with a human message so the client retries/backoffs.
    // Only "no courier enabled at all" is the 200 empty envelope.
    let mut configured = false;
    let mut last_err: Option<String> = None;
    for courier in ["pathao", "carrybee"] {
        let c = match creds(s, t, courier).await {
            Ok(c) => c,
            // creds() 400 = not configured/disabled: try next.
            Err(e) if e.0.status == 400 => continue,
            // DB/cipher failure: courier may be configured but
            // unreadable — count it, try next, surface 503 below.
            Err(e) => {
                configured = true;
                last_err = Some(e.0.message.as_str().unwrap_or_default().to_string());
                continue;
            }
        };
        configured = true;
        let p = match need_provider(s) {
            Ok(p) => p,
            Err(e) => {
                last_err = Some(e.0.message.as_str().unwrap_or_default().to_string());
                continue;
            }
        };
        match p.geo(courier, &c, city.as_deref()).await {
            Ok(v) => return Ok(Json(v)),
            Err(e) => last_err = Some(e.0),
        }
    }
    if configured {
        tracing::warn!(kind, error = ?last_err, "courier geo lookup failed for all configured couriers");
        return Err(ApiError(ecomate_core::error::HttpError::new(
            503,
            format!("Courier {kind} are temporarily unavailable. Please try again in a moment."),
        )));
    }
    Ok(Json(
        json!({kind: [], "courierConfigured": false, "source": null}),
    ))
}

/// GET steadfast/balance
pub async fn steadfast_balance(State(s): State<CourierState>, ctx: Ctx) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    Ok(Json(
        need_provider(&s)?
            .steadfast_balance(&c)
            .await
            .map_err(perr)?,
    ))
}
/// GET redx/parcel/{id} + redx/track/{id}
pub async fn redx_parcel(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    redx_read(&s, &ctx, &id, false).await
}
/// GET redx/track/{id}
pub async fn redx_track(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    redx_read(&s, &ctx, &id, true).await
}
async fn redx_read(s: &CourierState, ctx: &Ctx, id: &str, track: bool) -> HandlerResult {
    let t = tenant(ctx)?;
    let c = creds(s, t, "redx").await?;
    Ok(Json(
        need_provider(s)?
            .redx_parcel(&c, id, track)
            .await
            .map_err(perr)?,
    ))
}
/// GET redx/charge
pub async fn redx_charge(
    State(s): State<CourierState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    // Node validates before credential load.
    ecomate_integrations::outbound::provider::redx_charge_query(&q).map_err(perr)?;
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "redx").await?;
    Ok(Json(
        need_provider(&s)?.redx_charge(&c, &q).await.map_err(perr)?,
    ))
}
/// PATCH redx/cancel/{id}
pub async fn redx_cancel(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let reason = body
        .as_ref()
        .and_then(|Json(v)| v.get("reason").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "redx").await?;
    Ok(Json(
        need_provider(&s)?
            .redx_cancel(&c, &id, &reason)
            .await
            .map_err(perr)?,
    ))
}
/// GET carrybee/details/{id}
pub async fn carrybee_details(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "carrybee").await?;
    Ok(Json(
        need_provider(&s)?
            .carrybee_details(&c, &id)
            .await
            .map_err(perr)?,
    ))
}
/// POST carrybee/cancel/{id}
pub async fn carrybee_cancel(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let reason = body
        .as_ref()
        .and_then(|Json(v)| {
            v.get("reason")
                .or_else(|| v.get("cancellation_reason"))
                .and_then(Value::as_str)
        })
        .unwrap_or("")
        .to_string();
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "carrybee").await?;
    Ok(Json(
        need_provider(&s)?
            .carrybee_cancel(&c, &id, &reason)
            .await
            .map_err(perr)?,
    ))
}
/// Push one courier cancel (Node DispatchCancelService
/// callCourierCancel): carrybee/redx/pathao via provider client.
/// Caller wraps failure as 503 (nothing written yet).
pub(crate) async fn cancel_dispatch(
    s: &CourierState,
    t: uuid::Uuid,
    courier: &str,
    reference: &str,
    reason: &str,
) -> Result<Value, ApiError> {
    let p = need_provider(s)?;
    // Cancel with the account that booked it (Dispatch stamp),
    // even if since disabled; else default -> legacy.
    let book = load_book(s, t, courier).await?;
    let reference_owned = reference.to_string();
    let courier_owned = courier.to_string();
    let stamped: Option<uuid::Uuid> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Option<uuid::Uuid>,)> = sqlx::query_as(
                r#"SELECT "credentialSetId" FROM "Dispatch"
                   WHERE tenant_id=$1::uuid AND courier=$2
                     AND ("consignmentId"=$3 OR "trackingCode"=$3)
                   ORDER BY "createdAt" DESC LIMIT 1"#,
            )
            .bind(t)
            .bind(&courier_owned)
            .bind(&reference_owned)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.and_then(|r| r.0))
        })
    })
    .await?;
    let c = match stamped.and_then(|id| book.account(&id.to_string())) {
        Some(account) => account_resolved(s, courier, account, None)?.creds,
        None => book.resolve(s, courier, None, None)?.creds,
    };
    match courier {
        "carrybee" => p.carrybee_cancel(&c, reference, reason).await,
        "redx" => p.redx_cancel(&c, reference, reason).await,
        "pathao" => p.pathao_cancel(&c, reference).await,
        other => {
            return Err(ApiError::bad(format!(
                "{other} bookings cannot be cancelled from here"
            )));
        }
    }
    .map_err(perr)
}

/// GET pathao/info/{id}
pub async fn pathao_info(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "pathao").await?;
    Ok(Json(
        need_provider(&s)?
            .pathao_info(&c, &id)
            .await
            .map_err(perr)?,
    ))
}

/// Load orders enriched for booking (items+product name/weight,
/// payments) in request order; missing ids dropped (Node findMany).
async fn load_orders(
    s: &CourierState,
    t: uuid::Uuid,
    ids: &[String],
) -> Result<Vec<Value>, ApiError> {
    let ids = ids.to_vec();
    let ids_q = ids.clone();
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT to_jsonb(o) || jsonb_build_object(
                     'items', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                        'manualName', oi."manualName", 'quantity', oi.quantity,
                        'price', oi.price::text,
                        'product', CASE WHEN pr.id IS NULL THEN NULL ELSE
                          jsonb_build_object('name', pr.name,
                            'weightGram', pr."weightGram") END)
                        ORDER BY oi."createdAt")
                       FROM "OrderItem" oi
                       LEFT JOIN "Product" pr
                         ON pr.tenant_id=$1::uuid AND pr.id=oi."productId"
                       WHERE oi.tenant_id=$1::uuid AND oi."orderId"=o.id),
                       '[]'::jsonb),
                     'payments', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                        'status', pay.status::text, 'amount', pay.amount::text))
                       FROM "Payment" pay
                       WHERE pay.tenant_id=$1::uuid AND pay."orderId"=o.id),
                       '[]'::jsonb))
                   FROM "Order" o
                   WHERE o.tenant_id=$1::uuid AND o.id::text = ANY($2::text[])
                     AND o."trashedAt" IS NULL"#,
            )
            .bind(t)
            .bind(&ids_q)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
        })
    })
    .await?;
    let mut ordered = Vec::new();
    for id in ids {
        if let Some(o) = rows
            .iter()
            .find(|o| o.get("id").and_then(Value::as_str) == Some(id.as_str()))
        {
            ordered.push(o.clone());
        }
    }
    Ok(ordered)
}

/// Best-effort booking persistence (Node: DB failure after a real
/// booking logs, never un-books). Order stamp + Dispatch row +
/// dispatch log; column shapes verify at golden.
async fn persist_booking(
    s: &CourierState,
    t: uuid::Uuid,
    courier: &str,
    order: &Value,
    booked: &Value,
    resolved: &Resolved,
) {
    let order_id = order
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let Ok(order_uuid) = order_id.parse::<uuid::Uuid>() else {
        return;
    };
    let consignment = booked
        .get("consignmentId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let tracking = booked
        .get("trackingCode")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let tracking_url = booked
        .get("trackingUrl")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let amount = ecomate_integrations::outbound::courier_booking::collectable(order);
    let courier = courier.to_string();
    let credential_set_id = resolved.credential_set_id;
    let store_shop_id = resolved.store_shop_id.clone();
    let result = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"UPDATE "Order" SET "courierService"=$3,
                     "courierConsignmentId"=COALESCE(NULLIF($4,''),"courierConsignmentId"),
                     "courierTrackingCode"=COALESCE(NULLIF($5,''),"courierTrackingCode")
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(order_uuid)
            .bind(&courier)
            .bind(&consignment)
            .bind(&tracking)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                r#"INSERT INTO "Dispatch" (id, tenant_id, "orderId", courier,
                     "consignmentId", "trackingCode", "trackingUrl", status,
                     "courierAmount", "credentialSetId", "courierStoreShopId",
                     "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,NULLIF($4,''),
                     NULLIF($5,''),NULLIF($6,''),'DISPATCHED',$7::numeric,
                     $8,$9,now(),now())"#,
            )
            .bind(t)
            .bind(order_uuid)
            .bind(&courier)
            .bind(&consignment)
            .bind(&tracking)
            .bind(&tracking_url)
            .bind(amount.to_string())
            .bind(credential_set_id)
            .bind(&store_shop_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
    if let Err(e) = result {
        tracing::error!(error = ?e.0, "booking persisted failed after provider success");
    }
}

fn booking_err_value(
    id: &str,
    e: &ecomate_integrations::outbound::courier_booking::BookingError,
) -> Value {
    let mut out = json!({"id": id, "ok": false, "message": e.message,
        "courier": e.courier, "status": e.status});
    if let Some(errors) = &e.errors {
        out["errors"] = errors.clone();
    }
    out
}

fn manual_id(raw: Option<&str>) -> Result<Option<uuid::Uuid>, ApiError> {
    match raw.map(str::trim).filter(|v| !v.is_empty()) {
        None => Ok(None),
        Some(v) => v
            .parse::<uuid::Uuid>()
            .map(Some)
            .map_err(|_| ApiError::bad("credentialSetId must be a valid account id")),
    }
}

/// Group orders by resolved booking identity (account + Store/
/// Shop ID), preserving first-seen group and order sequence.
/// Resolution failures collect per order, never sink the batch.
type GroupedOrders<'a> = (Vec<(Resolved, Vec<&'a Value>)>, Vec<(&'a Value, String)>);

fn group_orders<'a>(
    book: &AccountBook,
    s: &CourierState,
    courier: &str,
    orders: &'a [Value],
    manual: Option<uuid::Uuid>,
) -> GroupedOrders<'a> {
    let mut groups: Vec<(Resolved, Vec<&Value>)> = Vec::new();
    let mut failed = Vec::new();
    for order in orders {
        match book.resolve(s, courier, Some(order), manual) {
            Ok(resolved) => {
                match groups.iter_mut().find(|(r, _)| {
                    r.credential_set_id == resolved.credential_set_id
                        && r.store_shop_id == resolved.store_shop_id
                }) {
                    Some((_, members)) => members.push(order),
                    None => groups.push((resolved, vec![order])),
                }
            }
            Err(e) => failed.push((order, e.0.message.as_str().unwrap_or_default().to_string())),
        }
    }
    (groups, failed)
}

/// POST dispatch/{courier} — already-dispatched + pending-payment
/// gates per order, then per-order resolved booking (manual
/// credentialSetId -> channel assignment -> default -> legacy).
pub async fn dispatch_book(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(courier): Path<String>,
    Json(dto): Json<super::dto::DispatchDto>,
) -> HandlerResult {
    super::handlers::assert_courier(&courier)?;
    let ids = dto.order_ids.clone().unwrap_or_default();
    if ids.is_empty() {
        return Err(ApiError::bad("orderIds is required"));
    }
    let manual = manual_id(dto.credential_set_id.as_deref())?;
    let p = need_provider(&s)?;
    let t = tenant(&ctx)?;
    let book = load_book(&s, t, &courier).await?;
    // Manual override validated before any booking happens.
    if manual.is_some() {
        book.resolve(&s, &courier, None, manual)?;
    }
    let orders = load_orders(&s, t, &ids).await?;
    let order_ids: Vec<String> = orders
        .iter()
        .filter_map(|o| o.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let courier2 = courier.clone();
    let dispatched: Vec<String> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String,)> = sqlx::query_as(
                r#"SELECT DISTINCT "orderId"::text FROM "Dispatch"
                   WHERE tenant_id=$1::uuid AND courier=$2
                     AND "orderId"::text = ANY($3::text[])"#,
            )
            .bind(t)
            .bind(&courier2)
            .bind(&order_ids)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
        })
    })
    .await?;
    let mut results = Vec::new();
    for order in &orders {
        let id = order.get("id").and_then(Value::as_str).unwrap_or_default();
        if dispatched.iter().any(|d| d == id) {
            results.push(json!({"id": id, "ok": false, "message": "Already dispatched"}));
            continue;
        }
        let pending = order
            .get("payments")
            .and_then(Value::as_array)
            .is_some_and(|ps| {
                ps.iter()
                    .any(|p| p.get("status").and_then(Value::as_str) == Some("PENDING"))
            });
        if pending {
            results.push(json!({"id": id, "ok": false,
                "message": "Cannot dispatch: order has payment(s) awaiting verification — verify or reject them first"}));
            continue;
        }
        let resolved = match book.resolve(&s, &courier, Some(order), manual) {
            Ok(r) => r,
            Err(e) => {
                results.push(json!({"id": id, "ok": false,
                    "message": e.0.message.as_str().unwrap_or_default()}));
                continue;
            }
        };
        match p.book(&courier, &resolved.creds, order).await {
            Ok(booked) => {
                persist_booking(&s, t, &courier, order, &booked, &resolved).await;
                let mut out = json!({"id": id, "ok": true});
                if let (Some(o), Some(b)) = (out.as_object_mut(), booked.as_object()) {
                    for (k, v) in b {
                        o.insert(k.clone(), v.clone());
                    }
                }
                results.push(out);
            }
            Err(e) => results.push(booking_err_value(id, &e)),
        }
    }
    Ok(Json(Value::Array(results)))
}

/// POST steadfast/bulk {orderIds, credentialSetId?} → {success,
/// failed}. Orders group by resolved account; each group books
/// with its own credentials (no Store/Shop ID for Steadfast).
pub async fn steadfast_bulk(
    State(s): State<CourierState>,
    ctx: Ctx,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let ids = order_ids(&body);
    let manual = manual_id(
        body.as_ref()
            .and_then(|Json(v)| v.get("credentialSetId").and_then(Value::as_str)),
    )?;
    let p = need_provider(&s)?;
    let t = tenant(&ctx)?;
    let book = load_book(&s, t, "steadfast").await?;
    if manual.is_some() {
        book.resolve(&s, "steadfast", None, manual)?;
    }
    let orders = load_orders(&s, t, &ids).await?;
    let (groups, failed) = group_orders(&book, &s, "steadfast", &orders, manual);
    let mut success: Vec<Value> = Vec::new();
    let mut failed_out: Vec<Value> = failed
        .iter()
        .map(|(order, message)| {
            json!({"orderId": order.get("displayId"), "message": message,
                   "courier": "steadfast"})
        })
        .collect();
    for (resolved, members) in &groups {
        let member_values: Vec<Value> = members.iter().map(|o| (*o).clone()).collect();
        let out = p
            .steadfast_bulk(&resolved.creds, &member_values)
            .await
            .map_err(|e| ApiError::bad(e.message))?;
        if let Some(entries) = out.get("success").and_then(Value::as_array) {
            for entry in entries {
                let invoice = entry
                    .get("orderId")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if let Some(order) = members
                    .iter()
                    .find(|o| o.get("displayId").and_then(Value::as_str) == Some(invoice))
                {
                    persist_booking(&s, t, "steadfast", order, entry, resolved).await;
                }
                success.push(entry.clone());
            }
        }
        if let Some(entries) = out.get("failed").and_then(Value::as_array) {
            failed_out.extend(entries.iter().cloned());
        }
    }
    Ok(Json(json!({"success": success, "failed": failed_out})))
}

/// POST pathao/bulk {orderIds, credentialSetId?} → accepted/async
/// shape. Per-group booking: one account/Store ID per provider
/// call; a failed group reports per-order, others still book.
pub async fn pathao_bulk(
    State(s): State<CourierState>,
    ctx: Ctx,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let ids = order_ids(&body);
    let manual = manual_id(
        body.as_ref()
            .and_then(|Json(v)| v.get("credentialSetId").and_then(Value::as_str)),
    )?;
    let p = need_provider(&s)?;
    let t = tenant(&ctx)?;
    let book = load_book(&s, t, "pathao").await?;
    if manual.is_some() {
        book.resolve(&s, "pathao", None, manual)?;
    }
    let orders = load_orders(&s, t, &ids).await?;
    let (groups, failed) = group_orders(&book, &s, "pathao", &orders, manual);
    let mut results: Vec<Value> = failed
        .iter()
        .map(|(order, message)| {
            json!({"id": order.get("id"), "displayId": order.get("displayId"),
                   "ok": false, "accepted": false, "message": message})
        })
        .collect();
    let mut accepted = 0usize;
    let mut first_error: Option<String> = None;
    for (resolved, members) in &groups {
        let member_values: Vec<Value> = members.iter().map(|o| (*o).clone()).collect();
        match p.pathao_bulk(&resolved.creds, &member_values).await {
            Ok(out) => {
                for order in members {
                    persist_booking(&s, t, "pathao", order, &json!({}), resolved).await;
                }
                accepted += members.len();
                if let Some(entries) = out.get("results").and_then(Value::as_array) {
                    results.extend(entries.iter().cloned());
                }
            }
            Err(e) => {
                first_error.get_or_insert_with(|| e.message.clone());
                for order in members {
                    results.push(json!({"id": order.get("id"),
                        "displayId": order.get("displayId"),
                        "ok": false, "accepted": false, "message": e.message}));
                }
            }
        }
    }
    if accepted == 0
        && let Some(message) = first_error
    {
        return Err(ApiError::bad(message));
    }
    Ok(Json(json!({
        "accepted": accepted > 0,
        "message": "Pathao bulk accepted, processing — results arrive automatically; check the dispatch list.",
        "count": accepted,
        "results": results,
    })))
}

fn order_ids(body: &Option<Json<Value>>) -> Vec<String> {
    body.as_ref()
        .and_then(|Json(v)| v.get("orderIds").and_then(Value::as_array).cloned())
        .unwrap_or_default()
        .iter()
        .filter_map(|v| v.as_str().map(str::to_string))
        .collect()
}
fn page_all(q: &HashMap<String, String>) -> (Option<i64>, Option<bool>) {
    (
        q.get("page").and_then(|v| v.parse().ok()),
        if q.get("all").map(String::as_str) == Some("false") {
            Some(false)
        } else {
            None
        },
    )
}

/// GET steadfast/payments?page=&all=
pub async fn steadfast_payments(
    State(s): State<CourierState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    let (page, all) = page_all(&q);
    Ok(Json(
        need_provider(&s)?
            .steadfast_payments(&c, page, all)
            .await
            .map_err(|e| ApiError::bad(e.message))?,
    ))
}
/// GET steadfast/payment/{id}
pub async fn steadfast_payment(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    Ok(Json(
        need_provider(&s)?
            .steadfast_payment(&c, &id)
            .await
            .map_err(|e| ApiError::bad(e.message))?,
    ))
}
/// GET steadfast/police-stations
pub async fn steadfast_police_stations(State(s): State<CourierState>, ctx: Ctx) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    Ok(Json(
        need_provider(&s)?
            .steadfast_police_stations(&c)
            .await
            .map_err(|e| ApiError::bad(e.message))?,
    ))
}
/// GET steadfast/returns?page=&all=
pub async fn steadfast_returns(
    State(s): State<CourierState>,
    ctx: Ctx,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    let (page, all) = page_all(&q);
    Ok(Json(
        need_provider(&s)?
            .steadfast_returns(&c, page, all)
            .await
            .map_err(|e| ApiError::bad(e.message))?,
    ))
}
/// GET steadfast/return/{id}
pub async fn steadfast_return(
    State(s): State<CourierState>,
    ctx: Ctx,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    Ok(Json(
        need_provider(&s)?
            .steadfast_return(&c, &id)
            .await
            .map_err(|e| ApiError::bad(e.message))?,
    ))
}
/// POST steadfast/return {consignment_id|invoice|tracking_code,reason}
pub async fn steadfast_create_return(
    State(s): State<CourierState>,
    ctx: Ctx,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let c = creds(&s, t, "steadfast").await?;
    let body = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    Ok(Json(
        need_provider(&s)?
            .steadfast_create_return(&c, &body)
            .await
            .map_err(|e| ApiError::bad(e.message))?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_keys_priority_and_kinds() {
        let order = json!({"website_id": "w1", "showroomId": "s1",
            "channel": "MESSAGING", "channelEntity": "Page A"});
        assert_eq!(
            order_channel_keys(&order),
            vec![
                ("website", "w1".to_string()),
                ("showroom", "s1".to_string()),
                ("messaging", "Page A".to_string()),
                ("landing", "Page A".to_string()),
                ("woocommerce", "Page A".to_string()),
                ("shopify", "Page A".to_string()),
                ("custom", "Page A".to_string())
            ]
        );
        let call = json!({"channel": "PHONE_CALL", "channelEntity": "Hotline"});
        assert_eq!(
            order_channel_keys(&call),
            vec![
                ("call_center", "Hotline".to_string()),
                ("landing", "Hotline".to_string()),
                ("woocommerce", "Hotline".to_string()),
                ("shopify", "Hotline".to_string()),
                ("custom", "Hotline".to_string())
            ]
        );
        let landing = json!({"channel": "LANDING_PAGE",
            "channelEntity": "Eid Offer", "landingPageId": "lp1"});
        assert_eq!(
            order_channel_keys(&landing)[0],
            ("landing", "lp1".to_string())
        );
        let woo = json!({"channel": "WOOCOMMERCE",
            "channelEntity": "My Woo Store"});
        assert!(order_channel_keys(&woo)
            .contains(&("woocommerce", "My Woo Store".to_string())));
        assert!(order_channel_keys(&json!({})).is_empty());
    }

    #[test]
    fn steadfast_never_carries_store_shop() {
        let mut fields: HashMap<String, String> = [
            ("apiKey".into(), "k".into()),
            ("storeId".into(), "9".into()),
            ("shopId".into(), "8".into()),
        ]
        .into();
        apply_store_shop("steadfast", &mut fields, &Some("7".into()));
        assert!(!fields.contains_key("storeId"));
        assert!(!fields.contains_key("shopId"));
    }

    #[test]
    fn redx_shop_mirrors_to_pickup() {
        let mut fields = HashMap::new();
        apply_store_shop("redx", &mut fields, &Some("42".into()));
        assert_eq!(fields.get("shopId").map(String::as_str), Some("42"));
        assert_eq!(fields.get("pickupStoreId").map(String::as_str), Some("42"));
    }
}
