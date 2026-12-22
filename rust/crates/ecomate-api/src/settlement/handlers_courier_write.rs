//! Wave 18 handlers: courier write/money legs + apply-credit.
//! Node: courier-settlement.controller.ts DTO validation
//! messages + customer-credit.controller.ts.

use std::str::FromStr;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::{TxOptions, with_tenant};
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{Value, json};

use super::courier_logic::{preview_correction, test_finance_rule};
use super::dto::{ActorContext, ApiError, InvoiceListQuery};
use super::handlers::{HandlerResult, SettlementState, money, read_opts, tenant_uuid};
use super::repo_courier::AccountFilter;
use super::{
    repo_courier_adjust, repo_courier_finance, repo_courier_money, repo_courier_write, repo_credit,
};
use crate::tenant_middleware::TenantContext;

type Actor = Option<Extension<ActorContext>>;
fn actor_id(actor: Actor) -> Option<String> {
    actor.and_then(|Extension(a)| a.0)
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AckQuery {
    invoice_id: Option<String>,
}

/// POST exceptions/:id/acknowledge?invoiceId=
pub(crate) async fn ack_exception(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Actor,
    Path(id): Path<String>,
    Query(q): Query<AckQuery>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let invoice_id = q
        .invoice_id
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad("invoiceId is required"))?;
    let actor = actor_id(actor);
    Ok(Json(
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                repo_courier_write::ack_exception(conn, t, &invoice_id, &id, actor.as_deref()).await
            })
        })
        .await?,
    ))
}

/// POST invoices/:id/adjustments
pub(crate) async fn create_adjustment(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let class = body
        .get("adjustmentClass")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if !matches!(class.as_str(), "source" | "cost" | "settlement") {
        return Err(ApiError::bad(
            "adjustmentClass must be one of the following values: source, cost, settlement",
        ));
    }
    let field = body
        .get("field")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad("field must be a string"))?
        .to_string();
    let counterpart = match body.get("counterpart") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if matches!(s.as_str(), "net" | "gross" | "variance") => {
            Some(s.clone())
        }
        _ => {
            return Err(ApiError::bad(
                "counterpart must be one of the following values: net, gross, variance",
            ));
        }
    };
    let row_id = body
        .get("rowId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let reason = body
        .get("reason")
        .and_then(Value::as_str)
        .map(str::to_string);
    let adjusted = body.get("adjustedValue").cloned().unwrap_or(json!(0));
    let actor = actor_id(actor);
    Ok(Json(
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                repo_courier_adjust::create_adjustment(
                    conn,
                    t,
                    &id,
                    row_id.as_deref(),
                    &class,
                    &field,
                    &adjusted,
                    reason.as_deref(),
                    counterpart.as_deref(),
                    actor.as_deref(),
                )
                .await
            })
        })
        .await?,
    ))
}

/// POST invoices/:id/adjustments/preview (pure).
pub(crate) async fn adjustment_preview(
    Path(_id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let delta = |key: &str| -> Result<Decimal, ApiError> {
        match body.get(key) {
            Some(v) => money(v),
            None => Err(ApiError::bad(format!(
                "{key} must be a number conforming to the specified constraints"
            ))),
        }
    };
    let counterpart = body.get("counterpart").and_then(Value::as_str);
    if let Some(cp) = counterpart
        && !matches!(cp, "net" | "gross" | "variance")
    {
        return Err(ApiError::bad(
            "counterpart must be one of the following values: net, gross, variance",
        ));
    }
    Ok(Json(preview_correction(
        delta("deltaG")?,
        delta("deltaC")?,
        delta("deltaN")?,
        counterpart,
    )))
}

/// POST adjustments/:id/reverse
pub(crate) async fn reverse_adjustment(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let reason = body
        .get("reason")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad("reason must be a string"))?
        .to_string();
    let actor = actor_id(actor);
    Ok(Json(
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                repo_courier_adjust::reverse_adjustment(conn, t, &id, &reason, actor.as_deref())
                    .await
            })
        })
        .await?,
    ))
}

/// POST invoices/:id/discard
pub(crate) async fn discard(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    Ok(Json(
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            Box::pin(async move { repo_courier_money::discard(conn, t, &id).await })
        })
        .await?,
    ))
}

/// POST invoices/:id/reclaim-stale
pub(crate) async fn reclaim_stale(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Actor,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let actor = actor_id(actor);
    Ok(Json(
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                repo_courier_money::reclaim_stale(conn, t, &id, actor.as_deref()).await
            })
        })
        .await?,
    ))
}

