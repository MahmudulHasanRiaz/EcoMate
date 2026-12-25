//! Margin legs (wave 28 lane 2): per-tenant monthly-normalised
//! revenue (plan + active add-ons) vs metered cost (UsageDaily
//! units × effective rate-card unitCost, exact Decimal, HALF_UP
//! once per tenant), checked against the effective commercial
//! config margin floor. No ACTIVE config = Node's plain 500.

use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::collections::BTreeMap;

use super::repo;
use super::repo_write::{bad, decimal_number, decimal_of, parse_poisha, poisha_number, some};
use crate::error::ApiError;
use ecomate_core::error::HttpError;

struct MarginContext {
    config: Value,
    minimum_margin_pct: Decimal,
    rate_card_version: Option<i64>,
    unit_costs: BTreeMap<String, Decimal>,
}

async fn margin_context(conn: &mut PgConnection) -> Result<MarginContext, ApiError> {
    let configs = repo::commercial_configs(conn, "effective", None).await?;
    let Some(config) = configs.into_iter().next() else {
        return Err(ApiError(HttpError::new(
            500,
            "No ACTIVE commercial config — set margin and buffer before pricing",
        )));
    };
    let minimum_margin_pct = decimal_of(&config["minimumMarginPct"]).unwrap_or(Decimal::ZERO);
    let cards = repo::rate_cards(conn, "effective").await?;
    let (rate_card_version, unit_costs) = match cards.into_iter().next() {
        Some(card) => {
            let mut costs = BTreeMap::new();
            if let Some(entries) = card["entries"].as_array() {
                for entry in entries {
                    if let (Some(key), Some(cost)) =
                        (entry["meterKey"].as_str(), decimal_of(&entry["unitCost"]))
                    {
                        costs.insert(key.to_string(), cost);
                    }
                }
            }
            (card["version"].as_i64(), costs)
        }
        None => (None, BTreeMap::new()),
    };
    Ok(MarginContext {
        config,
        minimum_margin_pct,
        rate_card_version,
        unit_costs,
    })
}

/// Monthly-normalised poisha for a period price.
fn monthly_poisha(price_poisha: i128, interval: &str, days: Option<i64>) -> i128 {
    match interval {
        "YEARLY" => (price_poisha * 2 + 12) / 24,
        "CUSTOM" => {
            let days = i128::from(days.unwrap_or(30).max(1));
            (price_poisha * 60 + days) / (days * 2)
        }
        "ONE_TIME" => 0,
        _ => price_poisha,
    }
}

fn row_units(row: &Value, costs: &BTreeMap<String, Decimal>) -> Decimal {
    let Some(obj) = row.as_object() else {
        return Decimal::ZERO;
    };
    if let Some(metric) = obj.get("metric").and_then(Value::as_str) {
        if let Some(cost) = costs.get(metric) {
            for key in ["value", "quantity", "count", "units", "amount"] {
                if let Some(units) = obj.get(key).and_then(decimal_of) {
                    return units * *cost;
                }
            }
        }
        return Decimal::ZERO;
    }
    let mut total = Decimal::ZERO;
    for (metric, cost) in costs {
        if let Some(units) = obj.get(metric).and_then(decimal_of) {
            total += units * *cost;
        }
    }
    total
}

fn margin_view(
    tenant: &Value,
    revenue_poisha: i128,
    cost_poisha: i128,
    ctx: &MarginContext,
) -> Value {
    let margin_poisha = revenue_poisha - cost_poisha;
    let margin_pct = if revenue_poisha > 0 {
        (Decimal::from_i128_with_scale(margin_poisha, 0) * Decimal::from(100)
            / Decimal::from_i128_with_scale(revenue_poisha, 0))
        .round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
    } else {
        Decimal::ZERO
    };
    // Floor price: cost / (1 - minMargin/100), HALF_UP once.
    let floor_poisha = if ctx.minimum_margin_pct < Decimal::from(100) {
        let divisor = Decimal::ONE - ctx.minimum_margin_pct / Decimal::from(100);
        if divisor > Decimal::ZERO {
            (Decimal::from_i128_with_scale(cost_poisha, 0) / divisor)
                .round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero)
                .to_string()
                .parse::<i128>()
                .unwrap_or(0)
        } else {
            0
        }
    } else {
        0
    };
    json!({
        "tenantId": tenant["id"],
        "tenantName": tenant["name"],
        "tenantSlug": tenant["slug"],
        "planName": tenant["planName"],
        "revenue": poisha_number(revenue_poisha),
        "cost": poisha_number(cost_poisha),
        "margin": poisha_number(margin_poisha),
        "marginPct": decimal_number(margin_pct),
        "minimumMarginPct": decimal_number(ctx.minimum_margin_pct),
        "belowFloor": margin_pct < ctx.minimum_margin_pct,
        "floorPrice": poisha_number(floor_poisha),
    })
}

