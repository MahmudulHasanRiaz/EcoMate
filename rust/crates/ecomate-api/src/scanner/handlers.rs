//! Thin scanner handlers (Node scanner.service.ts + purposes).
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct ScannerState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

pub async fn list_purposes(State(_s): State<ScannerState>) -> HandlerResult {
    Ok(Json(Value::Array(
        PURPOSES
            .iter()
            .map(|(purpose, label, description)| {
                json!({"purpose": purpose, "label": label,
                       "description": description})
            })
            .collect(),
    )))
}

fn req_string(body: &Value, field: &str) -> Result<String, ApiError> {
    body.get(field)
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| ApiError::bad(format!("{field} must be a string")))
}

fn opt_purpose(body: &Value) -> Result<Option<String>, ApiError> {
    match body.get("purpose") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(p)) if is_purpose(p) => Ok(Some(p.clone())),
        Some(_) => Err(ApiError::bad(
            "purpose must be one of the following values: DISPATCH_HANDED_OVER, DISPATCH_RETURN, ORDER_STATUS, STICKER_PRINT, RETURN_RECEIVE",
        )),
    }
}

/// Generic resolveScanIdentifier outcome (Node scanner-resolver).
pub(super) async fn generic_resolve(
    s: &ScannerState,
    t: Uuid,
    raw: &str,
) -> Result<Value, ApiError> {
    let identifier = normalize_identifier(raw);
    let base = |status: &str, message: Option<String>| {
        let mut o = json!({"status": status, "identifier": identifier,
                           "dispatches": [], "order": null});
        if let Some(m) = message
            && let Value::Object(ref mut map) = o
        {
            map.insert("message".into(), json!(m));
        }
        o
    };
    if identifier.is_empty() {
        return Ok(base(
            "not_found",
            Some("Nothing to scan — the input was empty.".into()),
        ));
    }
    let ident = identifier.clone();
    let outcome = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| {
            Box::pin(async move {
                let status_map = repo::status_map(conn, t).await?;
                if is_order_number(&ident) {
                    let found = repo::order_with_dispatches(conn, t, &ident).await?;
                    return Ok::<_, ApiError>(match found {
                        None => json!({"status": "not_found",
                            "identifier": ident, "dispatches": [],
                            "order": null,
                            "message": format!("No order found for \"{ident}\".")}),
                        Some((order, dispatches)) => {
                            let previews: Vec<Value> =
                                dispatches.iter().map(dispatch_preview).collect();
                            let preview = order_preview(&order, &status_map);
                            if previews.len() > 1 {
                                json!({"status": "selection_required",
                                    "identifier": ident,
                                    "message": "Multiple dispatches are linked to this order. Select the dispatch to continue.",
                                    "dispatches": previews, "order": preview})
                            } else {
                                json!({"status": "resolved",
                                    "identifier": ident,
                                    "dispatches": previews, "order": preview})
                            }
                        }
                    });
                }
                let core = alnum_core(&ident);
                let candidates =
                    repo::dispatch_candidates(conn, t, &ident, &core).await?;
                let matched: Vec<Value> = candidates
                    .into_iter()
                    .filter(|d| {
                        ["consignmentId", "trackingCode"]
                            .iter()
                            .filter_map(|k| d.get(*k).and_then(|v| v.as_str()))
                            .any(|id| {
                                normalize_identifier(id) == ident
                                    || alnum_core(&normalize_identifier(id)) == core
                            })
                    })
                    .collect();
                if matched.is_empty() {
                    return Ok(json!({"status": "not_found",
                        "identifier": ident, "dispatches": [],
                        "order": null,
                        "message": format!("No dispatch found for \"{ident}\". Check the code and try again.")}));
                }
                let previews: Vec<Value> =
                    matched.iter().map(dispatch_preview).collect();
                let order = matched
                    .first()
                    .and_then(|d| d.get("order"))
                    .filter(|v| !v.is_null())
                    .map(|o| order_preview(o, &status_map));
                if previews.len() > 1 {
                    Ok(json!({"status": "selection_required",
                        "identifier": ident,
                        "message": "Multiple dispatches found. Select the dispatch to continue.",
                        "dispatches": previews, "order": order}))
                } else {
                    Ok(json!({"status": "resolved", "identifier": ident,
                        "dispatches": previews, "order": order}))
                }
            })
        },
    )
    .await?;
    Ok(outcome)
}

