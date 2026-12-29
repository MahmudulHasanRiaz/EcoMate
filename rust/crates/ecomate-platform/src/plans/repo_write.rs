//! Plans write/public SQL (Node plans.drizzle.ts). Money binds as
//! exact Decimal text ::numeric; features ::text[]; json ::jsonb.
//! Platform id/FK columns are TEXT: Uuid params (kept for
//! validation) bind as strings and text id decodes parse back
//! to Uuid where downstream needs it.

use ecomate_core::error::HttpError;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::{CreatePlan, UpdatePlan};
use super::pricing::money_text;
use super::repo::db_err;
use crate::error::ApiError;

pub(super) const PLAN_JSON: &str = r#"jsonb_build_object(
  'id', id, 'slug', slug, 'name', name, 'description', description,
  'isActive', "isActive", 'isPublic', "isPublic", 'isFree', "isFree",
  'sortOrder', "sortOrder", 'badge', badge,
  'createdAt', to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'updatedAt', to_char("updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;
pub(super) const VERSION_JSON: &str = r#"jsonb_build_object(
  'id', id, 'planId', "planId", 'version', version, 'price', price::text,
  'currency', currency, 'interval', interval::text,
  'intervalDays', "intervalDays", 'trialDays', "trialDays",
  'features', features, 'limits', limits, 'pricing', pricing,
  'graceDays', "graceDays",
  'effectiveFrom', to_char("effectiveFrom" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'archivedAt', to_char("archivedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'isDefault', "isDefault",
  'createdAt', to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'updatedAt', to_char("updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#;

/// Parse a TEXT id column back to Uuid; malformed stored id is
/// an internal error, never a panic.
fn parse_uuid(s: &str) -> Result<Uuid, ApiError> {
    s.parse().map_err(|_| {
        tracing::error!("plans: stored id is not a uuid");
        ApiError(HttpError::internal())
    })
}

fn coded(e: sqlx::Error) -> ApiError {
    if e.as_database_error()
        .is_some_and(|d| d.code().as_deref() == Some("23505"))
    {
        ApiError(HttpError::coded_db("P2002", ""))
    } else {
        db_err(e)
    }
}

pub(super) struct ResolvedVersion {
    pub version: i64,
    pub price: rust_decimal::Decimal,
    pub currency: String,
    pub interval: String,
    pub interval_days: Option<i64>,
    pub trial_days: i64,
    pub features: Vec<String>,
    pub limits: Value,
    pub pricing: Value,
    pub grace_days: i64,
    pub effective_from_ms: Option<i64>,
}

pub(super) async fn plan_by_slug(
    conn: &mut PgConnection,
    slug: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(r#"SELECT {PLAN_JSON} AS j FROM "Plan" WHERE slug = $1 LIMIT 1"#);
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(slug)
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}
pub(super) async fn plan_by_id(
    conn: &mut PgConnection,
    id: Uuid,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(r#"SELECT {PLAN_JSON} AS j FROM "Plan" WHERE id = $1 LIMIT 1"#);
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id.to_string())
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}
pub(super) async fn latest_version(
    conn: &mut PgConnection,
    plan_id: Uuid,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {VERSION_JSON} AS j FROM "PlanVersion" WHERE "planId" = $1 ORDER BY version DESC, id DESC LIMIT 1"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(plan_id.to_string())
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}
pub(super) async fn trial_defaults(conn: &mut PgConnection) -> Result<(i64, i64), ApiError> {
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT value FROM "PlatformSetting" WHERE key = 'trial_defaults' LIMIT 1"#,
    )
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    let value = row
        .map(|r| match r.0 {
            Value::String(s) => serde_json::from_str(&s).unwrap_or(Value::Null),
            v => v,
        })
        .unwrap_or(Value::Null);
    let pick = |key: &str, default: i64| value.get(key).and_then(Value::as_i64).unwrap_or(default);
    Ok((pick("trialDays", 14), pick("graceDays", 7)))
}
pub(super) async fn active_plan_rates(
    conn: &mut PgConnection,
) -> Result<Vec<(String, Option<Value>)>, ApiError> {
    let rows: Vec<(String, Option<Value>)> = sqlx::query_as(
        r#"SELECT p.slug, lv.pricing FROM "Plan" p
           LEFT JOIN LATERAL (SELECT pv.pricing FROM "PlanVersion" pv
             WHERE pv."planId"::text = p.id::text ORDER BY pv.version DESC, pv.id DESC LIMIT 1) lv ON true
           WHERE p."isActive" = true
           ORDER BY p."sortOrder" ASC, p."createdAt" ASC, p.id ASC"#,
    )
    .fetch_all(conn)
    .await
    .map_err(db_err)?;
    Ok(rows)
}

async fn insert_version(
    conn: &mut PgConnection,
    plan_id: Uuid,
    v: &ResolvedVersion,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"INSERT INTO "PlanVersion"
             (id, "planId", version, price, currency, interval, "intervalDays",
              "trialDays", features, limits, pricing, "graceDays",
              "effectiveFrom", "isDefault", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4::numeric, $5, $6::"BillingInterval", $7, $8,
                   $9::text[], $10::jsonb, $11::jsonb, $12,
                   COALESCE(to_timestamp($13::double precision / 1000.0) AT TIME ZONE 'UTC',
                            (now() AT TIME ZONE 'UTC')),
                   false, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
           RETURNING {VERSION_JSON}"#
    );
    let row: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(Uuid::new_v4().to_string())
        .bind(plan_id.to_string())
        .bind(v.version)
        .bind(money_text(v.price))
        .bind(&v.currency)
        .bind(&v.interval)
        .bind(v.interval_days)
        .bind(v.trial_days)
        .bind(&v.features)
        .bind(v.limits.to_string())
        .bind(v.pricing.to_string())
        .bind(v.grace_days)
        .bind(v.effective_from_ms.map(|ms| ms as f64))
        .fetch_one(conn)
        .await
        .map_err(coded)?;
    Ok(row.0)
}

pub(super) async fn create_plan(
    conn: &mut PgConnection,
    dto: &CreatePlan,
    v: &ResolvedVersion,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"INSERT INTO "Plan"
             (id, slug, name, description, "isActive", "isPublic", "isFree",
              "sortOrder", badge, "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, true, $5, $6, $7, $8,
                   (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))
           RETURNING {PLAN_JSON}"#
    );
    let plan_id = Uuid::new_v4();
    let row: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(plan_id.to_string())
        .bind(&dto.slug)
        .bind(&dto.name)
        .bind(dto.description.as_deref())
        .bind(dto.is_public.unwrap_or(true))
        .bind(dto.is_free.unwrap_or(false))
        .bind(dto.sort_order.unwrap_or(0))
        .bind(dto.badge.as_deref())
        .fetch_one(&mut *conn)
        .await
        .map_err(coded)?;
    let mut plan = row.0;
    let version = insert_version(conn, plan_id, v).await?;
    plan["versions"] = json!([version]);
    Ok(plan)
}

pub(super) async fn add_version(
    conn: &mut PgConnection,
    plan_id: Uuid,
    v: &ResolvedVersion,
) -> Result<Value, ApiError> {
    insert_version(conn, plan_id, v).await
}

pub(super) async fn update_metadata(
    conn: &mut PgConnection,
    id: Uuid,
    patch: &UpdatePlan,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"UPDATE "Plan" SET
             name = COALESCE($2, name),
             description = CASE WHEN $3 THEN $4 ELSE description END,
             "isActive" = COALESCE($5, "isActive"),
             "isPublic" = COALESCE($6, "isPublic"),
             "isFree" = COALESCE($7, "isFree"),
             "sortOrder" = COALESCE($8, "sortOrder"),
             badge = CASE WHEN $9 THEN $10 ELSE badge END,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE id = $1 RETURNING {PLAN_JSON}"#
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id.to_string())
        .bind(patch.name.as_deref())
        .bind(patch.description.is_some())
        .bind(patch.description.as_deref())
        .bind(patch.is_active)
        .bind(patch.is_public)
        .bind(patch.is_free)
        .bind(patch.sort_order)
        .bind(patch.badge.is_some())
        .bind(patch.badge.as_deref())
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| r.0))
}