async fn tenant_margins(
    conn: &mut PgConnection,
    ctx: &MarginContext,
    only_tenant: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    let (where_sql, binds): (String, Vec<Option<String>>) = match only_tenant {
        Some(id) => ("WHERE t.id::text = $1::text ".to_string(), vec![some(id)]),
        None => (
            "WHERE t.status <> 'DELETED'::\"TenantStatus\" ".to_string(),
            Vec::new(),
        ),
    };
    let sql = format!(
        "SELECT jsonb_build_object('id', t.id, 'name', t.name, 'slug', t.slug, \
           'planName', p.name, 'price', pv.price::text, \
           'interval', pv.interval::text, 'intervalDays', pv.\"intervalDays\", \
           'subscriptionId', s.id, \
           'addOns', COALESCE((SELECT jsonb_agg(jsonb_build_object( \
               'price', COALESCE(sa.\"priceOverride\", a.price)::text, \
               'interval', COALESCE(sa.\"intervalOverride\", a.interval)::text, \
               'intervalDays', CASE WHEN sa.\"intervalOverride\" IS NOT NULL \
                 THEN sa.\"intervalDaysOverride\" ELSE a.\"intervalDays\" END, \
               'quantity', sa.quantity)) \
             FROM \"SubscriptionAddOn\" sa JOIN \"AddOn\" a ON a.id = sa.\"addOnId\" \
             WHERE sa.\"subscriptionId\" = s.id AND sa.\"endedAt\" IS NULL), \
             '[]'::jsonb)) \
         FROM \"Tenant\" t \
         LEFT JOIN \"Subscription\" s ON s.\"tenantId\" = t.id \
         LEFT JOIN \"PlanVersion\" pv ON pv.id = COALESCE(s.\"planVersionId\", t.\"planVersionId\") \
         LEFT JOIN \"Plan\" p ON p.id = pv.\"planId\" \
         {where_sql}ORDER BY t.name ASC, t.id ASC LIMIT 1000"
    );
    let tenants = crate::rowjson::fetch_json(conn, &sql, &binds).await?;
    // Usage cost per tenant (bounded recent rows).
    let usage_sql = match only_tenant {
        Some(_) => {
            "SELECT to_jsonb(u) || jsonb_build_object('tenantId', u.\"tenantId\"::text) \
             FROM \"UsageDaily\" u WHERE u.\"tenantId\"::text = $1::text \
             ORDER BY u.date DESC, u.\"updatedAt\" DESC LIMIT 5000"
        }
        None => {
            "SELECT to_jsonb(u) || jsonb_build_object('tenantId', u.\"tenantId\"::text) \
             FROM \"UsageDaily\" u ORDER BY u.date DESC, u.\"updatedAt\" DESC LIMIT 20000"
        }
    };
    let usage = crate::rowjson::fetch_json(conn, usage_sql, &binds).await?;
    let mut cost_by_tenant: BTreeMap<String, Decimal> = BTreeMap::new();
    for row in &usage {
        if let Some(tid) = row["tenantId"].as_str() {
            *cost_by_tenant
                .entry(tid.to_string())
                .or_insert(Decimal::ZERO) += row_units(row, &ctx.unit_costs);
        }
    }
    let mut views: Vec<Value> = Vec::new();
    for tenant in &tenants {
        let mut revenue = monthly_poisha(
            parse_poisha(tenant["price"].as_str().unwrap_or("0")).unwrap_or(0),
            tenant["interval"].as_str().unwrap_or("MONTHLY"),
            tenant["intervalDays"].as_i64(),
        );
        if let Some(add_ons) = tenant["addOns"].as_array() {
            for add_on in add_ons {
                let price = parse_poisha(add_on["price"].as_str().unwrap_or("0")).unwrap_or(0);
                let quantity = add_on["quantity"].as_i64().unwrap_or(1).max(1);
                revenue += monthly_poisha(
                    price * i128::from(quantity),
                    add_on["interval"].as_str().unwrap_or("MONTHLY"),
                    add_on["intervalDays"].as_i64(),
                );
            }
        }
        let tenant_id = tenant["id"].as_str().unwrap_or_default();
        let cost_bdt = cost_by_tenant
            .get(tenant_id)
            .copied()
            .unwrap_or(Decimal::ZERO);
        let cost_poisha = (cost_bdt * Decimal::from(100))
            .round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero)
            .to_string()
            .parse::<i128>()
            .unwrap_or(0);
        views.push(margin_view(tenant, revenue, cost_poisha, ctx));
    }
    Ok(views)
}

