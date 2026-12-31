//! Tenants SQL (Node tenants.drizzle.ts shapes, main 69d487c).
//! verificationToken NEVER selected; key emitted null (shape parity).
//! Dates: timestamp(3) wall=UTC, formatted ISO-8601 Z millis.

use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::error::ApiError;
use ecomate_core::error::HttpError;

/// Platform id/FK columns are TEXT: decode as String, parse back
/// only where a Uuid is needed downstream.
pub(super) fn uuid_from_text(s: &str) -> Result<Uuid, ApiError> {
    s.parse().map_err(|_| ApiError(HttpError::internal()))
}

pub(super) fn db_err(e: sqlx::Error) -> ApiError {
    tracing::error!(error = %e, "tenants query failed");
    ApiError(HttpError::internal())
}

const DATE_FMT: &str = r#"to_char(%s AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')"#;

fn date(col: &str) -> String {
    DATE_FMT.replace("%s", col)
}

/// Tenant JSON object expression for alias `t`.
pub(super) fn tenant_json() -> String {
    format!(
        r#"jsonb_build_object(
          'id', t.id, 'slug', t.slug, 'name', t.name, 'status', t.status,
          'isSystem', t."isSystem", 'ownerEmail', t."ownerEmail",
          'ownerPhone', t."ownerPhone",
          'mediaRetentionDays', t."mediaRetentionDays",
          'planVersionId', t."planVersionId",
          'trialEndsAt', {trial}, 'currentPeriodStart', {cps},
          'currentPeriodEnd', {cpe}, 'graceEndsAt', {grace},
          'suspendedAt', {susp}, 'deletedAt', {del},
          'createdAt', {created}, 'updatedAt', {updated})"#,
        trial = date(r#"t."trialEndsAt""#),
        cps = date(r#"t."currentPeriodStart""#),
        cpe = date(r#"t."currentPeriodEnd""#),
        grace = date(r#"t."graceEndsAt""#),
        susp = date(r#"t."suspendedAt""#),
        del = date(r#"t."deletedAt""#),
        created = date(r#"t."createdAt""#),
        updated = date(r#"t."updatedAt""#),
    )
}

const DOMAINS_JSON: &str = r#"COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'id', d.id, 'tenantId', d."tenantId", 'host', d.host, 'type', d.type,
    'baseDomain', d."baseDomain", 'isPrimary', d."isPrimary",
    'role', d.role, 'isApex', d."isApex",
    'makePrimaryOnVerify', d."makePrimaryOnVerify",
    'verificationToken', NULL, 'status', d.status,
    'tlsStatus', d."tlsStatus",
    'verifiedAt', to_char(d."verifiedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'lastCheckedAt', to_char(d."lastCheckedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'createdAt', to_char(d."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(d."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    ORDER BY d."createdAt" ASC, d.id ASC)
  FROM "TenantDomain" d WHERE d."tenantId"::text = t.id::text), '[]'::jsonb)"#;

/// PlanVersion JSON for the version id in `id_expr`, WITH the
/// nested `plan` object (console overview reads
/// `tenant.planVersion.plan.name`; omitting `plan` crashed the
/// shell error boundary 2026-12-24). `price` is a JSON number
/// (Node plans normalizeVersionPrice; a `::text` string breaks
/// `.toFixed()`), features/limits/pricing never null.
fn plan_version_json(id_expr: &str) -> String {
    format!(
        r#"(SELECT jsonb_build_object(
    'id', pv.id, 'planId', pv."planId", 'version', pv.version,
    'price', regexp_replace(regexp_replace(pv.price::text,
      '(\.[0-9]*[1-9])0+$', '\1'), '\.0+$', '')::numeric,
    'currency', pv.currency,
    'interval', pv.interval::text, 'intervalDays', pv."intervalDays",
    'trialDays', pv."trialDays",
    'features', COALESCE(to_jsonb(pv.features), '[]'::jsonb),
    'limits', COALESCE(pv.limits, '{{}}'::jsonb),
    'pricing', COALESCE(pv.pricing, '{{}}'::jsonb),
    'graceDays', pv."graceDays", 'isDefault', pv."isDefault",
    'effectiveFrom', to_char(pv."effectiveFrom" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'archivedAt', to_char(pv."archivedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'createdAt', to_char(pv."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(pv."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'plan', COALESCE((SELECT jsonb_build_object(
        'id', pl.id, 'slug', pl.slug, 'name', pl.name,
        'description', pl.description, 'isActive', pl."isActive",
        'isPublic', pl."isPublic", 'isFree', pl."isFree",
        'sortOrder', pl."sortOrder", 'badge', pl.badge,
        'createdAt', to_char(pl."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'updatedAt', to_char(pl."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      FROM "Plan" pl WHERE pl.id::text = pv."planId"::text),
      jsonb_build_object('id', pv."planId", 'slug', NULL, 'name', NULL)))
  FROM "PlanVersion" pv WHERE pv.id::text = {id_expr}::text)"#
    )
}

/// Full Subscription column set (Node SUBSCRIPTION_COLS, billing
/// drizzle evidence) + nested planVersion{plan}; latest first so
/// LIMIT 1 is deterministic.
fn subscription_json() -> String {
    format!(
        r#"(SELECT jsonb_build_object(
    'id', s.id, 'tenantId', s."tenantId", 'planVersionId', s."planVersionId",
    'status', s.status::text,
    'startedAt', to_char(s."startedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'currentPeriodStart', to_char(s."currentPeriodStart" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'currentPeriodEnd', to_char(s."currentPeriodEnd" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'trialEndsAt', to_char(s."trialEndsAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'cancelAtPeriodEnd', s."cancelAtPeriodEnd",
    'canceledAt', to_char(s."canceledAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'endedAt', to_char(s."endedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'pendingPlanVersionId', s."pendingPlanVersionId",
    'pendingPlanEffectiveAt', to_char(s."pendingPlanEffectiveAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'entitlementsSnapshot', s."entitlementsSnapshot",
    'freePeriodsRemaining', s."freePeriodsRemaining",
    'createdAt', to_char(s."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(s."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'planVersion', {pv})
  FROM "Subscription" s WHERE s."tenantId"::text = t.id::text
  ORDER BY s."createdAt" DESC, s.id DESC LIMIT 1)"#,
        pv = plan_version_json(r#"s."planVersionId""#)
    )
}

/// Frontend-safe tenant row: `domains`/`subscriptions` always
/// arrays, planVersion.price always a number, nested `plan`
/// always an object when planVersion exists, features/limits/
/// pricing never null. Belt over the SQL shape (any other row
/// source gets the same guarantee).
pub(super) fn shape_tenant_row(mut row: Value) -> Value {
    fn shape_plan_version(pv: &mut Value) {
        let Some(map) = pv.as_object_mut() else {
            return;
        };
        if let Some(price) = map.get("price").and_then(Value::as_str) {
            let n = price
                .parse::<f64>()
                .ok()
                .and_then(serde_json::Number::from_f64)
                .map_or(Value::Null, Value::Number);
            map.insert("price".into(), n);
        }
        if !matches!(map.get("features"), Some(Value::Array(_))) {
            map.insert("features".into(), Value::Array(Vec::new()));
        }
        for key in ["limits", "pricing"] {
            if !matches!(map.get(key), Some(Value::Object(_))) {
                map.insert(key.into(), Value::Object(serde_json::Map::new()));
            }
        }
        if !matches!(map.get("plan"), Some(Value::Object(_))) {
            let plan_id = map.get("planId").cloned().unwrap_or(Value::Null);
            map.insert(
                "plan".into(),
                serde_json::json!({"id": plan_id, "slug": null, "name": null}),
            );
        }
    }
    if let Some(map) = row.as_object_mut() {
        if !matches!(map.get("domains"), Some(Value::Array(_))) {
            map.insert("domains".into(), Value::Array(Vec::new()));
        }
        // Node detail includes these arrays; absent = undefined in
        // console. Real includes are a later slice, never undefined.
        for key in ["invoices", "provisioningJobs", "externalStoreBindings"] {
            if !matches!(map.get(key), Some(Value::Array(_))) {
                map.insert(key.into(), Value::Array(Vec::new()));
            }
        }
        let domain_count = map
            .get("domains")
            .and_then(Value::as_array)
            .map_or(0, Vec::len);
        if let Some(count) = map.get_mut("_count").and_then(Value::as_object_mut) {
            count
                .entry("domains".to_string())
                .or_insert_with(|| Value::from(domain_count));
        }
        if let Some(pv) = map.get_mut("planVersion") {
            shape_plan_version(pv);
        }
        let subscription = map.get("subscription").cloned().unwrap_or(Value::Null);
        if let Some(sub) = map.get_mut("subscription")
            && let Some(pv) = sub.get_mut("planVersion")
        {
            shape_plan_version(pv);
        }
        let subscriptions = if subscription.is_object() {
            let shaped = map.get("subscription").cloned().unwrap_or(Value::Null);
            Value::Array(vec![shaped])
        } else {
            Value::Array(Vec::new())
        };
        map.entry("subscriptions".to_string())
            .or_insert(subscriptions);
    }
    row
}

/// List page + total. System tenant always excluded (Node parity).
pub async fn list_tenants(
    conn: &mut PgConnection,
    page: i64,
    limit: i64,
    status: Option<&str>,
    search_pattern: Option<&str>,
) -> Result<(Vec<Value>, i64), ApiError> {
    let sql = format!(
        r#"SELECT {tenant} || jsonb_build_object(
             'domains', {domains}, 'planVersion', {pv},
             'subscription', {sub},
             '_count', jsonb_build_object(
               'invoices', (SELECT count(*) FROM "Invoice" WHERE "tenantId"::text = t.id::text),
               'payments', (SELECT count(*) FROM "Payment" WHERE "tenantId"::text = t.id::text),
               'domains', (SELECT count(*) FROM "TenantDomain" WHERE "tenantId"::text = t.id::text))) AS j,
           count(*) OVER () AS total
           FROM "Tenant" t
           WHERE t."isSystem" = false
             AND ($1::text IS NULL OR t.status = $1::"TenantStatus")
             AND ($2::text IS NULL OR t.name ILIKE $2 ESCAPE '\'
                  OR t.slug ILIKE $2 ESCAPE '\'
                  OR t."ownerEmail" ILIKE $2 ESCAPE '\')
           ORDER BY t."createdAt" DESC, t.id DESC
           LIMIT $3 OFFSET $4"#,
        tenant = tenant_json(),
        domains = DOMAINS_JSON,
        pv = plan_version_json(r#"t."planVersionId""#),
        sub = subscription_json(),
    );
    let rows: Vec<(Value, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(status)
        .bind(search_pattern)
        .bind(limit)
        .bind((page - 1) * limit)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let total = rows.first().map(|r| r.1).unwrap_or(0);
    // Empty page: Node still returns real total via separate count.
    let total = if rows.is_empty() {
        let count_sql = r#"SELECT count(*) FROM "Tenant" t
           WHERE t."isSystem" = false
             AND ($1::text IS NULL OR t.status = $1::"TenantStatus")
             AND ($2::text IS NULL OR t.name ILIKE $2 ESCAPE '\'
                  OR t.slug ILIKE $2 ESCAPE '\'
                  OR t."ownerEmail" ILIKE $2 ESCAPE '\')"#;
        let (c,): (i64,) = sqlx::query_as(count_sql)
            .bind(status)
            .bind(search_pattern)
            .fetch_one(&mut *conn)
            .await
            .map_err(db_err)?;
        c
    } else {
        total
    };
    Ok((
        rows.into_iter().map(|r| shape_tenant_row(r.0)).collect(),
        total,
    ))
}

/// Status counts for summary (all tenants incl. system? Node
/// tenantStatusCounts — grouped over Tenant; verify at golden pass).
pub async fn status_counts(conn: &mut PgConnection) -> Result<Vec<(String, i64)>, ApiError> {
    sqlx::query_as(
        r#"SELECT status::text, count(*) FROM "Tenant"
           WHERE "isSystem" = false GROUP BY status"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)
}

/// Provisioning jobs for alias `t`, latest first: the console
/// create flow and tenant page read `provisioningJobs[0]` for the
/// FAILED banner + Retry action, so this must be the real rows —
/// an empty stub hid a failed demo provisioning run entirely
/// (2026-12-31: tenant stuck PROVISIONING, no error, no retry).
const PROVISIONING_JOBS_JSON: &str = r#"COALESCE((SELECT jsonb_agg(jsonb_build_object(
    'id', j.id, 'tenantId', j."tenantId", 'signupId', j."signupId",
    'status', j.status, 'step', j.step, 'error', j.error,
    'attempts', j.attempts,
    'createdAt', to_char(j."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'updatedAt', to_char(j."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    ORDER BY j."createdAt" DESC, j.id DESC)
  FROM "ProvisioningJob" j WHERE j."tenantId"::text = t.id::text), '[]'::jsonb)"#;

/// Detail with domains/planVersion/subscription/provisioningJobs
/// + invoice/payment counts. Invoice/binding includes: next
/// slice (labelled in coverage doc), counts already exact.
pub async fn detail_tenant(conn: &mut PgConnection, id: Uuid) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {tenant} || jsonb_build_object(
             'domains', {domains}, 'planVersion', {pv},
             'subscription', {sub},
             'provisioningJobs', {jobs},
             '_count', jsonb_build_object(
               'invoices', (SELECT count(*) FROM "Invoice" WHERE "tenantId"::text = t.id::text),
               'payments', (SELECT count(*) FROM "Payment" WHERE "tenantId"::text = t.id::text))) AS j
           FROM "Tenant" t WHERE t.id = $1 LIMIT 1"#,
        tenant = tenant_json(),
        domains = DOMAINS_JSON,
        pv = plan_version_json(r#"t."planVersionId""#),
        sub = subscription_json(),
        jobs = PROVISIONING_JOBS_JSON,
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id.to_string())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| shape_tenant_row(r.0)))
}

/// Stored PlatformSetting value (JSON; string rows parsed, Node
/// settings readStored). Null when absent. Caller names the key;
/// secret-bearing keys are never read through here.
pub async fn setting_value(conn: &mut PgConnection, key: &str) -> Result<Value, ApiError> {
    let row: Option<(Value,)> =
        sqlx::query_as(r#"SELECT value FROM "PlatformSetting" WHERE key = $1 LIMIT 1"#)
            .bind(key)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    Ok(match row {
        Some((Value::String(text),)) => serde_json::from_str(&text).unwrap_or(Value::String(text)),
        Some((v,)) => v,
        None => Value::Null,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use serde_json::json;

    use super::shape_tenant_row;

    #[test]
    fn shape_tenant_row_frontend_safe() {
        let row = shape_tenant_row(json!({
            "id": "t1", "domains": null,
            "planVersion": {"id": "pv1", "planId": "p1", "price": "490.00",
                            "features": null, "limits": null, "pricing": null},
            "subscription": {"id": "s1", "planVersion": {"id": "pv1", "planId": "p1",
                             "price": "490.50", "features": ["a"]}}
        }));
        assert_eq!(row["domains"], json!([]));
        assert_eq!(row["planVersion"]["price"], json!(490.0));
        assert_eq!(row["planVersion"]["features"], json!([]));
        assert_eq!(row["planVersion"]["limits"], json!({}));
        assert_eq!(row["planVersion"]["plan"]["id"], json!("p1"));
        assert_eq!(row["subscription"]["planVersion"]["price"], json!(490.5));
        assert_eq!(row["subscriptions"][0]["id"], json!("s1"));
        assert_eq!(row["invoices"], json!([]));
        assert_eq!(row["provisioningJobs"], json!([]));
        assert_eq!(row["externalStoreBindings"], json!([]));

        let bare = shape_tenant_row(json!({"id": "t2", "planVersion": null, "subscription": null}));
        assert_eq!(bare["domains"], json!([]));
        assert_eq!(bare["subscriptions"], json!([]));
        assert!(bare["planVersion"].is_null());
    }
}
