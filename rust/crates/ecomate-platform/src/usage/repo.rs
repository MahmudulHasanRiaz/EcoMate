//! Usage SQL + refresh orchestration (Node usage.service /
//! usage.drizzle / usage.balances.drizzle). Refresh fetches the
//! tenant backend outside any tx, upserts one UsageDaily snapshot
//! statement, then re-reads the Node tenant-usage shape. The
//! scheduled sweep mirrors Node onModuleInit env semantics.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use ecomate_core::error::HttpError;
use ecomate_db::TxFuture;
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Map, Value, json};
use sqlx::PgConnection;

use crate::error::ApiError;
use crate::metered::{
    DAY_MS, EXTRA_USAGE_METRICS, LIMIT_KEYS, LIMIT_LABELS, coerce_limit, dec_json, dec_of_text,
    dhaka_date, emails_sent_in_window, fetch_usage_payload, is_known_usage_metric, is_limit_key,
    iso_ms, now_ms, parse_refresh_entries, start_of_dhaka_month_ms, wall_ms,
};
use crate::operator::OperatorContext;
use crate::rowjson::{db_err, fetch_json, fetch_json_one, new_id, wall_now};
use crate::state::PlatformState;

fn some(s: &str) -> Option<String> {
    Some(s.to_string())
}

fn bad(m: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(m))
}

/// Operator (console) or system (scheduled sweep) identity.
#[derive(Clone)]
pub(crate) enum UsageIdentity {
    Operator(OperatorContext),
    System,
}

async fn read_with<T, F>(
    state: &PlatformState,
    identity: &UsageIdentity,
    purpose: &str,
    f: F,
) -> Result<T, ApiError>
where
    F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError> + Send,
    T: Send,
{
    match identity {
        UsageIdentity::Operator(op) => state.read(op, purpose, f).await,
        UsageIdentity::System => state.system_read(purpose, f).await,
    }
}

async fn write_with<T, F>(
    state: &PlatformState,
    identity: &UsageIdentity,
    purpose: &str,
    f: F,
) -> Result<T, ApiError>
where
    F: for<'c> FnOnce(&'c mut PgConnection) -> TxFuture<'c, T, ApiError> + Send,
    T: Send,
{
    match identity {
        UsageIdentity::Operator(op) => state.write(op, purpose, f).await,
        UsageIdentity::System => state.system_write(purpose, f).await,
    }
}

/// Node windowDays: default 30, clamp 1..=90, floor.
pub(crate) fn window_days(value: Option<f64>) -> i64 {
    let days = value.unwrap_or(30.0);
    if !days.is_finite() {
        return 30;
    }
    (days.floor() as i64).clamp(1, 90)
}

fn window_start_date(days: i64, now: i64) -> String {
    iso_ms(now - days * DAY_MS)[..10].to_string()
}

type Latest = Vec<(String, Decimal, String)>;

fn latest_insert(latest: &mut Latest, metric: &str, value: Decimal, date: &str) {
    if let Some(slot) = latest.iter_mut().find(|(k, _, _)| k == metric) {
        slot.1 = value;
        slot.2 = date.to_string();
    } else {
        latest.push((metric.to_string(), value, date.to_string()));
    }
}

fn latest_get<'a>(latest: &'a Latest, metric: &str) -> Option<&'a (String, Decimal, String)> {
    latest.iter().find(|(k, _, _)| k == metric)
}

/// Node usagePercent.
pub(crate) fn usage_percent(used: Option<Decimal>, limit: Option<Decimal>) -> Option<Decimal> {
    let (used, limit) = (used?, limit?);
    if limit == Decimal::ZERO {
        return Some(if used > Decimal::ZERO {
            Decimal::from(100)
        } else {
            Decimal::ZERO
        });
    }
    Some(
        (used * Decimal::from(100) / limit)
            .round_dp_with_strategy(0, RoundingStrategy::MidpointAwayFromZero),
    )
}