/// POST invoices/:id/repair-accounting and post-accounting
/// (Node routes both to repairAccounting).
pub(crate) async fn repair_accounting(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Actor,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let actor = actor_id(actor);
    Ok(Json(
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                repo_courier_money::repair_accounting(conn, t, &id, actor.as_deref()).await
            })
        })
        .await?,
    ))
}

/// POST invoices/:id/finalize (claim tx, then accounting tx;
/// accounting failure surfaces as ACCOUNTING_FAILED + warning).
pub(crate) async fn finalize(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Actor,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let actor = actor_id(actor);
    let phase = with_tenant(&state.db, t, TxOptions::default(), |conn| {
        let actor = actor.clone();
        let id = id.clone();
        Box::pin(async move {
            repo_courier_money::finalize_phase1(conn, t, &id, actor.as_deref()).await
        })
    })
    .await?;
    let totals = phase.totals.clone();
    let cost_writes = phase.cost_writes;
    let enabled = with_tenant(&state.db, t, read_opts(), |conn| {
        Box::pin(async move { repo_courier_money::accounting_enabled(conn, t).await })
    })
    .await
    .unwrap_or(false);
    let (state_name, accounting_status);
    let mut journal_id = Value::Null;
    let mut warnings: Vec<String> = Vec::new();
    if !enabled {
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            let id = id.clone();
            Box::pin(
                async move { repo_courier_money::finalize_skip_accounting(conn, t, &id).await },
            )
        })
        .await?;
        state_name = "ACCOUNTING_SKIPPED_ACCOUNTING_DISABLED";
        accounting_status = "SKIPPED_ACCOUNTING_DISABLED";
        warnings.push(
            "Accounting is disabled; the invoice is finalized but no journal was posted.".into(),
        );
    } else {
        let posted = with_tenant(&state.db, t, TxOptions::default(), |conn| {
            let actor = actor.clone();
            let id = id.clone();
            Box::pin(async move {
                repo_courier_money::finalize_post_accounting(conn, t, &id, &phase, actor.as_deref())
                    .await
            })
        })
        .await;
        match posted {
            Ok(journal) => {
                journal_id = json!(journal);
                state_name = "ACCOUNTING_POSTED";
                accounting_status = "POSTED";
            }
            Err(e) => {
                let message =
                    e.0.message
                        .as_str()
                        .unwrap_or("Internal server error")
                        .to_string();
                with_tenant(&state.db, t, TxOptions::default(), |conn| {
                    let actor = actor.clone();
                    let id = id.clone();
                    let message = message.clone();
                    Box::pin(async move {
                        repo_courier_money::finalize_mark_failed(
                            conn,
                            t,
                            &id,
                            &message,
                            actor.as_deref(),
                        )
                        .await
                    })
                })
                .await?;
                state_name = "ACCOUNTING_FAILED";
                accounting_status = "FAILED";
                warnings.push(format!(
                    "Accounting posting failed: {message}. Use Repair to retry."
                ));
            }
        }
    }
    Ok(Json(json!({"invoiceId": id, "state": state_name,
        "accountingStatus": accounting_status,
        "journalEntryId": journal_id, "totals": totals,
        "warnings": warnings, "costWrites": cost_writes})))
}

/// GET reconciliation queue.
pub(crate) async fn reconciliation(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<InvoiceListQuery>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let page = q
        .page
        .as_deref()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(1)
        .max(1);
    let limit = q
        .limit
        .as_deref()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(25)
        .clamp(1, 100);
    let account = AccountFilter::from_query(q.credential_set_id.as_deref());
    let courier = q.courier.clone();
    Ok(Json(
        with_tenant(&state.db, t, read_opts(), |conn| {
            Box::pin(async move {
                repo_courier_finance::reconciliation_queue(
                    conn,
                    t,
                    page,
                    limit,
                    courier.as_deref(),
                    account.mode,
                    account.id.as_deref(),
                )
                .await
            })
        })
        .await?,
    ))
}

/// GET rows/:rowId
pub(crate) async fn row_detail(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(row_id): Path<String>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    Ok(Json(
        with_tenant(&state.db, t, read_opts(), |conn| {
            Box::pin(async move { repo_courier_write::row_detail(conn, t, &row_id).await })
        })
        .await?,
    ))
}

/// POST rows/:rowId/match
pub(crate) async fn row_match(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Actor,
    Path(row_id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let order_id = body
        .get("orderId")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad("orderId must be a string"))?
        .to_string();
    let reason = body
        .get("reason")
        .and_then(Value::as_str)
        .map(str::to_string);
    let actor = actor_id(actor);
    Ok(Json(
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                repo_courier_write::manual_match(
                    conn,
                    t,
                    &row_id,
                    &order_id,
                    reason.as_deref(),
                    actor.as_deref(),
                )
                .await
            })
        })
        .await?,
    ))
}