fn pct_of(view: &Value) -> Decimal {
    decimal_of(&view["marginPct"]).unwrap_or(Decimal::ZERO)
}

/// GET /api/pricing/margin/dashboard
pub async fn margin_dashboard(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let ctx = margin_context(conn).await?;
    let mut tenants = tenant_margins(conn, &ctx, None).await?;
    tenants.sort_by_key(pct_of);
    let revenue: i128 = tenants
        .iter()
        .map(|t| parse_poisha(&t["revenue"].to_string()).unwrap_or(0))
        .sum();
    let cost: i128 = tenants
        .iter()
        .map(|t| parse_poisha(&t["cost"].to_string()).unwrap_or(0))
        .sum();
    let below = tenants
        .iter()
        .filter(|t| t["belowFloor"].as_bool() == Some(true))
        .count();
    let margin_pct = if revenue > 0 {
        (Decimal::from_i128_with_scale(revenue - cost, 0) * Decimal::from(100)
            / Decimal::from_i128_with_scale(revenue, 0))
        .round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
    } else {
        Decimal::ZERO
    };
    Ok(json!({
        "commercialConfigVersion": ctx.config["version"],
        "minimumMarginPct": decimal_number(ctx.minimum_margin_pct),
        "rateCardVersion": ctx.rate_card_version,
        "costKnown": ctx.rate_card_version.is_some(),
        "totals": {
            "revenue": poisha_number(revenue),
            "cost": poisha_number(cost),
            "margin": poisha_number(revenue - cost),
            "marginPct": decimal_number(margin_pct),
            "tenantCount": tenants.len(),
            "belowFloorCount": below,
        },
        "tenants": tenants,
    }))
}

/// GET /api/pricing/margin/tenants/{id}
pub async fn margin_tenant(conn: &mut PgConnection, tenant_id: &str) -> Result<Value, ApiError> {
    let ctx = margin_context(conn).await?;
    let views = tenant_margins(conn, &ctx, Some(tenant_id)).await?;
    let mut view = views
        .into_iter()
        .next()
        .ok_or_else(|| ApiError::not_found("Tenant"))?;
    if let Some(obj) = view.as_object_mut() {
        obj.insert(
            "commercialConfigVersion".into(),
            ctx.config["version"].clone(),
        );
        obj.insert("rateCardVersion".into(), json!(ctx.rate_card_version));
        obj.insert("costKnown".into(), json!(ctx.rate_card_version.is_some()));
    }
    Ok(view)
}