/// True when any version of the plan is the signup default.
/// Archiving (or deactivating) that plan would leave signups
/// with no default to provision onto — callers refuse it.
pub(super) async fn plan_has_default_version(
    conn: &mut PgConnection,
    plan_id: Uuid,
) -> Result<bool, ApiError> {
    let row: Option<(bool,)> = sqlx::query_as(
        r#"SELECT EXISTS (SELECT 1 FROM "PlanVersion"
           WHERE "planId"::text = $1 AND "isDefault" = true)"#,
    )
    .bind(plan_id.to_string())
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    Ok(row.is_some_and(|r| r.0))
}

/// Version guard row: (planId, version, archived, planIsActive, features, limits)
pub(super) async fn version_guard(
    conn: &mut PgConnection,
    version_id: Uuid,
) -> Result<Option<(Uuid, i64, bool, bool, Value, Value)>, ApiError> {
    let row: Option<(String, i64, bool, bool, Value, Value)> = sqlx::query_as(
        r#"SELECT pv."planId", pv.version, pv."archivedAt" IS NOT NULL,
                  p."isActive", to_jsonb(pv.features), pv.limits
           FROM "PlanVersion" pv JOIN "Plan" p ON p.id::text = pv."planId"::text
           WHERE pv.id = $1 LIMIT 1"#,
    )
    .bind(version_id.to_string())
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    match row {
        Some((plan_id, version, archived, active, features, limits)) => Ok(Some((
            parse_uuid(&plan_id)?,
            version,
            archived,
            active,
            features,
            limits,
        ))),
        None => Ok(None),
    }
}