/// POST rows/:rowId/revalidate
pub(crate) async fn row_revalidate(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(row_id): Path<String>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    Ok(Json(
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            Box::pin(async move { repo_courier_write::revalidate_row(conn, t, &row_id).await })
        })
        .await?,
    ))
}

/// POST finance-rules (approve).
pub(crate) async fn approve_finance_rule(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Actor,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let courier = body
        .get("courier")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad("courier must be a string"))?
        .to_string();
    let net_rule = body
        .get("netRule")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    const ALLOWED: [&str; 4] = [
        "declared_field",
        "collected_minus_charges",
        "billing_when_no_collection",
        "component_sum",
    ];
    if !ALLOWED.contains(&net_rule.as_str()) {
        // DTO @IsIn fires before service check in Node.
        return Err(ApiError::bad(format!(
            "netRule must be one of the following values: {}",
            ALLOWED.join(", ")
        )));
    }
    const SUPPORTED: [&str; 4] = ["steadfast", "pathao", "redx", "carrybee"];
    if !SUPPORTED.contains(&courier.as_str()) {
        return Err(ApiError::bad(format!(
            "Unknown courier \"{courier}\". Supported couriers: {}.",
            SUPPORTED.join(", ")
        )));
    }
    let format = body
        .get("format")
        .and_then(Value::as_str)
        .map(str::to_string);
    let components = body
        .get("chargeComponents")
        .cloned()
        .unwrap_or_else(|| json!([]));
    let identifier_order = body
        .get("identifierOrder")
        .cloned()
        .unwrap_or_else(|| json!([]));
    let dec_or = |key: &str, default: i64| -> Decimal {
        body.get(key)
            .and_then(|v| money(v).ok())
            .unwrap_or_else(|| Decimal::from(default))
    };
    let threshold = dec_or("residualThreshold", 100);
    let tolerance = dec_or("tolerance", 1);
    let note = body.get("note").and_then(Value::as_str).map(str::to_string);
    let actor = actor_id(actor);
    Ok(Json(
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            Box::pin(async move {
                repo_courier_finance::approve_finance_rule(
                    conn,
                    t,
                    &courier,
                    format.as_deref(),
                    &net_rule,
                    &components,
                    &identifier_order,
                    threshold,
                    tolerance,
                    note.as_deref(),
                    actor.as_deref(),
                )
                .await
            })
        })
        .await?,
    ))
}

/// POST finance-rules/test (pure).
pub(crate) async fn test_finance_rule_handler(Json(body): Json<Value>) -> HandlerResult {
    let net_rule = body
        .get("netRule")
        .and_then(Value::as_str)
        .unwrap_or_default();
    const ALLOWED: [&str; 4] = [
        "declared_field",
        "collected_minus_charges",
        "billing_when_no_collection",
        "component_sum",
    ];
    if !ALLOWED.contains(&net_rule) {
        return Err(ApiError::bad(format!(
            "netRule must be one of the following values: {}",
            ALLOWED.join(", ")
        )));
    }
    Ok(Json(test_finance_rule(&body)))
}

/// GET orders/:orderId/cost-projection
pub(crate) async fn cost_projection(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    Path(order_id): Path<String>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    Ok(Json(
        with_tenant(&state.db, t, read_opts(), |conn| {
            Box::pin(async move { repo_courier_finance::cost_projection(conn, t, &order_id).await })
        })
        .await?,
    ))
}

/// POST /api/orders/:id/apply-credit
pub(crate) async fn apply_credit(
    State(state): State<SettlementState>,
    ctx: Option<Extension<TenantContext>>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant_uuid(&ctx)?;
    let raw = body.get("amount").cloned().unwrap_or(Value::Null);
    let requested = match &raw {
        Value::Number(n) => Decimal::from_str(&n.to_string()).ok(),
        Value::String(s) => Decimal::from_str(s.trim()).ok(),
        _ => None,
    };
    let Some(requested) = requested.filter(|d| *d > Decimal::ZERO && d.normalize().scale() <= 2)
    else {
        return Err(ApiError::bad(
            "Credit amount must be a positive amount with at most 2 decimal places",
        ));
    };
    let user_id = actor_id(actor).unwrap_or_default();
    Ok(Json(
        with_tenant(&state.db, t, TxOptions::default(), |conn| {
            Box::pin(
                async move { repo_credit::apply_credit(conn, t, &id, requested, &user_id).await },
            )
        })
        .await?,
    ))
}