/// CSV body for GET /api/pricing/margin/export.
pub async fn margin_export_csv(conn: &mut PgConnection) -> Result<String, ApiError> {
    let dashboard = margin_dashboard(conn).await?;
    let cell = |v: &Value| -> String {
        let text = match v {
            Value::Null => String::new(),
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        if text.contains([',', '"', '\n']) {
            format!("\"{}\"", text.replace('"', "\"\""))
        } else {
            text
        }
    };
    let cols = [
        "tenantId",
        "tenantName",
        "tenantSlug",
        "planName",
        "revenue",
        "cost",
        "margin",
        "marginPct",
        "minimumMarginPct",
        "belowFloor",
        "floorPrice",
    ];
    let mut csv = cols.join(",");
    csv.push('\n');
    if let Some(tenants) = dashboard["tenants"].as_array() {
        for tenant in tenants {
            let cells: Vec<String> = cols.iter().map(|c| cell(&tenant[*c])).collect();
            csv.push_str(&cells.join(","));
            csv.push('\n');
        }
    }
    Ok(csv)
}

async fn scenario_base(
    conn: &mut PgConnection,
    ctx: &MarginContext,
    body: &Value,
) -> Result<(Value, i128, i128), ApiError> {
    if let Some(tenant_id) = body["tenantId"].as_str() {
        let views = tenant_margins(conn, ctx, Some(tenant_id)).await?;
        let view = views
            .into_iter()
            .next()
            .ok_or_else(|| ApiError::not_found("Tenant"))?;
        let revenue = parse_poisha(&view["revenue"].to_string()).unwrap_or(0);
        let cost = parse_poisha(&view["cost"].to_string()).unwrap_or(0);
        return Ok((view, revenue, cost));
    }
    let revenue = body
        .get("revenue")
        .or_else(|| body.get("price"))
        .and_then(super::repo_write::money_poisha)
        .ok_or_else(|| bad("tenantId or revenue is required"))?;
    let cost = body
        .get("cost")
        .and_then(super::repo_write::money_poisha)
        .unwrap_or(0);
    Ok((
        json!({ "id": Value::Null, "name": Value::Null, "slug": Value::Null, "planName": Value::Null }),
        revenue,
        cost,
    ))
}

fn scaled(poisha: i128, pct: Option<&Value>) -> i128 {
    match pct.and_then(decimal_of) {
        Some(pct) => (Decimal::from_i128_with_scale(poisha, 0)
            * (Decimal::ONE + pct / Decimal::from(100)))
        .round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero)
        .to_string()
        .parse::<i128>()
        .unwrap_or(poisha),
        None => poisha,
    }
}

/// POST /api/pricing/margin/what-if — scenario over a tenant or
/// supplied revenue/cost, with % deltas applied exactly once.
pub async fn margin_what_if(conn: &mut PgConnection, body: &Value) -> Result<Value, ApiError> {
    let ctx = margin_context(conn).await?;
    let (base, revenue, cost) = scenario_base(conn, &ctx, body).await?;
    let revenue = match body.get("price").filter(|_| body["tenantId"].is_string()) {
        Some(price) => {
            super::repo_write::money_poisha(price).ok_or_else(|| bad("price must be a number"))?
        }
        None => scaled(revenue, body.get("revenueDeltaPct")),
    };
    let cost = scaled(
        scaled(cost, body.get("costDeltaPct")),
        body.get("usageDeltaPct"),
    );
    let tenant_stub = json!({
        "id": base["tenantId"],
        "name": base["tenantName"],
        "slug": base["tenantSlug"],
        "planName": base["planName"],
    });
    let mut view = margin_view(&tenant_stub, revenue.max(0), cost.max(0), &ctx);
    if let Some(obj) = view.as_object_mut() {
        obj.insert(
            "commercialConfigVersion".into(),
            ctx.config["version"].clone(),
        );
        obj.insert("rateCardVersion".into(), json!(ctx.rate_card_version));
    }
    Ok(view)
}

/// POST /api/pricing/margin/floor-check — is a proposed price at
/// or above the margin floor for this tenant/cost?
pub async fn margin_floor_check(conn: &mut PgConnection, body: &Value) -> Result<Value, ApiError> {
    let ctx = margin_context(conn).await?;
    let price = body
        .get("price")
        .and_then(super::repo_write::money_poisha)
        .filter(|p| *p >= 0)
        .ok_or_else(|| bad("price must be a non-negative number"))?;
    let (base, _revenue, cost) = scenario_base(conn, &ctx, body).await?;
    let tenant_stub = json!({
        "id": base["tenantId"],
        "name": base["tenantName"],
        "slug": base["tenantSlug"],
        "planName": base["planName"],
    });
    let view = margin_view(&tenant_stub, price, cost.max(0), &ctx);
    let floor = parse_poisha(&view["floorPrice"].to_string()).unwrap_or(0);
    Ok(json!({
        "ok": price >= floor,
        "price": poisha_number(price),
        "floorPrice": view["floorPrice"],
        "marginPct": view["marginPct"],
        "minimumMarginPct": view["minimumMarginPct"],
        "cost": view["cost"],
        "tenantId": view["tenantId"],
        "commercialConfigVersion": ctx.config["version"],
        "rateCardVersion": ctx.rate_card_version,
    }))
}
