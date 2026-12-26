//! Gateway config handlers. Credential VALUES never returned;
//! supplied non-blank values are encrypted enc:v1: via the cipher
//! seam before the SQL blank=keep merge (Node
//! encryptGatewayCredentials). Cipher unwired + secret supplied =
//! honest conditional 501, never plaintext at rest.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::{TxOptions, with_tenant};
use ecomate_domain::orders::normalize_phone;
use serde_json::{Map, Value, json};

use super::dto::{AdminGatewaysQuery, ApiError, BankAccountBody, GatewaysQuery};
use super::handlers::{HandlerResult, PaymentsState, read_opts, tenant_uuid};
use super::repo_gateways;
use crate::guard::can_use;
use crate::tenant_middleware::TenantContext;
use std::collections::HashSet;

/// Held entitlement snapshot (feed-handler pattern).
pub(crate) fn held_features(ctx: &Option<Extension<TenantContext>>) -> HashSet<String> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.record.features.clone())
        .unwrap_or_default()
        .into_iter()
        .collect()
}

/// Catalogue micro for a gateway row: known provider codes map to
/// `gateway_<code>`, seeded `cash`/`cod` to `gateway_cod`, and
/// bank/manual-type gateways to `gateway_manual`. Unknown custom
/// codes have no catalogue key (None = fail closed everywhere:
/// hidden from lists, denied on configure/use; disabling an
/// existing row stays allowed via the upsert enabled=false leg).
pub(crate) fn gateway_feature(code: &str, gateway_type: Option<&str>) -> Option<&'static str> {
    match code.trim().to_ascii_lowercase().as_str() {
        "bkash" => Some("gateway_bkash"),
        "nagad" => Some("gateway_nagad"),
        "rocket" => Some("gateway_rocket"),
        "sslcommerz" => Some("gateway_sslcommerz"),
        "surjopay" => Some("gateway_surjopay"),
        "aamarpay" => Some("gateway_aamarpay"),
        "piprapay" => Some("gateway_piprapay"),
        "cash" | "cod" => Some("gateway_cod"),
        "bank" | "manual" => Some("gateway_manual"),
        _ if gateway_type == Some("manual") => Some("gateway_manual"),
        _ => None,
    }
}

/// Pure entitlement decision over a held set (unit-testable):
/// unknown code/type = not entitled (fail closed).
pub(crate) fn gateway_entitled_held(
    held: &HashSet<String>,
    code: &str,
    gateway_type: Option<&str>,
) -> bool {
    match gateway_feature(code, gateway_type) {
        Some(f) => can_use(held, f),
        None => false,
    }
}

fn gateway_entitled(ctx: &Option<Extension<TenantContext>>, row: &Value) -> bool {
    gateway_entitled_held(
        &held_features(ctx),
        row.get("code").and_then(Value::as_str).unwrap_or_default(),
        row.get("type").and_then(Value::as_str),
    )
}

/// Deny configuring/using a gateway whose micro is not held, and
/// any unknown gateway code (no catalogue micro to hold).
/// Disabling an existing gateway stays allowed (downgrade path).
fn assert_gateway(
    ctx: &Option<Extension<TenantContext>>,
    code: &str,
    gateway_type: Option<&str>,
) -> Result<(), ApiError> {
    match gateway_feature(code, gateway_type) {
        Some(f) if !can_use(&held_features(ctx), f) => Err(ApiError::forbidden(format!(
            "Feature \"{f}\" is not included in your plan"
        ))),
        None => Err(ApiError::forbidden(format!(
            "Unknown payment gateway \"{code}\" is not included in your plan"
        ))),
        _ => Ok(()),
    }
}

fn filter_entitled(ctx: &Option<Extension<TenantContext>>, rows: Vec<Value>) -> Vec<Value> {
    rows.into_iter()
        .filter(|r| gateway_entitled(ctx, r))
        .collect()
}

const OPTION_TYPES: [&str; 3] = ["FULL_PAYMENT", "PARTIAL_PAYMENT", "CASH_ON_DELIVERY"];

fn body_object(body: Value) -> Result<Map<String, Value>, ApiError> {
    match body {
        Value::Object(map) => Ok(map),
        _ => Err(ApiError::bad("Request body must be an object")),
    }
}