pub async fn resolve(
    State(s): State<ScannerState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let identifier = req_string(&body, "identifier")?;
    let purpose = opt_purpose(&body)?;
    // Linked-candidate purpose legs (return/exchange enrichment)
    // have no seam here: honest 501, never a bare generic outcome
    // dressed as the purpose result.
    if matches!(
        purpose.as_deref(),
        Some("DISPATCH_RETURN") | Some("RETURN_RECEIVE")
    ) {
        return Err(ApiError::not_implemented(
            "not yet ported (wave13: scanner return-purpose resolve — linked return/exchange candidate leg not in state)",
        ));
    }
    let mut outcome = generic_resolve(&s, t, &identifier).await?;
    let status = outcome
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    if status != "not_found" {
        match purpose.as_deref() {
            Some("DISPATCH_HANDED_OVER") => {
                let many = outcome
                    .get("dispatches")
                    .and_then(|v| v.as_array())
                    .is_some_and(|a| a.len() > 1);
                if many && let Value::Object(ref mut o) = outcome {
                    o.insert("status".into(), json!("selection_required"));
                    o.insert("message".into(), json!("Multiple dispatches are linked to this order. Select the dispatch to continue."));
                }
            }
            Some("ORDER_STATUS") | Some("STICKER_PRINT") => {
                let order = outcome.get("order").cloned().unwrap_or(Value::Null);
                if order.is_null() {
                    if let Value::Object(ref mut o) = outcome {
                        o.insert("status".into(), json!("not_found"));
                        o.insert(
                            "message".into(),
                            json!("No order found for this identifier."),
                        );
                    }
                } else if purpose.as_deref() == Some("ORDER_STATUS")
                    && order.get("kind").and_then(|v| v.as_str()) == Some("RETURN")
                    && let Value::Object(ref mut o) = outcome
                {
                    o.insert("status".into(), json!("not_found"));
                    o.insert("message".into(), json!("This is a Return Order — its status is managed by the return workflow, not by order status updates."));
                }
            }
            _ => {}
        }
    }
    Ok(Json(outcome))
}

fn opt_uuid(body: &Value, field: &str) -> Result<(), ApiError> {
    match body.get(field) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::String(v)) if Uuid::parse_str(v).is_ok() => Ok(()),
        Some(_) => Err(ApiError::bad(format!("{field} must be a UUID"))),
    }
}

fn opt_uuid4_array(body: &Value, field: &str) -> Result<(), ApiError> {
    match body.get(field) {
        None | Some(Value::Null) => Ok(()),
        Some(Value::Array(a))
            if a.iter().all(|v| {
                v.as_str()
                    .and_then(|s| Uuid::parse_str(s).ok())
                    .is_some_and(|u| u.get_version_num() == 4)
            }) =>
        {
            Ok(())
        }
        Some(Value::Array(_)) => Err(ApiError::bad(format!(
            "each value in {field} must be a UUID"
        ))),
        Some(_) => Err(ApiError::bad(format!("{field} must be an array"))),
    }
}

/// ScanExecuteDto validation, then purpose execute (execute.rs,
/// Node ScannerService.execute + purpose handlers).
pub async fn scan(
    State(s): State<ScannerState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let purpose = opt_purpose(&body)?.ok_or_else(|| {
        ApiError::bad(
            "purpose must be one of the following values: DISPATCH_HANDED_OVER, DISPATCH_RETURN, ORDER_STATUS, STICKER_PRINT, RETURN_RECEIVE",
        )
    })?;
    let identifier = req_string(&body, "identifier")?;
    for f in [
        "dispatchId",
        "orderId",
        "targetStatusId",
        "returnId",
        "exchangeId",
    ] {
        opt_uuid(&body, f)?;
    }
    opt_uuid4_array(&body, "dispatchIds")?;
    opt_uuid4_array(&body, "orderIds")?;
    if let Some(items) = body.get("items").filter(|v| !v.is_null()) {
        let arr = items
            .as_array()
            .ok_or_else(|| ApiError::bad("items must be an array"))?;
        for it in arr {
            opt_uuid(it, "productId")?;
            if it.get("productId").is_none() {
                return Err(ApiError::bad("productId must be a UUID"));
            }
            opt_uuid(it, "variantId")?;
            match it.get("quantity").and_then(|v| v.as_i64()) {
                Some(q) if q >= 1 => {}
                _ => {
                    return Err(ApiError::bad("quantity must not be less than 1"));
                }
            }
            if let Some(dq) = it.get("damagedQuantity").filter(|v| !v.is_null())
                && dq.as_i64().is_none_or(|q| q < 0)
            {
                return Err(ApiError::bad("damagedQuantity must not be less than 0"));
            }
        }
    }
    let opt_id = |f: &str| body.get(f).and_then(Value::as_str).map(str::to_string);
    let id_array = |f: &str| {
        body.get(f)
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    };
    let params = super::execute::ScanParams {
        purpose,
        identifier,
        dispatch_id: opt_id("dispatchId"),
        dispatch_ids: id_array("dispatchIds"),
        order_id: opt_id("orderId"),
        order_ids: id_array("orderIds"),
        target_status_id: opt_id("targetStatusId"),
        return_id: opt_id("returnId"),
        exchange_id: opt_id("exchangeId"),
        items: body
            .get("items")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
    };
    let actor = super::execute::Actor {
        user_id: user
            .as_ref()
            .map(|Extension(u)| u.user_id.clone())
            .unwrap_or_default(),
        email: user
            .as_ref()
            .map(|Extension(u)| u.email.clone())
            .unwrap_or_default(),
    };
    let out = super::execute::execute(&s, t, &ctx, &user, &params, &actor).await?;
    Ok(Json(out))
}
