//! Usage SQL legs (wave 28 lane 2). Reads aggregate the platform
//! "UsageDaily" rows (selected via to_jsonb so the leg does not
//! depend on the meter column layout) plus TenantLimitOverride
//! merged over plan limits. Refresh is a tenant-backend metering
//! recompute: no such seam exists in PlatformState, so after real
//! validation + SQL probes it fails with a named conditional 501
//! (never a fake refresh).

use std::collections::BTreeMap;

use serde_json::{Value, json};
use sqlx::PgConnection;

use super::dto::override_key_ok;
use crate::error::ApiError;
use crate::rowjson::{fetch_json, fetch_json_one, new_id, wall_now};
use ecomate_core::error::HttpError;

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}

/// Numeric usage units in one UsageDaily row, by metric. Handles
/// both layouts: {metric, value|quantity|count|units} rows and
/// wide rows with one numeric column per metric. Identity/date
/// columns are never counted as metrics.
pub fn row_metrics(row: &Value) -> Vec<(String, f64)> {
    const SKIP: &[&str] = &[
        "id",
        "tenantId",
        "date",
        "day",
        "createdAt",
        "updatedAt",
        "periodStart",
        "periodEnd",
    ];
    let Some(obj) = row.as_object() else {
        return Vec::new();
    };
    if let Some(metric) = obj.get("metric").and_then(Value::as_str) {
        for key in ["value", "quantity", "count", "units", "amount"] {
            if let Some(v) = obj
                .get(key)
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
            {
                return vec![(metric.to_string(), v)];
            }
        }
        return Vec::new();
    }
    obj.iter()
        .filter(|(k, _)| !SKIP.contains(&k.as_str()))
        .filter_map(|(k, v)| v.as_f64().filter(|n| n.is_finite()).map(|n| (k.clone(), n)))
        .collect()
}

fn totals(rows: &[Value]) -> Value {
    let mut map: BTreeMap<String, f64> = BTreeMap::new();
    for row in rows {
        for (metric, units) in row_metrics(row) {
            *map.entry(metric).or_insert(0.0) += units;
        }
    }
    let obj: serde_json::Map<String, Value> = map
        .into_iter()
        .map(|(k, v)| {
            let value = if v.fract() == 0.0 && v.abs() < 9.0e15 {
                json!(v as i64)
            } else {
                serde_json::Number::from_f64(v).map_or(Value::Null, Value::Number)
            };
            (k, value)
        })
        .collect();
    Value::Object(obj)
}

async fn tenant_exists(conn: &mut PgConnection, tenant_id: &str) -> Result<bool, ApiError> {
    Ok(fetch_json_one(
        conn,
        "SELECT to_jsonb(id) FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?
    .is_some())
}

/// GET /api/usage/overview — fleet usage + override counts.
pub async fn overview(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let agg = fetch_json_one(
        conn,
        "SELECT jsonb_build_object( \
           'tenantCount', (SELECT count(*) FROM \"Tenant\" \
             WHERE status <> 'DELETED'::\"TenantStatus\"), \
           'usageRowCount', (SELECT count(*) FROM \"UsageDaily\"), \
           'tenantsWithUsage', (SELECT count(DISTINCT \"tenantId\") FROM \"UsageDaily\"), \
           'overrideCount', (SELECT count(*) FROM \"TenantLimitOverride\"), \
           'tenantsWithOverrides', (SELECT count(DISTINCT \"tenantId\") \
             FROM \"TenantLimitOverride\"))",
        &[],
    )
    .await?
    .unwrap_or_else(|| json!({}));
    // Recent daily rows (bounded) for metric totals + top tenants.
    let rows = fetch_json(
        conn,
        "SELECT to_jsonb(u) || jsonb_build_object('tenantId', u.\"tenantId\"::text) \
         FROM \"UsageDaily\" u ORDER BY u.date DESC, u.\"updatedAt\" DESC LIMIT 5000",
        &[],
    )
    .await?;
    let mut per_tenant: BTreeMap<String, f64> = BTreeMap::new();
    for row in &rows {
        if let Some(tid) = row["tenantId"].as_str() {
            let units: f64 = row_metrics(row).iter().map(|(_, v)| *v).sum();
            *per_tenant.entry(tid.to_string()).or_insert(0.0) += units;
        }
    }
    let mut top: Vec<(String, f64)> = per_tenant.into_iter().collect();
    top.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    top.truncate(20);
    let mut top_tenants: Vec<Value> = Vec::new();
    for (tenant_id, units) in top {
        let tenant = fetch_json_one(
            conn,
            "SELECT jsonb_build_object('id', id, 'name', name, 'slug', slug) \
             FROM \"Tenant\" WHERE id::text = $1::text LIMIT 1",
            &[some(&tenant_id)],
        )
        .await?;
        if let Some(mut tenant) = tenant
            && let Some(obj) = tenant.as_object_mut()
        {
            obj.insert(
                "units".into(),
                serde_json::Number::from_f64(units).map_or(Value::Null, Value::Number),
            );
            top_tenants.push(tenant);
        }
    }
    let count = |key: &str| agg[key].as_i64().unwrap_or(0);
    Ok(json!({
        "tenantCount": count("tenantCount"),
        "usageRowCount": count("usageRowCount"),
        "tenantsWithUsage": count("tenantsWithUsage"),
        "overrideCount": count("overrideCount"),
        "tenantsWithOverrides": count("tenantsWithOverrides"),
        "totals": totals(&rows),
        "topTenants": top_tenants,
    }))
}

fn num(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).filter(|n| n.is_finite())
}