/// Encrypt supplied credential values (enc:v1:), Node rule: only
/// non-blank strings not already prefixed; others pass through
/// (merge in SQL drops blanks/nulls = blank=keep).
fn encrypt_credentials(
    state: &PaymentsState,
    body: &Map<String, Value>,
) -> Result<String, ApiError> {
    let Some(Value::Object(creds)) = body.get("credentials") else {
        return Ok("{}".to_string());
    };
    let mut out = Map::new();
    for (key, value) in creds {
        match value {
            Value::String(s) if !s.trim().is_empty() && !s.starts_with("enc:v1:") => {
                let Some(cipher) = &state.cipher else {
                    return Err(ApiError::not_ported(
                        "gateway credential encryption (cipher seam unwired)",
                    ));
                };
                let encrypted = cipher
                    .encrypt(s)
                    .map_err(|_| ApiError::not_ported("gateway credential encryption"))?;
                out.insert(key.clone(), Value::String(format!("enc:v1:{encrypted}")));
            }
            other => {
                out.insert(key.clone(), other.clone());
            }
        }
    }
    Ok(Value::Object(out).to_string())
}

fn normalized_phone(body: &Map<String, Value>) -> Option<String> {
    body.get("phoneNumber")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .and_then(normalize_phone)
}

/// GET /api/gateways (public)
pub(crate) async fn list_gateways(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<GatewaysQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let is_pos = q.surface.as_deref() == Some("pos");
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_gateways::public_list(conn, tenant_id, is_pos).await })
    })
    .await?;
    // Node public list is entitlement-filtered (domain payments doc).
    Ok(Json(json!(filter_entitled(&ctx, rows))))
}

/// POST /api/gateways
pub(crate) async fn create_gateway(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let body = body_object(body)?;
    let code = body
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    assert_gateway(&ctx, &code, body.get("type").and_then(Value::as_str))?;
    let write = super::repo_gateway_write::GatewayWrite {
        code,
        phone_number: normalized_phone(&body),
        credentials_json: encrypt_credentials(&state, &body)?,
    };
    let created = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            super::repo_gateway_write::write_gateway(conn, tenant_id, &body, &write, true).await
        })
    })
    .await?;
    Ok(Json(created))
}

/// PUT /api/gateways/:code
pub(crate) async fn upsert_gateway(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(code): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let body = body_object(body)?;
    if body.get("enabled").and_then(Value::as_bool) != Some(false) {
        assert_gateway(&ctx, &code, body.get("type").and_then(Value::as_str))?;
    }
    let write = super::repo_gateway_write::GatewayWrite {
        code,
        phone_number: normalized_phone(&body),
        credentials_json: encrypt_credentials(&state, &body)?,
    };
    let saved = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            super::repo_gateway_write::write_gateway(conn, tenant_id, &body, &write, false).await
        })
    })
    .await?;
    Ok(Json(saved))
}

/// GET /api/gateways/admin
pub(crate) async fn list_admin(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<AdminGatewaysQuery>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            repo_gateways::list_admin(conn, tenant_id, q.option_type.as_deref()).await
        })
    })
    .await?;
    Ok(Json(json!(filter_entitled(&ctx, rows))))
}

/// GET /api/gateways/options
pub(crate) async fn list_options(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    // Self-heal ensure writes, so read-write tx (Node ensure first).
    let mut rows = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo_gateways::list_options(conn, tenant_id).await })
    })
    .await?;
    for option in &mut rows {
        if let Some(gateways) = option.get_mut("gateways").and_then(Value::as_array_mut) {
            gateways.retain(|g| gateway_entitled(&ctx, g));
        }
    }
    // Entitled providers with no PaymentGateway row yet must still
    // be visible as honest unconfigured cards (audit cycle-10:
    // Billing listed bKash/Nagad/… while Gateways showed only
    // Bank+COD because options were ensured but gateway rows were
    // never seeded). Saving a card creates the row via the
    // existing PUT /gateways/:code upsert. Same entitlement source
    // (held features) Billing reports.
    let held = held_features(&ctx);
    let present: HashSet<String> = rows
        .iter()
        .filter_map(|o| o.get("gateways").and_then(Value::as_array))
        .flatten()
        .filter_map(|g| g.get("code").and_then(Value::as_str))
        .map(|c| c.to_ascii_lowercase())
        .collect();
    const CATALOGUE: &[(&str, &str, &str)] = &[
        ("bkash", "bKash", "api"),
        ("nagad", "Nagad", "api"),
        ("rocket", "Rocket", "api"),
        ("sslcommerz", "SSLCommerz", "api"),
        ("surjopay", "ShurjoPay", "api"),
        ("aamarpay", "AamarPay", "api"),
        ("piprapay", "PipraPay", "api"),
        ("bank", "Bank", "manual"),
    ];
    let unconfigured: Vec<Value> = CATALOGUE
        .iter()
        .enumerate()
        .filter(|(_, (code, _, ty))| {
            !present.contains(*code) && gateway_entitled_held(&held, code, Some(ty))
        })
        .map(|(i, (code, name, ty))| {
            json!({
                "id": format!("unconfigured:{code}"),
                "code": code,
                "name": name,
                "type": ty,
                "paymentOptionType": "FULL_PAYMENT",
                "paymentOptionName": "Full Payment",
                "enabled": false,
                "mode": if *ty == "api" { "sandbox" } else { "personal" },
                "phoneNumber": null,
                "accountId": null,
                "account": null,
                "credentialKeys": [],
                "sortOrder": 100 + i as i64,
                "unconfigured": true,
            })
        })
        .collect();
    if !unconfigured.is_empty() {
        if let Some(full) = rows
            .iter_mut()
            .find(|o| o.get("type").and_then(Value::as_str) == Some("FULL_PAYMENT"))
        {
            if let Some(gateways) = full.get_mut("gateways").and_then(Value::as_array_mut) {
                gateways.extend(unconfigured);
            }
        }
    }
    Ok(Json(json!(rows)))
}