/// Node describeLimits + snapshot merge: all 10 limit keys in
/// catalogue order, override wins, warning at >= 80%.
pub(crate) fn build_metrics(
    plan_limits: &Value,
    overrides: &[Value],
    latest: &Latest,
) -> Vec<Value> {
    LIMIT_KEYS
        .iter()
        .map(|key| {
            let label = LIMIT_LABELS
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, label)| *label)
                .unwrap_or(key);
            let plan_limit = coerce_limit(plan_limits.get(key));
            let mut override_value: Option<Decimal> = None;
            for row in overrides {
                if row["key"].as_str() == Some(key)
                    && let Some(value) = coerce_limit(row.get("value"))
                {
                    override_value = Some(value);
                }
            }
            let limit = override_value.or(plan_limit);
            let snapshot = latest_get(latest, key);
            let used = snapshot.map(|(_, value, _)| *value);
            let percent = usage_percent(used, limit);
            json!({
                "key": key,
                "label": label,
                "planLimit": plan_limit.map(dec_json),
                "override": override_value.map(dec_json),
                "limit": limit.map(dec_json),
                "used": used.map(dec_json),
                "percent": percent.map(dec_json),
                "warning": percent.is_some_and(|p| p >= Decimal::from(80)),
                "over": matches!((used, limit), (Some(u), Some(l)) if u > l),
                "capturedAt": snapshot.map(|(_, _, date)| date.clone()),
            })
        })
        .collect()
}

fn overrides_view(overrides: &[Value]) -> Vec<Value> {
    overrides
        .iter()
        .filter(|row| row["key"].as_str().is_some_and(is_limit_key))
        .map(|row| {
            json!({
                "key": row["key"],
                "value": row["value"],
                "note": row["note"],
                "updatedAt": row["updatedAt"],
            })
        })
        .collect()
}

fn orders_breakdown(latest: &Latest) -> Value {
    let parts = [
        latest_get(latest, "orders_storefront"),
        latest_get(latest, "orders_imported"),
        latest_get(latest, "orders_other"),
    ];
    if parts.iter().any(Option::is_none) {
        return Value::Null;
    }
    let values: Vec<Decimal> = parts.iter().filter_map(|p| p.map(|x| x.1)).collect();
    let captured = parts
        .iter()
        .filter_map(|p| p.map(|x| x.2.as_str()))
        .max()
        .unwrap_or_default();
    json!({
        "total": dec_json(values.iter().sum()),
        "storefront": dec_json(values[0]),
        "imported": dec_json(values[1]),
        "other": dec_json(values[2]),
        "capturedAt": captured,
    })
}

fn sync_operations(latest: &Latest) -> Value {
    match latest_get(latest, "sync_operations") {
        Some((_, value, date)) => json!({"used": dec_json(*value), "capturedAt": date}),
        None => json!({"used": null, "capturedAt": null}),
    }
}

struct TenantRow {
    id: String,
    slug: String,
    name: String,
    status: String,
    plan_name: Option<String>,
    plan_limits: Value,
    overrides: Vec<Value>,
}

fn tenant_from_json(row: &Value, overrides: Vec<Value>) -> TenantRow {
    // Node: subscription.planVersion ?? tenant.planVersion.
    let (plan_name, plan_limits) = if !row["spvId"].is_null() {
        (
            row["spvPlanName"].as_str().map(str::to_string),
            row["spvLimits"].clone(),
        )
    } else if !row["pvId"].is_null() {
        (
            row["pvPlanName"].as_str().map(str::to_string),
            row["pvLimits"].clone(),
        )
    } else {
        (None, Value::Null)
    };
    TenantRow {
        id: row["id"].as_str().unwrap_or_default().to_string(),
        slug: row["slug"].as_str().unwrap_or_default().to_string(),
        name: row["name"].as_str().unwrap_or_default().to_string(),
        status: row["status"].as_str().unwrap_or_default().to_string(),
        plan_name,
        plan_limits,
        overrides,
    }
}

const TENANT_SELECT: &str = "SELECT jsonb_build_object(\
    'id', t.id, 'slug', t.slug, 'name', t.name, 'status', t.status::text, \
    'pvId', pv.id, 'pvLimits', pv.limits, 'pvPlanName', pp.name, \
    'subId', s.id, 'spvId', spv.id, 'spvLimits', spv.limits, \
    'spvPlanName', spp.name) \
  FROM \"Tenant\" t \
  LEFT JOIN \"PlanVersion\" pv ON pv.id = t.\"planVersionId\" \
  LEFT JOIN \"Plan\" pp ON pp.id = pv.\"planId\" \
  LEFT JOIN \"Subscription\" s ON s.\"tenantId\"::text = t.id::text \
  LEFT JOIN \"PlanVersion\" spv ON spv.id = s.\"planVersionId\" \
  LEFT JOIN \"Plan\" spp ON spp.id = spv.\"planId\"";

