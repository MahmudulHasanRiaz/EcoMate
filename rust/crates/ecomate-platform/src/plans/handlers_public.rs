//! Public plans/add-ons (Node public-plans.controller).

use axum::Json;
use axum::extract::State;
use serde_json::{Value, json};

use super::pricing::{decimal_to_number, resolve_version_pricing};
use super::repo_write;
use crate::error::HandlerResult;
use crate::state::PlatformState;

/// GET /api/public/plans (unauthenticated).
pub async fn public_plans(State(state): State<PlatformState>) -> HandlerResult {
    let plans = state
        .system_read("plans.public-read", |conn| {
            Box::pin(async move { repo_write::public_plans(conn).await })
        })
        .await?;
    let out: Vec<Value> = plans
        .into_iter()
        .map(|plan| {
            let current = plan
                .get("versions")
                .and_then(Value::as_array)
                .and_then(|v| v.first().cloned());
            let pricing = resolve_version_pricing(current.as_ref().unwrap_or(&json!({})));
            let metering = pricing.get("metering").cloned().unwrap_or(Value::Null);
            json!({
                "id": plan["id"], "slug": plan["slug"], "name": plan["name"],
                "description": plan["description"], "isFree": plan["isFree"],
                "badge": plan["badge"], "sortOrder": plan["sortOrder"],
                "price": current.as_ref().map(|c| decimal_to_number(c.get("price"))).unwrap_or(Value::Null),
                "currency": current.as_ref().and_then(|c| c.get("currency")).cloned().unwrap_or(json!("BDT")),
                "interval": current.as_ref().and_then(|c| c.get("interval")).cloned().unwrap_or(json!("MONTHLY")),
                "trialDays": current.as_ref().and_then(|c| c.get("trialDays")).cloned().unwrap_or(json!(0)),
                "features": current.as_ref().and_then(|c| c.get("features")).cloned().unwrap_or(json!([])),
                "limits": current.as_ref().and_then(|c| c.get("limits")).cloned().unwrap_or(json!({})),
                "baseFee": if current.is_some() {
                    pricing.get("baseFee").and_then(|b| b.get("amount")).cloned().unwrap_or(Value::Null)
                } else { Value::Null },
                "billingCycle": pricing.get("billingCycle").cloned().unwrap_or(Value::Null),
                "perOrderRate": metering.get("ratePerUnit").cloned().unwrap_or(Value::Null),
                "minimumMonthly": metering.get("minimumMonthly").cloned().unwrap_or(Value::Null),
                "includedOrders": metering.get("included").cloned().unwrap_or(Value::Null),
                "freeMonths": pricing.get("freeMonths").cloned().unwrap_or(json!(0)),
                "oneTimeFees": pricing.get("oneTimeFees").and_then(Value::as_array)
                    .map(|fees| fees.iter().map(|f| json!({
                        "label": f["label"], "amount": f["amount"],
                    })).collect::<Vec<_>>())
                    .unwrap_or_default(),
            })
        })
        .collect();
    Ok(Json(json!(out)))
}

/// GET /api/public/add-ons (unauthenticated).
pub async fn public_add_ons(State(state): State<PlatformState>) -> HandlerResult {
    let add_ons = state
        .system_read("plans.public-read", |conn| {
            Box::pin(async move { repo_write::public_add_ons(conn).await })
        })
        .await?;
    let out: Vec<Value> = add_ons
        .into_iter()
        .map(|a| {
            json!({
                "id": a["id"], "slug": a["slug"], "name": a["name"],
                "description": a["description"],
                "price": decimal_to_number(a.get("price")),
                "currency": a["currency"], "interval": a["interval"],
                "intervalDays": a.get("intervalDays").cloned().unwrap_or(Value::Null),
                "features": a["features"], "sortOrder": a["sortOrder"],
            })
        })
        .collect();
    Ok(Json(json!(out)))
}
