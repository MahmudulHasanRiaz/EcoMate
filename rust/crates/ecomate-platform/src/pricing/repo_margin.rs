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
        "tenantStatus": tenant["tenantStatus"],
        "planName": tenant["planName"],
        "planVersionId": tenant["planVersionId"],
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
    days: i64,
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
           'tenantStatus', t.status::text, \
           'planVersionId', COALESCE(s.\"planVersionId\", t.\"planVersionId\")::text, \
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
    // Usage cost per tenant inside the requested window
    // (?days=, Node windowStart = now - days; UsageDaily.date is
    // the day bucket). Bounded recent rows.
    let (usage_sql, usage_binds): (&str, Vec<Option<String>>) = match only_tenant {
        Some(id) => (
            "SELECT to_jsonb(u) || jsonb_build_object('tenantId', u.\"tenantId\"::text) \
             FROM \"UsageDaily\" u WHERE u.\"tenantId\"::text = $1::text \
               AND u.date >= CURRENT_DATE - $2::int \
             ORDER BY u.date DESC, u.\"updatedAt\" DESC LIMIT 5000",
            vec![some(id), some(&days.to_string())],
        ),
        None => (
            "SELECT to_jsonb(u) || jsonb_build_object('tenantId', u.\"tenantId\"::text) \
             FROM \"UsageDaily\" u \
             WHERE u.date >= CURRENT_DATE - $1::int \
             ORDER BY u.date DESC, u.\"updatedAt\" DESC LIMIT 20000",
            vec![some(&days.to_string())],
        ),
    };
    let usage = crate::rowjson::fetch_json(conn, usage_sql, &usage_binds).await?;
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

/// Pure shape builder: per-tenant margin views (margin_view) ->
/// Node MarginDashboard contract {generatedAt, summary, alerts,
/// tenants, notes} (lib/metrics.ts normalizeMarginDashboard).
/// Mapping: revenue->revenueBdt, cost->costBdt, belowFloor (with
/// data) -> marginBreach, revenue-cost<0 -> lossMaking. A tenant
/// with no revenue and no cost has marginPct null (Node no-data
/// row) and sorts last; loss-makers first, then margin ascending
/// (Node sortMarginRows). meters stays [] — per-meter usage is
/// aggregated into cost upstream and not broken out here; the
/// note says so instead of inventing meter numbers. Legacy keys
/// (totals/costKnown/versions, per-tenant revenue/cost/belowFloor)
/// retained for the CSV export + what-if page.
pub fn shape_margin_dashboard(
    views: Vec<Value>,
    minimum_margin_pct: Decimal,
    rate_card_version: Option<i64>,
    commercial_config_version: &Value,
    days: i64,
    generated_at: &str,
) -> Value {
    let mut tenants: Vec<Value> = Vec::new();
    let mut alerts: Vec<Value> = Vec::new();
    let (mut revenue, mut cost) = (0i128, 0i128);
    let (mut with_data, mut loss_making, mut breaches) = (0i64, 0i64, 0i64);
    for view in &views {
        let rev = parse_poisha(&view["revenue"].to_string()).unwrap_or(0);
        let cst = parse_poisha(&view["cost"].to_string()).unwrap_or(0);
        revenue += rev;
        cost += cst;
        let has_data = rev > 0 || cst > 0;
        let loss = has_data && rev - cst < 0;
        let breach = has_data && view["belowFloor"].as_bool() == Some(true);
        if has_data {
            with_data += 1;
        }
        if loss {
            loss_making += 1;
        }
        if breach {
            breaches += 1;
        }
        // Node marginPct: null without data; -100 when revenue is
        // 0 but cost is not; else the computed percentage.
        let margin_pct = if !has_data {
            Value::Null
        } else if rev == 0 {
            json!(-100)
        } else {
            view["marginPct"].clone()
        };
        let name = view["tenantName"].as_str().unwrap_or_default();
        let pct_text = match &margin_pct {
            Value::Number(n) => n.to_string(),
            _ => "0".to_string(),
        };
        let mut tenant_alerts: Vec<Value> = Vec::new();
        if loss {
            tenant_alerts.push(json!({
                "severity": "CRITICAL",
                "kind": "LOSS_MAKING",
                "tenantId": view["tenantId"].clone(),
                "tenantName": view["tenantName"].clone(),
                "message": format!("{name} is loss-making (margin {pct_text}%)."),
            }));
        }
        if breach {
            tenant_alerts.push(json!({
                "severity": "CRITICAL",
                "kind": "MARGIN_BREACH",
                "tenantId": view["tenantId"].clone(),
                "tenantName": view["tenantName"].clone(),
                "message": format!(
                    "{name} margin {pct_text}% is below the P1 minimum {}%.",
                    decimal_number(minimum_margin_pct)
                ),
            }));
        }
        alerts.extend(tenant_alerts.iter().cloned());
        let mut tenant = view.clone();
        if let Some(obj) = tenant.as_object_mut() {
            obj.insert("revenueBdt".into(), view["revenue"].clone());
            obj.insert("costBdt".into(), view["cost"].clone());
            obj.insert("marginPct".into(), margin_pct);
            obj.insert("lossMaking".into(), json!(loss));
            obj.insert("alerts".into(), json!(tenant_alerts));
            obj.insert("meters".into(), json!([]));
        }
        tenants.push(tenant);
    }
    tenants.sort_by(|a, b| {
        let loss_a = a["lossMaking"].as_bool() == Some(true);
        let loss_b = b["lossMaking"].as_bool() == Some(true);
        loss_b.cmp(&loss_a).then_with(|| {
            let pa = decimal_of(&a["marginPct"]);
            let pb = decimal_of(&b["marginPct"]);
            match (pa, pb) {
                (Some(x), Some(y)) => x.cmp(&y),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => std::cmp::Ordering::Equal,
            }
        })
    });
    // CRITICAL first (Node getDashboard); stable within severity.
    alerts.sort_by_key(|a| {
        if a["severity"].as_str() == Some("CRITICAL") {
            0
        } else {
            1
        }
    });
    let fleet_margin_pct = if revenue > 0 {
        json!(decimal_number(
            (Decimal::from_i128_with_scale(revenue - cost, 0) * Decimal::from(100)
                / Decimal::from_i128_with_scale(revenue, 0))
            .round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
        ))
    } else {
        Value::Null
    };
    let mut notes = vec![
        "Per-meter breakdown is not available from this endpoint; \
         costBdt is the aggregated metered cost for the window."
            .to_string(),
        "Revenue is monthly-normalised plan + add-on price; cost is \
         metered usage inside the window."
            .to_string(),
    ];
    if rate_card_version.is_none() {
        notes
            .push("No ACTIVE rate card — costs are unknown until a card is published.".to_string());
    }
    json!({
        "generatedAt": generated_at,
        "summary": {
            "tenantCount": tenants.len(),
            "totalTenants": tenants.len(),
            "tenants": tenants.len(),
            "rowCount": tenants.len(),
            "tenantsWithData": with_data,
            "lossMakingCount": loss_making,
            "marginBreachCount": breaches,
            "totalRevenueBdt": poisha_number(revenue),
            "totalCostBdt": poisha_number(cost),
            "fleetMarginPct": fleet_margin_pct,
            "minimumMarginPct": decimal_number(minimum_margin_pct),
            "rateCardVersion": rate_card_version,
            "commercialConfigVersion": commercial_config_version,
            "windowDays": days,
        },
        "alerts": alerts,
        "tenants": tenants,
        "notes": notes,
        // Legacy keys (CSV export / older readers).
        "commercialConfigVersion": commercial_config_version,
        "minimumMarginPct": decimal_number(minimum_margin_pct),
        "rateCardVersion": rate_card_version,
        "costKnown": rate_card_version.is_some(),
        "totals": {
            "revenue": poisha_number(revenue),
            "cost": poisha_number(cost),
            "margin": poisha_number(revenue - cost),
            "marginPct": fleet_margin_pct,
            "tenantCount": tenants.len(),
            "totalTenants": tenants.len(),
            "rowCount": tenants.len(),
            "belowFloorCount": breaches,
        },
    })
}

/// GET /api/pricing/margin/dashboard?days=
pub async fn margin_dashboard(conn: &mut PgConnection, days: i64) -> Result<Value, ApiError> {
    let ctx = margin_context(conn).await?;
    let tenants = tenant_margins(conn, &ctx, None, days).await?;
    let generated_at = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string());
    Ok(shape_margin_dashboard(
        tenants,
        ctx.minimum_margin_pct,
        ctx.rate_card_version,
        &ctx.config["version"],
        days,
        &generated_at,
    ))
}