async fn overrides_for(
    conn: &mut PgConnection,
    tenant_ids: &[String],
) -> Result<Vec<(String, Vec<Value>)>, ApiError> {
    if tenant_ids.is_empty() {
        return Ok(Vec::new());
    }
    let placeholders = (1..=tenant_ids.len())
        .map(|i| format!("${i}::text"))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "SELECT jsonb_build_object('tenantId', \"tenantId\", 'key', key, \
           'value', value, 'note', note, \
           'updatedAt', to_char(\"updatedAt\" AT TIME ZONE 'UTC', \
             'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"TenantLimitOverride\" WHERE \"tenantId\"::text IN ({placeholders}) \
         ORDER BY \"tenantId\" ASC, key ASC"
    );
    let binds: Vec<Option<String>> = tenant_ids.iter().map(|id| some(id)).collect();
    let rows = fetch_json(conn, &sql, &binds).await?;
    let mut grouped: Vec<(String, Vec<Value>)> = Vec::new();
    for row in rows {
        let tenant_id = row["tenantId"].as_str().unwrap_or_default().to_string();
        if let Some((_, list)) = grouped.iter_mut().find(|(id, _)| *id == tenant_id) {
            list.push(row);
        } else {
            grouped.push((tenant_id, vec![row]));
        }
    }
    Ok(grouped)
}

fn take_overrides(grouped: &[(String, Vec<Value>)], tenant_id: &str) -> Vec<Value> {
    grouped
        .iter()
        .find(|(id, _)| id == tenant_id)
        .map(|(_, rows)| rows.clone())
        .unwrap_or_default()
}

/// GET /api/usage/tenants/{id} — Node TenantUsageResponse shape.
pub(crate) async fn tenant_usage(
    conn: &mut PgConnection,
    tenant_id: &str,
    days: i64,
) -> Result<Value, ApiError> {
    let sql = format!("{TENANT_SELECT} WHERE t.id::text = $1::text LIMIT 1");
    let row = fetch_json_one(conn, &sql, &[some(tenant_id)])
        .await?
        .ok_or_else(|| ApiError::not_found("Tenant"))?;
    let grouped = overrides_for(conn, &[tenant_id.to_string()]).await?;
    let tenant = tenant_from_json(&row, take_overrides(&grouped, tenant_id));
    let start = window_start_date(days, now_ms());
    let rows = fetch_json(
        conn,
        "SELECT jsonb_build_object('metric', metric, 'value', value::text, \
           'date', date::text, \
           'updatedAt', to_char(\"updatedAt\" AT TIME ZONE 'UTC', \
             'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
         FROM \"UsageDaily\" WHERE \"tenantId\"::text = $1::text AND date >= $2::date \
         ORDER BY date ASC, metric ASC",
        &[some(tenant_id), some(&start)],
    )
    .await?;
    let mut history = Map::new();
    let mut latest: Latest = Vec::new();
    let mut last_collected: Option<String> = None;
    for row in &rows {
        let Some(metric) = row["metric"].as_str().filter(|m| is_known_usage_metric(m)) else {
            continue;
        };
        let Some(value) = row["value"].as_str().and_then(dec_of_text) else {
            continue;
        };
        let date = row["date"].as_str().unwrap_or_default().to_string();
        if let Some(arr) = history
            .entry(metric.to_string())
            .or_insert_with(|| Value::Array(Vec::new()))
            .as_array_mut()
        {
            arr.push(json!({"date": date, "value": dec_json(value)}));
        }
        latest_insert(&mut latest, metric, value, &date);
        if let Some(updated) = row["updatedAt"].as_str()
            && last_collected.as_deref().is_none_or(|cur| updated > cur)
        {
            last_collected = Some(updated.to_string());
        }
    }
    Ok(json!({
        "tenant": {
            "id": tenant.id,
            "slug": tenant.slug,
            "name": tenant.name,
            "status": tenant.status,
        },
        "planName": tenant.plan_name,
        "metrics": build_metrics(&tenant.plan_limits, &tenant.overrides, &latest),
        "overrides": overrides_view(&tenant.overrides),
        "history": Value::Object(history),
        "lastCollectedAt": last_collected,
        "ordersBreakdown": orders_breakdown(&latest),
        "syncOperations": sync_operations(&latest),
    }))
}