fn num_json(v: Option<f64>) -> Value {
    match v {
        Some(n) if n.fract() == 0.0 && n.abs() < 9.0e15 => json!(n as i64),
        Some(n) => serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number),
        None => Value::Null,
    }
}

/// Console TenantUsage.metrics (types.ts UsageMetricRow[]): one row
/// per key in planLimits ∪ overrides ∪ usage totals. Missing this
/// array crashed tenant-detail Overview on a 200 (result.metrics.map).
pub fn build_metrics(
    plan_limits: &Value,
    overrides: &[Value],
    totals: &Value,
    captured_at: Option<&str>,
) -> Vec<Value> {
    let mut keys: Vec<String> = Vec::new();
    let mut push = |k: &str| {
        if !keys.iter().any(|x| x == k) {
            keys.push(k.to_string());
        }
    };
    if let Some(map) = plan_limits.as_object() {
        for k in map.keys() {
            push(k);
        }
    }
    for row in overrides {
        if let Some(k) = row["key"].as_str() {
            push(k);
        }
    }
    if let Some(map) = totals.as_object() {
        for k in map.keys() {
            push(k);
        }
    }
    keys.sort();
    keys.iter()
        .map(|key| {
            let plan_limit = num(plan_limits.get(key));
            let override_v = overrides
                .iter()
                .find(|r| r["key"].as_str() == Some(key.as_str()))
                .and_then(|r| num(r.get("value")));
            let limit = override_v.or(plan_limit);
            let used = num(totals.get(key));
            let percent = match (used, limit) {
                (Some(u), Some(l)) if l > 0.0 => Some((u / l * 1000.0).round() / 10.0),
                _ => None,
            };
            let label = key
                .split(['_', '-'])
                .filter(|w| !w.is_empty())
                .map(|w| {
                    let mut c = w.chars();
                    match c.next() {
                        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
                        None => String::new(),
                    }
                })
                .collect::<Vec<_>>()
                .join(" ");
            json!({
                "key": key,
                "label": if label.is_empty() { key.clone() } else { label },
                "planLimit": num_json(plan_limit),
                "override": num_json(override_v),
                "limit": num_json(limit),
                "used": num_json(used),
                "percent": num_json(percent),
                "warning": percent.is_some_and(|p| p >= 75.0),
                "over": matches!((used, limit), (Some(u), Some(l)) if u > l),
                "capturedAt": captured_at,
            })
        })
        .collect()
}

/// Console TenantUsage.history: metric -> [{date, value}] ascending.
pub fn build_history(rows: &[Value]) -> Value {
    let mut map: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for row in rows.iter().rev() {
        let date = row["date"]
            .as_str()
            .or_else(|| row["day"].as_str())
            .unwrap_or_default();
        for (metric, units) in row_metrics(row) {
            map.entry(metric)
                .or_default()
                .push(json!({ "date": date, "value": num_json(Some(units)) }));
        }
    }
    Value::Object(map.into_iter().map(|(k, v)| (k, Value::Array(v))).collect())
}