pub(super) async fn set_default(
    conn: &mut PgConnection,
    version_id: Uuid,
) -> Result<bool, ApiError> {
    sqlx::query(r#"SELECT pg_advisory_xact_lock(hashtext('ecomate:plan-version-default'))"#)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    sqlx::query(r#"UPDATE "PlanVersion" SET "isDefault" = false WHERE "isDefault" = true"#)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    let row: Option<(String,)> = sqlx::query_as(
        r#"UPDATE "PlanVersion" SET "isDefault" = true,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE id = $1 RETURNING id"#,
    )
    .bind(version_id.to_string())
    .fetch_optional(conn)
    .await
    .map_err(|e| {
        let msg = e
            .as_database_error()
            .map(|d| d.message().to_string())
            .unwrap_or_default();
        if msg.contains("PlanVersion_single_default_idx") {
            ApiError(HttpError::conflict(
                "The signup default changed concurrently; please retry",
            ))
        } else {
            coded(e)
        }
    })?;
    Ok(row.is_some())
}

#[derive(Clone)]
pub(super) struct Affected {
    pub subscription_id: Uuid,
    pub tenant_id: Uuid,
    pub tenant_name: String,
    pub tenant_slug: String,
    pub from_version_id: Uuid,
    pub status: String,
}
pub(super) async fn affected(
    conn: &mut PgConnection,
    plan_id: Uuid,
    version_id: Uuid,
) -> Result<Vec<Affected>, ApiError> {
    let rows: Vec<(String, String, String, String, String, String)> = sqlx::query_as(
        r#"SELECT s.id, s."tenantId", t.name, t.slug, s."planVersionId", s.status::text
           FROM "Subscription" s
           JOIN "PlanVersion" pv ON pv.id::text = s."planVersionId"::text
           JOIN "Tenant" t ON t.id::text = s."tenantId"::text
           WHERE pv."planId" = $1 AND s."planVersionId" <> $2
             AND s.status IN ('TRIAL'::"SubscriptionStatus",
                              'ACTIVE'::"SubscriptionStatus",
                              'PAST_DUE'::"SubscriptionStatus")
           ORDER BY s."createdAt" ASC, s.id ASC"#,
    )
    .bind(plan_id.to_string())
    .bind(version_id.to_string())
    .fetch_all(conn)
    .await
    .map_err(db_err)?;
    rows.into_iter()
        .map(|r| {
            Ok(Affected {
                subscription_id: parse_uuid(&r.0)?,
                tenant_id: parse_uuid(&r.1)?,
                tenant_name: r.2,
                tenant_slug: r.3,
                from_version_id: parse_uuid(&r.4)?,
                status: r.5,
            })
        })
        .collect()
}