/// PUT /api/gateways/options/:type
pub(crate) async fn upsert_option(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(type_): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    if !OPTION_TYPES.contains(&type_.as_str()) {
        return Err(ApiError::bad(format!(
            "Invalid payment option type: \"{type_}\""
        )));
    }
    let body = body_object(body)?;
    let saved = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo_gateways::upsert_option(conn, tenant_id, &type_, &body).await })
    })
    .await?;
    Ok(Json(saved))
}

/// GET /api/gateways/payment-form
pub(crate) async fn payment_form(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_gateways::payment_form(conn, tenant_id).await })
    })
    .await?;
    Ok(Json(json!(filter_entitled(&ctx, rows))))
}

/// GET /api/gateways/:code
pub(crate) async fn find_one(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(code): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let code_lookup = code.clone();
    let row = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move { repo_gateways::find_one(conn, tenant_id, &code_lookup).await })
    })
    .await?;
    match row {
        Some(gateway) => {
            assert_gateway(
                &ctx,
                gateway.get("code").and_then(Value::as_str).unwrap_or(&code),
                gateway.get("type").and_then(Value::as_str),
            )?;
            Ok(Json(gateway))
        }
        None => Err(ApiError::not_found(format!("Gateway \"{code}\" not found"))),
    }
}

fn validate_bank_body(dto: &BankAccountBody, create: bool) -> Result<(), ApiError> {
    let required: [(&str, &Option<String>); 5] = [
        ("bankName", &dto.bank_name),
        ("accountHolderName", &dto.account_holder_name),
        ("accountNumber", &dto.account_number),
        ("branchName", &dto.branch_name),
        ("routingNumber", &dto.routing_number),
    ];
    for (field, value) in required {
        match value {
            None if create => {
                return Err(ApiError::bad(format!("{field} should not be empty")));
            }
            Some(v) if v.trim().is_empty() => {
                return Err(ApiError::bad(format!("{field} should not be empty")));
            }
            _ => {}
        }
    }
    match dto.account_type.as_deref() {
        None if create => {
            return Err(ApiError::bad(
                "accountType must be one of the following values: SAVINGS, CURRENT",
            ));
        }
        Some(t) if !matches!(t, "SAVINGS" | "CURRENT") => {
            return Err(ApiError::bad(
                "accountType must be one of the following values: SAVINGS, CURRENT",
            ));
        }
        _ => {}
    }
    if dto.sort_order.is_some_and(|s| s < 0) {
        return Err(ApiError::bad("sortOrder must not be less than 0"));
    }
    Ok(())
}

/// GET /api/gateways/bank-accounts
pub(crate) async fn list_bank_accounts(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(
            async move { super::repo_overrides_bank::list_bank_accounts(conn, tenant_id).await },
        )
    })
    .await?;
    Ok(Json(json!(rows)))
}

/// POST /api/gateways/bank-accounts
pub(crate) async fn create_bank_account(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<BankAccountBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    assert_gateway(&ctx, "bank", None)?;
    validate_bank_body(&dto, true)?;
    let created = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            super::repo_overrides_bank::create_bank_account(conn, tenant_id, &dto).await
        })
    })
    .await?;
    Ok(Json(created))
}

/// PUT /api/gateways/bank-accounts/:id
pub(crate) async fn update_bank_account(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<BankAccountBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    assert_gateway(&ctx, "bank", None)?;
    validate_bank_body(&dto, false)?;
    let updated = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            super::repo_overrides_bank::update_bank_account(conn, tenant_id, &id, &dto).await
        })
    })
    .await?;
    Ok(Json(updated))
}