/// GET /api/usage/tenants/{id} — tenant usage, plan limits,
/// overrides and the merged effective limits.
pub async fn tenant_usage(conn: &mut PgConnection, tenant_id: &str) -> Result<Value, ApiError> {
    let tenant = fetch_json_one(
        conn,
        "SELECT jsonb_build_object('id', t.id, 'name', t.name, 'slug', t.slug, \
           'status', t.status::text, 'planVersionId', t.\"planVersionId\", \
           'planName', p.name, 'planLimits', pv.limits, \
           'subscriptionStatus', s.status::text, \
           'currentPeriodStart', to_char(s.\"currentPeriodStart\" AT TIME ZONE 'UTC', \
             'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
           'currentPeriodEnd', to_char(s.\"currentPeriodEnd\" AT TIME ZONE 'UTC', \
             'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"Tenant\" t \
         LEFT JOIN \"Subscription\" s ON s.\"tenantId\" = t.id \
         LEFT JOIN \"PlanVersion\" pv ON pv.id = COALESCE(s.\"planVersionId\", t.\"planVersionId\") \
         LEFT JOIN \"Plan\" p ON p.id = pv.\"planId\" \
         WHERE t.id::text = $1::text LIMIT 1",
        &[some(tenant_id)],
    )
    .await?;
    let Some(tenant) = tenant else {
        return Err(ApiError::not_found("Tenant"));
    };
    let overrides = fetch_json(
        conn,
        "SELECT jsonb_build_object('key', key, 'value', value, 'note', note, \
           'createdAt', to_char(\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
           'updatedAt', to_char(\"updatedAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"TenantLimitOverride\" WHERE \"tenantId\"::text = $1::text ORDER BY key ASC",
        &[some(tenant_id)],
    )
    .await?;
    let rows = fetch_json(
        conn,
        "SELECT to_jsonb(u) || jsonb_build_object('tenantId', u.\"tenantId\"::text) \
         FROM \"UsageDaily\" u WHERE u.\"tenantId\"::text = $1::text \
         ORDER BY u.date DESC, u.\"updatedAt\" DESC LIMIT 366",
        &[some(tenant_id)],
    )
    .await?;
    // Effective limits: plan limits with overrides winning.
    let mut effective = match tenant["planLimits"].as_object() {
        Some(map) => map.clone(),
        None => serde_json::Map::new(),
    };
    for row in &overrides {
        if let Some(key) = row["key"].as_str() {
            effective.insert(key.to_string(), row["value"].clone());
        }
    }
    let mut tenant = tenant;
    if let Some(map) = tenant.as_object_mut()
        && !matches!(map.get("planLimits"), Some(Value::Object(_)))
    {
        map.insert("planLimits".into(), Value::Object(serde_json::Map::new()));
    }
    let totals = totals(&rows);
    let last_collected_at = rows
        .first()
        .and_then(|r| r["updatedAt"].as_str().or_else(|| r["date"].as_str()))
        .map(str::to_string);
    let metrics = build_metrics(
        &tenant["planLimits"],
        &overrides,
        &totals,
        last_collected_at.as_deref(),
    );
    let history = build_history(&rows);
    let plan_name = tenant["planName"].clone();
    Ok(json!({
        "tenant": tenant,
        "planName": plan_name,
        "metrics": metrics,
        "overrides": overrides,
        "history": history,
        "lastCollectedAt": last_collected_at,
        "effectiveLimits": Value::Object(effective),
        "totals": totals,
        "daily": rows,
    }))
}

/// PUT /api/usage/tenants/{id}/overrides/{key} — upsert one limit
/// override (conditional on tenant existence, one tx).
pub async fn put_override(
    conn: &mut PgConnection,
    tenant_id: &str,
    key: &str,
    value: i64,
    note: Option<&str>,
) -> Result<Value, ApiError> {
    if !override_key_ok(key) {
        return Err(bad("override key must be a lowercase identifier"));
    }
    if value < 0 {
        return Err(bad("value must be a non-negative integer"));
    }
    if !tenant_exists(conn, tenant_id).await? {
        return Err(ApiError::not_found("Tenant"));
    }
    let now = wall_now();
    let row = fetch_json_one(
        conn,
        "INSERT INTO \"TenantLimitOverride\" (\"id\", \"tenantId\", \"key\", \"value\", \
           \"note\", \"createdAt\", \"updatedAt\") VALUES \
           ($1, $2, $3, $4::bigint, $5, $6::timestamp, $6::timestamp) \
         ON CONFLICT (\"tenantId\", \"key\") DO UPDATE SET \
           value = EXCLUDED.value, note = EXCLUDED.note, \
           \"updatedAt\" = EXCLUDED.\"updatedAt\" \
         RETURNING jsonb_build_object('key', key, 'value', value, 'note', note, \
           'createdAt', to_char(\"createdAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
           'updatedAt', to_char(\"updatedAt\" AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'))",
        &[
            some(&new_id()),
            some(tenant_id),
            some(key),
            some(&value.to_string()),
            note.map(str::to_string),
            some(&now),
        ],
    )
    .await?
    .ok_or_else(|| ApiError(HttpError::internal()))?;
    // Node envelope: {override, refresh} — handler adds refresh
    // after commit; tenantId kept for existing console readers.
    Ok(json!({ "tenantId": tenant_id, "override": row }))
}

/// DELETE /api/usage/tenants/{id}/overrides/{key}.
pub async fn delete_override(
    conn: &mut PgConnection,
    tenant_id: &str,
    key: &str,
) -> Result<Value, ApiError> {
    if !override_key_ok(key) {
        return Err(bad("override key must be a lowercase identifier"));
    }
    if !tenant_exists(conn, tenant_id).await? {
        return Err(ApiError::not_found("Tenant"));
    }
    let deleted = fetch_json_one(
        conn,
        "DELETE FROM \"TenantLimitOverride\" \
         WHERE \"tenantId\"::text = $1::text AND key = $2 RETURNING to_jsonb(key)",
        &[some(tenant_id), some(key)],
    )
    .await?;
    if deleted.is_none() {
        return Err(ApiError::not_found("Limit override"));
    }
    // Node envelope: {cleared: true, refresh} — handler adds
    // refresh after commit.
    Ok(json!({ "tenantId": tenant_id, "key": key, "deleted": true, "cleared": true }))
}

/// Refresh probe: real SQL state, then the named conditional 501
/// for the missing tenant-backend metering recompute seam.
pub async fn refresh_probe(
    conn: &mut PgConnection,
    tenant_id: Option<&str>,
) -> Result<Value, ApiError> {
    if let Some(tenant_id) = tenant_id
        && !tenant_exists(conn, tenant_id).await?
    {
        return Err(ApiError::not_found("Tenant"));
    }
    let (sql, binds): (String, Vec<Option<String>>) = match tenant_id {
        Some(id) => (
            "SELECT jsonb_build_object('usageRows', count(*), \
               'lastUsageAt', to_char(max(\"createdAt\") AT TIME ZONE 'UTC', \
                 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
             FROM \"UsageDaily\" WHERE \"tenantId\"::text = $1::text"
                .to_string(),
            vec![some(id)],
        ),
        None => (
            "SELECT jsonb_build_object('usageRows', count(*), \
               'tenantsWithUsage', count(DISTINCT \"tenantId\"), \
               'lastUsageAt', to_char(max(\"createdAt\") AT TIME ZONE 'UTC', \
                 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) FROM \"UsageDaily\""
                .to_string(),
            Vec::new(),
        ),
    };
    let state = fetch_json_one(conn, &sql, &binds)
        .await?
        .unwrap_or_else(|| json!({}));
    let _ = state;
    Err(ApiError::not_ported(
        "Usage metering refresh (tenant-backend usage recompute seam)",
    ))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn row_metrics_layouts() {
        assert_eq!(
            row_metrics(&json!({"metric": "orders", "value": 12})),
            vec![("orders".to_string(), 12.0)]
        );
        let wide = row_metrics(&json!({"id": "x", "tenantId": "t", "orders": 3, "sms": 2}));
        assert_eq!(wide.len(), 2);
        assert!(row_metrics(&json!({"metric": "orders"})).is_empty());
    }

    #[test]
    fn totals_sum_by_metric() {
        let rows = vec![
            json!({"metric": "orders", "value": 2}),
            json!({"metric": "orders", "value": 3}),
        ];
        assert_eq!(totals(&rows)["orders"], json!(5));
    }

    #[test]
    fn metrics_frontend_shape() {
        // Regression: tenant-detail crashed on 200 without metrics.
        let m = build_metrics(
            &json!({"orders": 100, "products": null}),
            &[json!({"key": "orders", "value": 50})],
            &json!({"orders": 60, "sms": 3}),
            Some("2026-12-25T00:00:00.000Z"),
        );
        assert_eq!(m.len(), 3);
        let orders = m.iter().find(|r| r["key"] == "orders").unwrap();
        assert_eq!(orders["planLimit"], json!(100));
        assert_eq!(orders["override"], json!(50));
        assert_eq!(orders["limit"], json!(50));
        assert_eq!(orders["used"], json!(60));
        assert_eq!(orders["percent"], json!(120));
        assert_eq!(orders["warning"], json!(true));
        assert_eq!(orders["over"], json!(true));
        assert_eq!(orders["label"], json!("Orders"));
        let products = m.iter().find(|r| r["key"] == "products").unwrap();
        assert!(products["limit"].is_null() && products["used"].is_null());
        assert!(build_metrics(&json!(null), &[], &json!({}), None).is_empty());
    }

    #[test]
    fn history_shape() {
        let rows = vec![
            json!({"date": "2026-12-25", "metric": "orders", "value": 2}),
            json!({"date": "2026-12-24", "metric": "orders", "value": 1}),
        ];
        let h = build_history(&rows);
        assert_eq!(h["orders"][0]["date"], json!("2026-12-24"));
        assert_eq!(h["orders"][1]["value"], json!(2));
    }
}