pub(super) async fn apply_one(
    conn: &mut PgConnection,
    sub: &Affected,
    version_id: Uuid,
    snapshot: &Value,
    now_ms: i64,
) -> Result<(), ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"UPDATE "Subscription" SET "planVersionId" = $2,
             "entitlementsSnapshot" = $3::jsonb,
             "updatedAt" = (to_timestamp($4::double precision / 1000.0) AT TIME ZONE 'UTC')
           WHERE id = $1 RETURNING id"#,
    )
    .bind(sub.subscription_id.to_string())
    .bind(version_id.to_string())
    .bind(snapshot.to_string())
    .bind(now_ms as f64)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if row.is_none() {
        return Err(ApiError(HttpError::coded_db("P2025", "")));
    }
    let row: Option<(String,)> = sqlx::query_as(
        r#"UPDATE "Tenant" SET "planVersionId" = $2,
             "updatedAt" = (to_timestamp($3::double precision / 1000.0) AT TIME ZONE 'UTC')
           WHERE id = $1 RETURNING id"#,
    )
    .bind(sub.tenant_id.to_string())
    .bind(version_id.to_string())
    .bind(now_ms as f64)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    if row.is_none() {
        return Err(ApiError(HttpError::coded_db("P2025", "")));
    }
    Ok(())
}

pub(super) async fn public_plans(conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
    let version_json = VERSION_JSON
        .replace("id,", "pv.id,")
        .replace("\"planId\", version", "pv.\"planId\", pv.version");
    // Simpler: reuse subquery shape with pv-qualified JSON built inline.
    let _ = version_json;
    let sql = format!(
        r#"SELECT jsonb_build_object(
             'id', p.id, 'slug', p.slug, 'name', p.name,
             'description', p.description, 'isFree', p."isFree",
             'badge', p.badge, 'sortOrder', p."sortOrder",
             'versions', COALESCE((SELECT jsonb_agg(v.j) FROM (
                SELECT {VERSION_JSON} AS j FROM "PlanVersion"
                WHERE "planId"::text = p.id::text
                ORDER BY version DESC, id DESC LIMIT 1) v), '[]'::jsonb)) AS j
           FROM "Plan" p
           WHERE p."isActive" = true AND p."isPublic" = true
           ORDER BY p."sortOrder" ASC, p."createdAt" ASC, p.id ASC"#
    );
    let rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .fetch_all(conn)
        .await
        .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}

pub(super) async fn public_add_ons(conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
    let rows: Vec<(Value,)> = sqlx::query_as(
        r#"SELECT jsonb_build_object(
             'id', id, 'slug', slug, 'name', name, 'description', description,
             'price', price::text, 'currency', currency,
             'interval', interval::text, 'intervalDays', "intervalDays",
             'features', features, 'sortOrder', "sortOrder") AS j
           FROM "AddOn" WHERE "isActive" = true AND "isPublic" = true
           ORDER BY "sortOrder" ASC, "createdAt" ASC, id ASC"#,
    )
    .fetch_all(conn)
    .await
    .map_err(db_err)?;
    Ok(rows.into_iter().map(|r| r.0).collect())
}