/// GET /api/usage/overview — Node overview shape.
pub(crate) async fn overview(conn: &mut PgConnection, days: i64) -> Result<Value, ApiError> {
    let now = now_ms();
    let sql = format!(
        "{TENANT_SELECT} WHERE t.status <> 'DELETED'::\"TenantStatus\" \
           AND t.\"isSystem\" = false ORDER BY t.name ASC, t.id ASC"
    );
    let rows = fetch_json(conn, &sql, &[]).await?;
    let tenant_ids: Vec<String> = rows
        .iter()
        .filter_map(|r| r["id"].as_str().map(str::to_string))
        .collect();
    let grouped = overrides_for(conn, &tenant_ids).await?;
    let tenants: Vec<TenantRow> = rows
        .iter()
        .map(|row| {
            let id = row["id"].as_str().unwrap_or_default();
            tenant_from_json(row, take_overrides(&grouped, id))
        })
        .collect();

    let mut latest_by_tenant: Vec<(String, Latest)> = Vec::new();
    let mut collected_by_tenant: Vec<(String, String)> = Vec::new();
    if !tenant_ids.is_empty() {
        let metrics: Vec<&str> = LIMIT_KEYS
            .iter()
            .chain(EXTRA_USAGE_METRICS.iter())
            .copied()
            .collect();
        let mut binds: Vec<Option<String>> = Vec::new();
        let tenant_ph: Vec<String> = tenant_ids
            .iter()
            .map(|id| {
                binds.push(some(id));
                format!("${}::text", binds.len())
            })
            .collect();
        binds.push(some(&window_start_date(days, now)));
        let start_ph = format!("${}", binds.len());
        let metric_ph: Vec<String> = metrics
            .iter()
            .map(|m| {
                binds.push(some(m));
                format!("${}", binds.len())
            })
            .collect();
        let sql = format!(
            "SELECT jsonb_build_object('tenantId', u.\"tenantId\", \
               'metric', u.metric, 'value', u.value::text, \
               'date', u.date::text, \
               'lastCollectedAt', to_char(\
                 MAX(u.\"updatedAt\") OVER (PARTITION BY u.\"tenantId\") \
                   AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')) \
             FROM \"UsageDaily\" u \
             WHERE u.\"tenantId\"::text IN ({}) AND u.date >= {start_ph}::date \
               AND u.metric IN ({}) \
             ORDER BY u.\"tenantId\", u.metric, u.date DESC",
            tenant_ph.join(", "),
            metric_ph.join(", ")
        );
        let snapshot_rows = fetch_json(conn, &sql, &binds).await?;
        for row in &snapshot_rows {
            let (Some(tenant_id), Some(metric)) =
                (row["tenantId"].as_str(), row["metric"].as_str())
            else {
                continue;
            };
            let Some(value) = row["value"].as_str().and_then(dec_of_text) else {
                continue;
            };
            let date = row["date"].as_str().unwrap_or_default();
            let entry = match latest_by_tenant.iter_mut().find(|(id, _)| id == tenant_id) {
                Some(entry) => entry,
                None => {
                    latest_by_tenant.push((tenant_id.to_string(), Vec::new()));
                    match latest_by_tenant.last_mut() {
                        Some(e) => e,
                        None => continue,
                    }
                }
            };
            if latest_get(&entry.1, metric).is_none() {
                entry.1.push((metric.to_string(), value, date.to_string()));
            }
            if let Some(collected) = row["lastCollectedAt"].as_str()
                && !collected_by_tenant.iter().any(|(id, _)| id == tenant_id)
            {
                collected_by_tenant.push((tenant_id.to_string(), collected.to_string()));
            }
        }
    }

    let mut result: Vec<Value> = tenants
        .iter()
        .map(|tenant| {
            let latest = latest_by_tenant
                .iter()
                .find(|(id, _)| id == &tenant.id)
                .map(|(_, latest)| latest.clone())
                .unwrap_or_default();
            let metrics = build_metrics(&tenant.plan_limits, &tenant.overrides, &latest);
            let over = metrics.iter().any(|m| m["over"].as_bool() == Some(true));
            let warning = metrics
                .iter()
                .any(|m| m["warning"].as_bool() == Some(true) && m["over"].as_bool() != Some(true));
            let max_percent = metrics
                .iter()
                .filter_map(|m| m["percent"].as_f64())
                .fold(0.0_f64, f64::max);
            json!({
                "id": tenant.id,
                "slug": tenant.slug,
                "name": tenant.name,
                "status": tenant.status,
                "planName": tenant.plan_name,
                "metrics": metrics,
                "overrides": overrides_view(&tenant.overrides),
                "over": over,
                "warning": warning,
                "maxPercent": if max_percent.fract() == 0.0 {
                    json!(max_percent as i64)
                } else {
                    json!(max_percent)
                },
                "lastCollectedAt": collected_by_tenant
                    .iter()
                    .find(|(id, _)| id == &tenant.id)
                    .map(|(_, at)| at.clone()),
                "ordersBreakdown": orders_breakdown(&latest),
                "syncOperations": sync_operations(&latest),
            })
        })
        .collect();
    result.sort_by(|a, b| {
        let rank = |v: &Value| {
            (
                v["over"].as_bool() == Some(true),
                v["warning"].as_bool() == Some(true),
            )
        };
        rank(b)
            .cmp(&rank(a))
            .then_with(|| {
                b["maxPercent"]
                    .as_f64()
                    .unwrap_or(0.0)
                    .partial_cmp(&a["maxPercent"].as_f64().unwrap_or(0.0))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| {
                a["name"]
                    .as_str()
                    .unwrap_or_default()
                    .cmp(b["name"].as_str().unwrap_or_default())
            })
    });
    let tracked = result
        .iter()
        .filter(|t| !t["lastCollectedAt"].is_null())
        .count();
    let over_metrics = result
        .iter()
        .flat_map(|t| t["metrics"].as_array().cloned().unwrap_or_default())
        .filter(|m| m["over"].as_bool() == Some(true))
        .count();
    let warning_metrics = result
        .iter()
        .flat_map(|t| t["metrics"].as_array().cloned().unwrap_or_default())
        .filter(|m| m["warning"].as_bool() == Some(true) && m["over"].as_bool() != Some(true))
        .count();
    Ok(json!({
        "generatedAt": iso_ms(now),
        "windowDays": days,
        "totals": {
            "tenants": result.len(),
            "tracked": tracked,
            "missing": result.len() - tracked,
            "overLimitMetrics": over_metrics,
            "warningMetrics": warning_metrics,
        },
        "tenants": result,
    }))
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

/// PUT /api/usage/tenants/{id}/overrides/{key}
pub(crate) async fn put_override(
    conn: &mut PgConnection,
    tenant_id: &str,
    key: &str,
    value: i64,
    note: Option<&str>,
) -> Result<Value, ApiError> {
    if !is_limit_key(key) {
        return Err(bad(format!("Unknown limit key: {key}")));
    }
    if value < 0 {
        return Err(bad(
            "A limit override must be a finite non-negative whole number",
        ));
    }
    if !tenant_exists(conn, tenant_id).await? {
        return Err(ApiError::not_found("Tenant"));
    }
    let now = wall_now();
    let row = fetch_json_one(
        conn,
        "INSERT INTO \"TenantLimitOverride\" (\"id\", \"tenantId\", \"key\", \"value\", \
           \"note\", \"createdAt\", \"updatedAt\") VALUES \
           ($1::uuid, $2::uuid, $3, $4::bigint, $5, $6::timestamp, $6::timestamp) \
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
    Ok(json!({ "tenantId": tenant_id, "override": row }))
}

/// DELETE /api/usage/tenants/{id}/overrides/{key}
pub(crate) async fn delete_override(
    conn: &mut PgConnection,
    tenant_id: &str,
    key: &str,
) -> Result<Value, ApiError> {
    if !is_limit_key(key) {
        return Err(bad(format!("Unknown limit key: {key}")));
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
        return Err(ApiError(HttpError::not_found(format!(
            "No override is set for {key}"
        ))));
    }
    Ok(json!({ "tenantId": tenant_id, "key": key, "deleted": true, "cleared": true }))
}

// ── refresh ────────────────────────────────────────────────────

/// Exact 4dp text for a UsageDaily value (Node usageValueText).
pub(crate) fn usage_value_text(value: Decimal) -> Result<String, ApiError> {
    if value < Decimal::ZERO {
        return Err(ApiError(HttpError::new(
            500,
            "Usage value must be a non-negative finite number",
        )));
    }
    Ok(format!(
        "{:.4}",
        value.round_dp_with_strategy(4, RoundingStrategy::MidpointAwayFromZero)
    ))
}

/// Dedupe last-wins, first-insertion order (Node Map).
pub(crate) fn dedupe_entries(entries: &[(String, Decimal)]) -> Vec<(String, Decimal)> {
    let mut deduped: Vec<(String, Decimal)> = Vec::new();
    for (key, value) in entries {
        if let Some(slot) = deduped.iter_mut().find(|(k, _)| k == key) {
            slot.1 = *value;
        } else {
            deduped.push((key.clone(), *value));
        }
    }
    deduped
}

async fn upsert_snapshot(
    conn: &mut PgConnection,
    tenant_id: &str,
    date: &str,
    entries: &[(String, Decimal)],
    now: i64,
) -> Result<(), ApiError> {
    let deduped = dedupe_entries(entries);
    if deduped.is_empty() {
        return Ok(());
    }
    let mut binds: Vec<String> = Vec::new();
    let mut tuples: Vec<String> = Vec::new();
    for (metric, value) in &deduped {
        binds.push(new_id());
        binds.push(tenant_id.to_string());
        binds.push(date.to_string());
        binds.push(metric.clone());
        binds.push(usage_value_text(*value)?);
        binds.push(wall_ms(now));
        let base = binds.len() - 6;
        tuples.push(format!(
            "(${}::uuid, ${}::uuid, ${}::date, ${}, ${}::numeric, ${}::timestamp)",
            base + 1,
            base + 2,
            base + 3,
            base + 4,
            base + 5,
            base + 6
        ));
    }
    let sql = format!(
        "INSERT INTO \"UsageDaily\" (id, \"tenantId\", date, metric, value, \"updatedAt\") \
         VALUES {} ON CONFLICT (\"tenantId\", date, metric) \
         DO UPDATE SET value = EXCLUDED.value, \"updatedAt\" = EXCLUDED.\"updatedAt\"",
        tuples.join(", ")
    );
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql.as_str()));
    for bind in &binds {
        query = query.bind(bind);
    }
    query.execute(&mut *conn).await.map_err(db_err)?;
    Ok(())
}

/// Node refreshTenant: load, fetch outside tx, snapshot upsert,
/// fresh tenant-usage response.
pub(crate) async fn refresh_tenant(
    state: &PlatformState,
    tenant_id: &str,
    identity: &UsageIdentity,
) -> Result<Value, ApiError> {
    let id_owned = tenant_id.to_string();
    let slug = read_with(state, identity, "usage.read", |conn| {
        Box::pin(async move {
            let row: Option<(String,)> =
                sqlx::query_as(r#"SELECT slug FROM "Tenant" WHERE id::text = $1::text LIMIT 1"#)
                    .bind(&id_owned)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?;
            row.map(|(slug,)| slug)
                .ok_or_else(|| ApiError::not_found("Tenant"))
        })
    })
    .await?;
    let payload = fetch_usage_payload(tenant_id, &slug, None).await?;
    let (captured, mut extra) = parse_refresh_entries(&payload)?;
    let now = now_ms();
    let id_for_count = tenant_id.to_string();
    let emails = state
        .system_read("usage.email-count", |conn| {
            Box::pin(async move {
                emails_sent_in_window(conn, &id_for_count, start_of_dhaka_month_ms(now), now).await
            })
        })
        .await;
    match emails {
        Ok(sent) => extra.push(("emails_sent".to_string(), Decimal::from(sent))),
        Err(e) => {
            tracing::warn!(
                tenant = %tenant_id,
                error = %e.0.message,
                "email meter count failed; snapshot skips emails_sent"
            );
        }
    }
    let date = dhaka_date(now_ms());
    let entries: Vec<(String, Decimal)> = captured.into_iter().chain(extra).collect();
    let id_for_write = tenant_id.to_string();
    write_with(state, identity, "usage.metering.snapshot", |conn| {
        Box::pin(
            async move { upsert_snapshot(conn, &id_for_write, &date, &entries, now_ms()).await },
        )
    })
    .await?;
    let id_for_read = tenant_id.to_string();
    read_with(state, identity, "usage.read", |conn| {
        Box::pin(async move { tenant_usage(conn, &id_for_read, window_days(None)).await })
    })
    .await
}

fn error_message(error: &ApiError) -> String {
    match &error.0.message {
        Value::String(text) => text.clone(),
        Value::Array(items) => items
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(", "),
        other => other.to_string(),
    }
}

/// Node refreshAll: bounded concurrency 4, order-preserving
/// failure report.
pub(crate) async fn refresh_all(
    state: &PlatformState,
    identity: &UsageIdentity,
) -> Result<Value, ApiError> {
    let tenant_ids: Vec<String> = read_with(state, identity, "usage.read", |conn| {
        Box::pin(async move {
            let rows: Vec<(String,)> = sqlx::query_as(
                r#"SELECT id::text FROM "Tenant"
                   WHERE status <> 'DELETED'::"TenantStatus"
                     AND "isSystem" = false
                   ORDER BY "createdAt" ASC, id ASC"#,
            )
            .fetch_all(&mut *conn)
            .await
            .map_err(db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|(id,)| id).collect())
        })
    })
    .await?;
    let total = tenant_ids.len();
    let semaphore = Arc::new(tokio::sync::Semaphore::new(4));
    let mut join_set = tokio::task::JoinSet::new();
    for (index, tenant_id) in tenant_ids.iter().enumerate() {
        let state = state.clone();
        let identity = identity.clone();
        let semaphore = Arc::clone(&semaphore);
        let tenant_id = tenant_id.clone();
        join_set.spawn(async move {
            let _permit = semaphore.acquire_owned().await;
            let outcome = refresh_tenant(&state, &tenant_id, &identity)
                .await
                .map(|_| ())
                .map_err(|e| error_message(&e));
            (index, outcome)
        });
    }
    let mut outcomes: Vec<Option<Result<(), String>>> = vec![None; total];
    while let Some(joined) = join_set.join_next().await {
        if let Ok((index, outcome)) = joined {
            outcomes[index] = Some(outcome);
        }
    }
    let mut refreshed = 0usize;
    let mut failed: Vec<Value> = Vec::new();
    for (index, outcome) in outcomes.into_iter().enumerate() {
        match outcome {
            Some(Ok(())) => refreshed += 1,
            Some(Err(error)) => failed.push(json!({
                "tenantId": tenant_ids[index],
                "error": error,
            })),
            None => failed.push(json!({
                "tenantId": tenant_ids[index],
                "error": "refresh task did not complete",
            })),
        }
    }
    Ok(json!({"total": total, "refreshed": refreshed, "failed": failed}))
}

// ── scheduled refresh (Node onModuleInit) ──────────────────────

fn env_number_ms(name: &str, default: f64) -> f64 {
    let parsed = std::env::var(name)
        .ok()
        .and_then(|raw| {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                Some(0.0)
            } else {
                trimmed.parse::<f64>().ok()
            }
        })
        .unwrap_or(f64::NAN);
    if parsed == 0.0 || !parsed.is_finite() {
        default
    } else {
        parsed
    }
}