/// DELETE /api/gateways/bank-accounts/:id
pub(crate) async fn delete_bank_account(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            super::repo_overrides_bank::delete_bank_account(conn, tenant_id, &id).await
        })
    })
    .await?;
    Ok(Json(json!({ "deleted": true })))
}

/// GET product/combo overrides (shared).
pub(crate) async fn list_overrides(
    state: PaymentsState,
    ctx: Option<Extension<TenantContext>>,
    column: &'static str,
    id: String,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts(), |conn| {
        Box::pin(async move {
            super::repo_overrides_bank::list_overrides(conn, tenant_id, column, &id).await
        })
    })
    .await?;
    Ok(Json(json!(rows)))
}

pub(crate) async fn get_product_overrides(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(product_id): Path<String>,
) -> HandlerResult {
    list_overrides(state, ctx, "productId", product_id).await
}

pub(crate) async fn get_combo_overrides(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path(combo_id): Path<String>,
) -> HandlerResult {
    list_overrides(state, ctx, "comboId", combo_id).await
}

async fn upsert_override(
    state: PaymentsState,
    ctx: Option<Extension<TenantContext>>,
    kind: &'static str,
    id: String,
    type_: String,
    body: Value,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let body = body_object(body)?;
    let saved = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            super::repo_overrides_bank::upsert_override(conn, tenant_id, kind, &id, &type_, &body)
                .await
        })
    })
    .await?;
    Ok(Json(saved))
}

pub(crate) async fn put_product_override(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path((product_id, type_)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    upsert_override(state, ctx, "product", product_id, type_, body).await
}

pub(crate) async fn put_combo_override(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path((combo_id, type_)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    upsert_override(state, ctx, "combo", combo_id, type_, body).await
}

async fn delete_override(
    state: PaymentsState,
    ctx: Option<Extension<TenantContext>>,
    kind: &'static str,
    id: String,
    type_: String,
) -> HandlerResult {
    let tenant_id = tenant_uuid(&ctx)?;
    let (id_lookup, type_lookup) = (id.clone(), type_.clone());
    let deleted = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            super::repo_overrides_bank::delete_override(
                conn,
                tenant_id,
                kind,
                &id_lookup,
                &type_lookup,
            )
            .await
        })
    })
    .await?;
    match deleted {
        Some(row) => Ok(Json(row)),
        None => Err(ApiError::not_found(format!(
            "{} override not found for {} {}, type {}",
            if kind == "product" {
                "Product"
            } else {
                "Combo"
            },
            kind,
            id,
            type_
        ))),
    }
}

pub(crate) async fn delete_product_override(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path((product_id, type_)): Path<(String, String)>,
) -> HandlerResult {
    delete_override(state, ctx, "product", product_id, type_).await
}

pub(crate) async fn delete_combo_override(
    State(state): State<PaymentsState>,
    ctx: Option<Extension<TenantContext>>,
    Path((combo_id, type_)): Path<(String, String)>,
) -> HandlerResult {
    delete_override(state, ctx, "combo", combo_id, type_).await
}

#[cfg(test)]
mod tests {
    use super::{gateway_entitled_held, gateway_feature};
    use std::collections::HashSet;
    #[test]
    fn gateway_feature_mapping() {
        assert_eq!(gateway_feature("nagad", None), Some("gateway_nagad"));
        assert_eq!(
            gateway_feature("SSLCommerz", None),
            Some("gateway_sslcommerz")
        );
        assert_eq!(gateway_feature("cash", None), Some("gateway_cod"));
        assert_eq!(gateway_feature("cod", None), Some("gateway_cod"));
        assert_eq!(gateway_feature("bank", None), Some("gateway_manual"));
        assert_eq!(
            gateway_feature("custom-x", Some("manual")),
            Some("gateway_manual")
        );
        assert_eq!(gateway_feature("custom-x", Some("api")), None);
    }

    #[test]
    fn unknown_gateway_fails_closed() {
        let all: HashSet<String> = ["*".to_string()].into_iter().collect();
        // Even a wildcard plan cannot entitle an unknown code.
        assert!(!gateway_entitled_held(&all, "custom-x", Some("api")));
        assert!(!gateway_entitled_held(&all, "", None));
        // Custom manual-type gateway rides gateway_manual.
        let manual: HashSet<String> = ["gateway_manual".to_string()].into_iter().collect();
        assert!(gateway_entitled_held(&manual, "custom-x", Some("manual")));
        assert!(!gateway_entitled_held(
            &HashSet::new(),
            "custom-x",
            Some("manual")
        ));
        // Known code needs its own micro.
        assert!(!gateway_entitled_held(&manual, "bkash", None));
    }
}