/// GET /api/pricing/margin/tenants/{id}
pub async fn margin_tenant(conn: &mut PgConnection, tenant_id: &str) -> Result<Value, ApiError> {
    let ctx = margin_context(conn).await?;
    let views = tenant_margins(conn, &ctx, Some(tenant_id), 30).await?;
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
pub async fn margin_export_csv(conn: &mut PgConnection, days: i64) -> Result<String, ApiError> {
    let dashboard = margin_dashboard(conn, days).await?;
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
        let views = tenant_margins(conn, ctx, Some(tenant_id), 30).await?;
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

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn dashboard_contract_shape() {
        let views = vec![
            json!({"tenantId": "t1", "tenantName": "Loss Co", "tenantSlug": "loss",
                   "tenantStatus": "ACTIVE", "planName": "Pro", "planVersionId": "pv1",
                   "revenue": 100, "cost": 150, "margin": -50, "marginPct": -50,
                   "minimumMarginPct": 20, "belowFloor": true, "floorPrice": 187.5}),
            json!({"tenantId": "t2", "tenantName": "Idle Co", "tenantSlug": "idle",
                   "tenantStatus": "TRIAL", "planName": null, "planVersionId": null,
                   "revenue": 0, "cost": 0, "margin": 0, "marginPct": 0,
                   "minimumMarginPct": 20, "belowFloor": true, "floorPrice": 0}),
        ];
        let out = shape_margin_dashboard(
            views,
            Decimal::from(20),
            Some(3),
            &json!(7),
            30,
            "2026-12-27T00:00:00Z",
        );
        assert_eq!(out["summary"]["tenantCount"], json!(2));
        assert_eq!(out["summary"]["tenantsWithData"], json!(1));
        assert_eq!(out["summary"]["lossMakingCount"], json!(1));
        assert_eq!(out["summary"]["marginBreachCount"], json!(1));
        assert_eq!(out["summary"]["totalRevenueBdt"], json!(100));
        assert_eq!(out["summary"]["windowDays"], json!(30));
        assert_eq!(out["tenants"][0]["tenantId"], json!("t1"));
        assert_eq!(out["tenants"][0]["lossMaking"], json!(true));
        assert_eq!(out["tenants"][0]["revenueBdt"], json!(100));
        assert_eq!(out["tenants"][0]["meters"], json!([]));
        assert_eq!(out["tenants"][1]["marginPct"], Value::Null);
        assert_eq!(out["alerts"].as_array().map(Vec::len), Some(2));
        assert_eq!(out["alerts"][0]["kind"], json!("LOSS_MAKING"));
        assert!(!out["notes"].as_array().unwrap().is_empty());
    }
}