async fn run_scheduled(state: PlatformState, running: Arc<AtomicBool>) {
    if running.swap(true, Ordering::SeqCst) {
        return;
    }
    match refresh_all(&state, &UsageIdentity::System).await {
        Ok(result) => {
            let failed_ids: Vec<String> = result["failed"]
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|f| f["tenantId"].as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            tracing::info!(
                refreshed = result["refreshed"].as_u64().unwrap_or(0),
                total = result["total"].as_u64().unwrap_or(0),
                failed = %failed_ids.join(", "),
                "scheduled usage refresh complete"
            );
        }
        Err(e) => {
            tracing::error!(error = %e.0.message, "scheduled usage refresh failed");
        }
    }
    running.store(false, Ordering::SeqCst);
}

/// Spawn the scheduled usage sweep; never blocks boot.
pub fn spawn_usage_refresh(state: PlatformState) {
    if std::env::var("NODE_ENV").as_deref() == Ok("test") {
        return;
    }
    if std::env::var("USAGE_REFRESH_ENABLED").as_deref() == Ok("false") {
        tracing::info!("Scheduled usage refresh disabled (USAGE_REFRESH_ENABLED=false)");
        return;
    }
    let interval_ms = env_number_ms("USAGE_REFRESH_INTERVAL_MS", 24.0 * 60.0 * 60.0 * 1000.0)
        .max(60_000.0) as u64;
    let initial_delay_ms =
        env_number_ms("USAGE_REFRESH_INITIAL_DELAY_MS", 5.0 * 60.0 * 1000.0).max(0.0) as u64;
    tracing::info!(
        interval_ms,
        initial_delay_ms,
        "scheduled usage refresh armed"
    );
    let running = Arc::new(AtomicBool::new(false));
    {
        let state = state.clone();
        let running = Arc::clone(&running);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(initial_delay_ms)).await;
            run_scheduled(state, running).await;
        });
    }
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_millis(interval_ms));
        ticker.tick().await;
        loop {
            ticker.tick().await;
            run_scheduled(state.clone(), Arc::clone(&running)).await;
        }
    });
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    fn dec(text: &str) -> Decimal {
        dec_of_text(text).unwrap()
    }

    #[test]
    fn window_clamps() {
        assert_eq!(window_days(None), 30);
        assert_eq!(window_days(Some(f64::NAN)), 30);
        assert_eq!(window_days(Some(0.0)), 1);
        assert_eq!(window_days(Some(45.9)), 45);
        assert_eq!(window_days(Some(500.0)), 90);
    }

    #[test]
    fn metrics_catalogue_order_and_warning() {
        let latest = vec![("products".to_string(), dec("85"), "2026-12-25".to_string())];
        let metrics = build_metrics(
            &json!({"products": 100.9, "staff_users": -1}),
            &[json!({"key": "products", "value": 100})],
            &latest,
        );
        assert_eq!(metrics.len(), 10);
        assert_eq!(metrics[0]["key"], json!("products"));
        assert_eq!(metrics[0]["planLimit"], json!(100));
        assert_eq!(metrics[0]["percent"], json!(85));
        assert_eq!(metrics[0]["warning"], json!(true));
        assert_eq!(metrics[0]["over"], json!(false));
        assert_eq!(metrics[1]["limit"], Value::Null);
        assert_eq!(
            usage_percent(Some(dec("5")), Some(Decimal::ZERO)),
            Some(dec("100"))
        );
        assert_eq!(
            usage_percent(Some(Decimal::ZERO), Some(Decimal::ZERO)),
            Some(Decimal::ZERO)
        );
    }

    #[test]
    fn snapshot_dedupe_and_value_text() {
        let entries = vec![
            ("products".to_string(), dec("1")),
            ("swu".to_string(), dec("2.5")),
            ("products".to_string(), dec("3")),
        ];
        let deduped = dedupe_entries(&entries);
        assert_eq!(deduped[0], ("products".to_string(), dec("3")));
        assert_eq!(deduped.len(), 2);
        assert_eq!(usage_value_text(dec("2.75555")).unwrap(), "2.7556");
        assert!(usage_value_text(dec("-1")).is_err());
    }

    #[test]
    fn breakdown_and_sync() {
        let latest = vec![
            (
                "orders_storefront".to_string(),
                dec("10"),
                "2026-12-25".into(),
            ),
            ("orders_imported".to_string(), dec("2"), "2026-12-24".into()),
            ("orders_other".to_string(), dec("1"), "2026-12-25".into()),
        ];
        let breakdown = orders_breakdown(&latest);
        assert_eq!(breakdown["total"], json!(13));
        assert_eq!(breakdown["capturedAt"], json!("2026-12-25"));
        assert_eq!(sync_operations(&latest)["used"], Value::Null);
    }
}
