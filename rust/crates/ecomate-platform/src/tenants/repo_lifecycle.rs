//! Tenants lifecycle SQL (Node tenants.lifecycle.drizzle.ts,
//! tenants.provisioning.drizzle.ts softDelete/restore,
//! tenants.writes.drizzle.ts media retention, tenants.drizzle.ts
//! guard reads + export rows). One write tx per op via
//! PlatformState (audit-mandatory); rows locked FOR UPDATE where
//! Node locks. verificationToken never selected here except the
//! export blob (Node SELECT * parity, file-only).

use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::pure::{DAY_MS, iso_ms, wall_ms};
use super::repo::{db_err, setting_value, tenant_json};
use crate::error::ApiError;
use crate::rowjson::{Col, Kind, obj_json};
use ecomate_core::error::HttpError;

pub fn bad(msg: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(msg))
}
pub fn conflict(msg: impl Into<String>) -> ApiError {
    ApiError(HttpError::conflict(msg))
}
pub fn tenant_not_found() -> ApiError {
    ApiError::not_found("Tenant")
}

/// PlanVersion full shape (Node PLAN_VERSION_COLUMNS; price exact
/// decimal text, BigNumber-normalised by rowjson money kind).
pub const PLAN_VERSION_COLS: &[Col] = &[
    ("id", Kind::V),
    ("planId", Kind::V),
    ("version", Kind::V),
    ("price", Kind::M),
    ("currency", Kind::V),
    ("interval", Kind::V),
    ("intervalDays", Kind::V),
    ("trialDays", Kind::V),
    ("features", Kind::V),
    ("limits", Kind::V),
    ("pricing", Kind::V),
    ("graceDays", Kind::V),
    ("isDefault", Kind::V),
    ("effectiveFrom", Kind::D),
    ("archivedAt", Kind::D),
    ("createdAt", Kind::D),
    ("updatedAt", Kind::D),
];

/// Subscription full shape (Node SUBSCRIPTION_COLUMNS).
pub const SUBSCRIPTION_COLS: &[Col] = &[
    ("id", Kind::V),
    ("tenantId", Kind::V),
    ("planVersionId", Kind::V),
    ("status", Kind::V),
    ("startedAt", Kind::D),
    ("currentPeriodStart", Kind::D),
    ("currentPeriodEnd", Kind::D),
    ("trialEndsAt", Kind::D),
    ("cancelAtPeriodEnd", Kind::V),
    ("canceledAt", Kind::D),
    ("endedAt", Kind::D),
    ("pendingPlanVersionId", Kind::V),
    ("pendingPlanEffectiveAt", Kind::D),
    ("entitlementsSnapshot", Kind::V),
    ("freePeriodsRemaining", Kind::V),
    ("createdAt", Kind::D),
    ("updatedAt", Kind::D),
];

pub(super) async fn fetch_one_json(
    conn: &mut PgConnection,
    sql: &str,
    binds: &[Option<String>],
) -> Result<Option<Value>, ApiError> {
    let mut q = sqlx::query_scalar::<_, Value>(sqlx::AssertSqlSafe(sql));
    for b in binds {
        q = q.bind(b.as_deref());
    }
    q.fetch_optional(&mut *conn).await.map_err(db_err)
}

/// Guard read: (slug, status, ownerEmail) or None.
pub async fn tenant_guard(
    conn: &mut PgConnection,
    id: Uuid,
) -> Result<Option<(String, String, String)>, ApiError> {
    sqlx::query_as(r#"SELECT slug, status::text, "ownerEmail" FROM "Tenant" WHERE id = $1 LIMIT 1"#)
        .bind(id.to_string())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)
}

/// Trial defaults (SettingsService.getTrialDefaults; stored
/// `trial_defaults`, default 14, Node fallback on any failure).
pub async fn trial_default_days(conn: &mut PgConnection) -> i64 {
    match setting_value(conn, "trial_defaults").await {
        Ok(v) => v
            .get("trialDays")
            .and_then(Value::as_i64)
            .filter(|d| *d > 0)
            .unwrap_or(14),
        Err(_) => 14,
    }
}

/// Create inputs resolved by the handler (config + trial math).
pub struct CreateInput {
    pub id: Uuid,
    pub slug: String,
    pub name: String,
    pub owner_email: String,
    pub owner_phone: Option<String>,
    pub plan_version_id: Option<Uuid>,
    pub trial_days_override: Option<i64>,
    pub primary_domain: String,
    pub now_ms: i64,
    /// Synchronous provisioning follows (ownerPassword create):
    /// tenant starts PROVISIONING and the primary domain PENDING;
    /// the provisioning run flips both on success (Node).
    pub provision: bool,
}

/// Node create pre-checks + insert (tenant + subdomain + trial
/// subscription) in the caller's write tx. Reserved-slug and
/// owner-password seam checks happen in the handler BEFORE this.
pub async fn create_tenant(
    conn: &mut PgConnection,
    input: &CreateInput,
) -> Result<Value, ApiError> {
    let existing: Option<(String,)> =
        sqlx::query_as(r#"SELECT id FROM "Tenant" WHERE slug = $1 LIMIT 1"#)
            .bind(&input.slug)
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    if existing.is_some() {
        return Err(conflict("Tenant slug already exists"));
    }
    let plan_version = match input.plan_version_id {
        Some(pv_id) => {
            let sql = format!(
                "SELECT {} AS j FROM \"PlanVersion\" pv WHERE pv.id = $1 LIMIT 1",
                obj_json("pv.", PLAN_VERSION_COLS)
            );
            let row = fetch_one_json(conn, &sql, &[Some(pv_id.to_string())]).await?;
            match row {
                Some(v) => Some(v),
                None => return Err(ApiError::not_found("Plan version")),
            }
        }
        None => None,
    };
    let trial_days = input
        .trial_days_override
        .or_else(|| {
            plan_version
                .as_ref()
                .and_then(|pv| pv.get("trialDays"))
                .and_then(Value::as_i64)
        })
        .unwrap_or(14);
    // Handler substitutes the settings default when neither the DTO
    // nor the plan version carries trialDays (see handlers_write).
    let trial_days = if input.trial_days_override.is_none()
        && plan_version
            .as_ref()
            .and_then(|pv| pv.get("trialDays"))
            .and_then(Value::as_i64)
            .is_none()
    {
        trial_default_days(conn).await
    } else {
        trial_days
    };
    if input.primary_domain.trim().is_empty() {
        return Err(bad("Domain config: primaryDomain is not configured"));
    }
    let now = input.now_ms;
    let trial_ends = now + trial_days * DAY_MS;
    let status = if input.provision {
        "PROVISIONING"
    } else if plan_version.is_some() {
        "TRIAL"
    } else {
        "PENDING_VERIFICATION"
    };
    let host = format!("{}.{}", input.slug, input.primary_domain);
    let sql = format!(
        r#"INSERT INTO "Tenant" AS t (id, slug, name, status, "isSystem",
             "ownerEmail", "ownerPhone", "mediaRetentionDays",
             "planVersionId", "trialEndsAt", "currentPeriodStart",
             "currentPeriodEnd", "graceEndsAt", "suspendedAt", "deletedAt",
             "createdAt", "updatedAt")
           VALUES ($1,$2,$3,$4::"TenantStatus",false,$5,$6,NULL,
             $7::text,$8::timestamp,$9::timestamp,$10::timestamp,
             NULL,NULL,NULL,$11::timestamp,$11::timestamp)
           RETURNING {} AS j"#,
        tenant_json()
    );
    let tenant: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(input.id.to_string())
        .bind(&input.slug)
        .bind(&input.name)
        .bind(status)
        .bind(&input.owner_email)
        .bind(&input.owner_phone)
        .bind(input.plan_version_id.map(|v| v.to_string()))
        .bind(wall_ms(trial_ends))
        .bind(plan_version.as_ref().map(|_| wall_ms(now)))
        .bind(plan_version.as_ref().map(|_| wall_ms(trial_ends)))
        .bind(wall_ms(now))
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| unique_or_db(e, "Tenant slug already exists"))?;
    let domain_id = Uuid::new_v4();
    let domain_sql = r#"INSERT INTO "TenantDomain" AS d (id, "tenantId", host, type,
             "baseDomain", "isPrimary", role, "isApex", "makePrimaryOnVerify",
             "verificationToken", status, "tlsStatus", "verifiedAt",
             "lastCheckedAt", "createdAt", "updatedAt")
           VALUES ($1,$2,$3,'SUBDOMAIN'::"TenantDomainType",$4,true,
             'STANDARD'::"TenantDomainRole",false,false,NULL,
             $6::"TenantDomainStatus",NULL,$7::timestamp,NULL,
             $5::timestamp,$5::timestamp)
           RETURNING jsonb_build_object(
             'id', d.id, 'tenantId', d."tenantId", 'host', d.host,
             'type', d.type, 'baseDomain', d."baseDomain",
             'isPrimary', d."isPrimary", 'role', d.role,
             'isApex', d."isApex",
             'makePrimaryOnVerify', d."makePrimaryOnVerify",
             'verificationToken', NULL, 'status', d.status,
             'tlsStatus', d."tlsStatus", 'verifiedAt', NULL,
             'lastCheckedAt', NULL,
             'createdAt', to_char(d."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'updatedAt', to_char(d."updatedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS j"#;
    let domain: (Value,) = sqlx::query_as(domain_sql)
        .bind(domain_id.to_string())
        .bind(input.id.to_string())
        .bind(&host)
        .bind(&input.primary_domain)
        .bind(wall_ms(now))
        .bind(if input.provision { "PENDING" } else { "ACTIVE" })
        .bind(if input.provision {
            None
        } else {
            Some(wall_ms(now))
        })
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    // Default EcoMate Website + attach seeded subdomain as PRIMARY,
    // guarded for pre-Phase-1-DDL production.
    let has_website: (bool,) = sqlx::query_as(r#"SELECT to_regclass('"Website"') IS NOT NULL"#)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    if has_website.0 {
        sqlx::query(
            r#"INSERT INTO "Website" (id, "tenantId", slug, name, status,
                 "isDefault", "templateId", "sortOrder", "createdAt", "updatedAt")
               VALUES (md5($1 || ':default-website')::uuid::text, $1, $2, $3,
                 'ACTIVE', true, 'classic', 0, $4::timestamp, $4::timestamp)
               ON CONFLICT (id) DO NOTHING"#,
        )
        .bind(input.id.to_string())
        .bind(&input.slug)
        .bind(&input.name)
        .bind(wall_ms(now))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        sqlx::query(
            r#"UPDATE "TenantDomain"
               SET "websiteId" = md5($1 || ':default-website')::uuid::text,
                   "websiteRole" = 'PRIMARY'
               WHERE id::text = $2"#,
        )
        .bind(input.id.to_string())
        .bind(domain_id.to_string())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    let mut subscription = Value::Null;
    if let Some(pv) = &plan_version {
        let free_months = pv
            .get("pricing")
            .and_then(|p| p.get("freeMonths"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let snapshot = json!({
            "features": pv.get("features").cloned().unwrap_or(Value::Null),
            "limits": pv.get("limits").cloned().unwrap_or(Value::Null),
            "trialEndsAt": iso_ms(trial_ends),
        });
        let sql = format!(
            r#"INSERT INTO "Subscription" AS s (id, "tenantId",
                 "planVersionId", status, "startedAt", "currentPeriodStart",
                 "currentPeriodEnd", "trialEndsAt", "cancelAtPeriodEnd",
                 "canceledAt", "endedAt", "pendingPlanVersionId",
                 "pendingPlanEffectiveAt", "entitlementsSnapshot",
                 "freePeriodsRemaining", "createdAt", "updatedAt")
               VALUES ($1,$2,$3::text,'TRIAL'::"SubscriptionStatus",
                 $4::timestamp,$4::timestamp,$5::timestamp,$5::timestamp,
                 false,NULL,NULL,NULL,NULL,$6::jsonb,$7,
                 $4::timestamp,$4::timestamp)
               RETURNING {} AS j"#,
            obj_json("s.", SUBSCRIPTION_COLS)
        );
        let row: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
            .bind(Uuid::new_v4().to_string())
            .bind(input.id.to_string())
            .bind(input.plan_version_id.map(|v| v.to_string()))
            .bind(wall_ms(now))
            .bind(wall_ms(trial_ends))
            .bind(snapshot.to_string())
            .bind(free_months)
            .fetch_one(&mut *conn)
            .await
            .map_err(db_err)?;
        subscription = row.0;
    }
    let mut out = tenant.0;
    if let Some(obj) = out.as_object_mut() {
        obj.insert("domains".into(), json!([domain.0]));
        obj.insert("planVersion".into(), plan_version.unwrap_or(Value::Null));
        obj.insert("subscription".into(), subscription);
    }
    Ok(out)
}

/// 23505 -> Node conflict message; else DB 500.
pub fn unique_or_db(e: sqlx::Error, conflict_msg: &str) -> ApiError {
    if let sqlx::Error::Database(db) = &e
        && db.code().as_deref() == Some("23505")
    {
        return conflict(conflict_msg.to_string());
    }
    db_err(e)
}

/// Status transition + subscription follow (Node
/// updateTenantStatusRow). Returns (tenant, beforeStatus, slug,
/// ownerEmail, name) for post-commit mail/refresh.
pub async fn update_status(
    conn: &mut PgConnection,
    id: Uuid,
    status: &str,
    now_ms: i64,
) -> Result<(Value, String, String, String, String), ApiError> {
    let before: Option<(String, String, String, String)> = sqlx::query_as(
        r#"SELECT status::text, slug, "ownerEmail", name FROM "Tenant"
           WHERE id = $1 FOR UPDATE"#,
    )
    .bind(id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let (before_status, slug, owner_email, name) = before.ok_or_else(tenant_not_found)?;
    let now = wall_ms(now_ms);
    let sql = format!(
        r#"UPDATE "Tenant" AS t SET status = $2::"TenantStatus",
             "suspendedAt" = CASE WHEN $2 = 'SUSPENDED' THEN $3::timestamp
                                  WHEN $2 IN ('ACTIVE','TRIAL') THEN NULL
                                  ELSE t."suspendedAt" END,
             "graceEndsAt" = CASE WHEN $2 IN ('ACTIVE','TRIAL') THEN NULL
                                  ELSE t."graceEndsAt" END,
             "deletedAt" = CASE WHEN $2 = 'DELETED' THEN $3::timestamp
                                ELSE t."deletedAt" END,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE t.id = $1 RETURNING {} AS j"#,
        tenant_json()
    );
    let tenant: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id.to_string())
        .bind(status)
        .bind(&now)
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    let sub: Option<(String, String)> = sqlx::query_as(
        r#"SELECT id, status::text FROM "Subscription"
           WHERE "tenantId"::text = $1::text FOR UPDATE"#,
    )
    .bind(id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some((sub_id, sub_status)) = sub {
        let next = match (status, sub_status.as_str()) {
            ("SUSPENDED", s) if s != "CANCELLED" => Some("SUSPENDED"),
            ("PAST_DUE", "ACTIVE") => Some("PAST_DUE"),
            ("ACTIVE", "SUSPENDED") => Some("ACTIVE"),
            ("TRIAL", "SUSPENDED") => Some("TRIAL"),
            ("CANCELLED", _) => Some("CANCELLED"),
            _ => None,
        };
        if let Some(next) = next {
            if next == "CANCELLED" {
                sqlx::query(
                    r#"UPDATE "Subscription" SET status = 'CANCELLED'::"SubscriptionStatus",
                         "cancelAtPeriodEnd" = false, "canceledAt" = $2::timestamp,
                         "endedAt" = $2::timestamp,
                         "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1"#,
                )
                .bind(sub_id)
                .bind(&now)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            } else {
                sqlx::query(
                    r#"UPDATE "Subscription" SET status = $2::"SubscriptionStatus",
                         "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1"#,
                )
                .bind(sub_id)
                .bind(next)
                .execute(&mut *conn)
                .await
                .map_err(db_err)?;
            }
        }
    }
    Ok((tenant.0, before_status, slug, owner_email, name))
}

/// Media retention override (Node updateTenantMediaRetention):
/// 404 first, then range re-check, tenant scalar return.
pub async fn update_media_retention(
    conn: &mut PgConnection,
    id: Uuid,
    days: Option<i64>,
) -> Result<Value, ApiError> {
    if tenant_guard(conn, id).await?.is_none() {
        return Err(tenant_not_found());
    }
    if let Some(d) = days
        && !(30..=3650).contains(&d)
    {
        return Err(bad(
            "mediaRetentionDays must be null or an integer between 30 and 3650",
        ));
    }
    let sql = format!(
        r#"UPDATE "Tenant" AS t SET "mediaRetentionDays" = $1,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE t.id = $2 RETURNING {} AS j"#,
        tenant_json()
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(days)
        .bind(id.to_string())
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    row.map(|r| r.0).ok_or_else(tenant_not_found)
}

/// Extend trial (Node extendTenantTrialRow): base = max(trialEndsAt,
/// now); tenant + subscription dates move together.
pub async fn extend_trial(
    conn: &mut PgConnection,
    id: Uuid,
    days: i64,
    now_ms: i64,
) -> Result<Value, ApiError> {
    let locked: Option<(Option<i64>,)> = sqlx::query_as(
        r#"SELECT (extract(epoch from ("trialEndsAt" AT TIME ZONE 'UTC')) * 1000)::bigint
           FROM "Tenant" WHERE id = $1 FOR UPDATE"#,
    )
    .bind(id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let (before,) = locked.ok_or_else(tenant_not_found)?;
    let base = before.filter(|b| *b > now_ms).unwrap_or(now_ms);
    let trial_ends = base + days * DAY_MS;
    let sql = format!(
        r#"UPDATE "Tenant" AS t SET "trialEndsAt" = $2::timestamp,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE t.id = $1 RETURNING {} AS j"#,
        tenant_json()
    );
    let tenant: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id.to_string())
        .bind(wall_ms(trial_ends))
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    sqlx::query(
        r#"UPDATE "Subscription" SET "trialEndsAt" = $2::timestamp,
             "currentPeriodEnd" = $2::timestamp,
             "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE "tenantId"::text = $1::text"#,
    )
    .bind(id.to_string())
    .bind(wall_ms(trial_ends))
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    Ok(tenant.0)
}

/// Comp / non-expiring activation (operator control, no billing):
/// the demo-tenant state extend-trial (max 365d) could never
/// reach. Tenant + subscription go ACTIVE with trial and period
/// end NULL — NULL period end is the non-expiring truth every
/// expiry reader already honours (derived state, billing scans
/// compare `currentPeriodEnd < now`, which NULL never matches).
/// Plan, entitlements snapshot and add-ons are untouched; no
/// invoice is created. Idempotent. Deleted tenants and cancelled
/// subscriptions are refused by name instead of silently revived.
pub async fn comp_activate(
    conn: &mut PgConnection,
    id: Uuid,
    now_ms: i64,
) -> Result<Value, ApiError> {
    let locked: Option<(String, bool)> = sqlx::query_as(
        r#"SELECT status::text, "deletedAt" IS NOT NULL
           FROM "Tenant" WHERE id = $1 FOR UPDATE"#,
    )
    .bind(id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let (_status, deleted) = locked.ok_or_else(tenant_not_found)?;
    if deleted {
        return Err(conflict(
            "This tenant is deleted; restore it before comp activation",
        ));
    }
    let sub: Option<(String, String)> = sqlx::query_as(
        r#"SELECT id, status::text FROM "Subscription"
           WHERE "tenantId"::text = $1::text FOR UPDATE"#,
    )
    .bind(id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let (sub_id, sub_status) = sub.ok_or_else(|| {
        bad("This tenant has no subscription; assign a plan before comp activation")
    })?;
    if sub_status == "CANCELLED" {
        return Err(conflict(
            "This subscription is cancelled; change plan to revive it before comp activation",
        ));
    }
    sqlx::query(
        r#"UPDATE "Subscription" SET status = 'ACTIVE'::"SubscriptionStatus",
             "trialEndsAt" = NULL, "currentPeriodStart" = $2::timestamp,
             "currentPeriodEnd" = NULL, "cancelAtPeriodEnd" = false,
             "canceledAt" = NULL, "endedAt" = NULL,
             "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1"#,
    )
    .bind(sub_id)
    .bind(wall_ms(now_ms))
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    let sql = format!(
        r#"UPDATE "Tenant" AS t SET status = 'ACTIVE'::"TenantStatus",
             "trialEndsAt" = NULL, "currentPeriodStart" = $2::timestamp,
             "currentPeriodEnd" = NULL, "graceEndsAt" = NULL,
             "suspendedAt" = NULL,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE t.id = $1 RETURNING {} AS j"#,
        tenant_json()
    );
    let tenant: (Value,) = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(id.to_string())
        .bind(wall_ms(now_ms))
        .fetch_one(&mut *conn)
        .await
        .map_err(db_err)?;
    let mut out = tenant.0;
    if let Some(obj) = out.as_object_mut() {
        obj.insert("comp".into(), json!(true));
        obj.insert("nonExpiring".into(), json!(true));
    }
    Ok(out)
}

/// Cancel (Node cancelTenantRow). Returns {tenantId, atPeriodEnd}.
pub async fn cancel(
    conn: &mut PgConnection,
    id: Uuid,
    at_period_end: bool,
    now_ms: i64,
) -> Result<Value, ApiError> {
    let locked: Option<(String,)> =
        sqlx::query_as(r#"SELECT id FROM "Tenant" WHERE id = $1 FOR UPDATE"#)
            .bind(id.to_string())
            .fetch_optional(&mut *conn)
            .await
            .map_err(db_err)?;
    if locked.is_none() {
        return Err(tenant_not_found());
    }
    let sub: Option<(String, String)> = sqlx::query_as(
        r#"SELECT id, status::text FROM "Subscription"
           WHERE "tenantId"::text = $1::text FOR UPDATE"#,
    )
    .bind(id.to_string())
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let (sub_id, sub_status) =
        sub.ok_or_else(|| bad("This tenant has no subscription to cancel"))?;
    if sub_status == "CANCELLED" {
        return Err(conflict("This subscription is already cancelled"));
    }
    if at_period_end {
        sqlx::query(
            r#"UPDATE "Subscription" SET "cancelAtPeriodEnd" = true,
                 "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1"#,
        )
        .bind(sub_id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    } else {
        sqlx::query(
            r#"UPDATE "Subscription" SET status = 'CANCELLED'::"SubscriptionStatus",
                 "cancelAtPeriodEnd" = false, "canceledAt" = $2::timestamp,
                 "endedAt" = $2::timestamp,
                 "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1"#,
        )
        .bind(sub_id)
        .bind(wall_ms(now_ms))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        sqlx::query(
            r#"UPDATE "Tenant" SET status = 'CANCELLED'::"TenantStatus",
                 "updatedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1"#,
        )
        .bind(id.to_string())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    Ok(json!({"tenantId": id, "atPeriodEnd": at_period_end}))
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod comp_tests {
    use super::*;

    /// Comp activation: expired-trial demo tenant becomes ACTIVE
    /// non-expiring (trial + period end NULL on tenant AND
    /// subscription), plan untouched, idempotent; cancelled
    /// subscription refused.
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    async fn pg_comp_non_expiring_activation() {
        use sqlx::Connection;
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        let tenant = Uuid::new_v4();
        let pv = Uuid::new_v4();
        let sub = Uuid::new_v4();
        for stmt in [
            "CREATE TYPE pg_temp.\"TenantStatus\" AS ENUM ('TRIAL','ACTIVE','CANCELLED')"
                .to_string(),
            "CREATE TYPE pg_temp.\"SubscriptionStatus\" AS ENUM ('TRIAL','ACTIVE','CANCELLED')"
                .to_string(),
            "CREATE TEMP TABLE \"Tenant\" (id text, slug text, name text, \
             status \"TenantStatus\", \"isSystem\" bool, \"ownerEmail\" text, \
             \"ownerPhone\" text, \"mediaRetentionDays\" int, \"planVersionId\" text, \
             \"trialEndsAt\" timestamp, \"currentPeriodStart\" timestamp, \
             \"currentPeriodEnd\" timestamp, \"graceEndsAt\" timestamp, \
             \"suspendedAt\" timestamp, \"deletedAt\" timestamp, \
             \"createdAt\" timestamp, \"updatedAt\" timestamp)"
                .to_string(),
            "CREATE TEMP TABLE \"Subscription\" (id text, \"tenantId\" text, \
             \"planVersionId\" text, status \"SubscriptionStatus\", \
             \"currentPeriodStart\" timestamp, \"currentPeriodEnd\" timestamp, \
             \"trialEndsAt\" timestamp, \"cancelAtPeriodEnd\" bool, \
             \"canceledAt\" timestamp, \"endedAt\" timestamp, \
             \"updatedAt\" timestamp)"
                .to_string(),
            format!(
                "INSERT INTO \"Tenant\" VALUES ('{tenant}','demo','Demo','TRIAL',false,\
                 'o@example.com',NULL,NULL,'{pv}','2026-01-01','2025-12-01',\
                 '2026-01-01','2026-01-08',NULL,NULL,'2025-12-01','2025-12-01')"
            ),
            format!(
                "INSERT INTO \"Subscription\" VALUES ('{sub}','{tenant}','{pv}',\
                 'TRIAL','2025-12-01','2026-01-01','2026-01-01',true,NULL,NULL,\
                 '2025-12-01')"
            ),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt.as_str()))
                .execute(&mut conn)
                .await
                .expect("setup");
        }
        let out = comp_activate(&mut conn, tenant, 1_767_225_600_000)
            .await
            .expect("comp activate");
        assert_eq!(out["status"], "ACTIVE");
        assert_eq!(out["nonExpiring"], true);
        assert!(out["trialEndsAt"].is_null());
        assert!(out["currentPeriodEnd"].is_null());
        assert_eq!(out["planVersionId"], pv.to_string());
        let row: (String, bool, bool, bool) = sqlx::query_as(
            "SELECT status::text, \"trialEndsAt\" IS NULL, \
             \"currentPeriodEnd\" IS NULL, \"cancelAtPeriodEnd\" \
             FROM \"Subscription\"",
        )
        .fetch_one(&mut conn)
        .await
        .expect("sub row");
        assert_eq!(row, ("ACTIVE".to_string(), true, true, false));
        // Idempotent second activation.
        let again = comp_activate(&mut conn, tenant, 1_767_225_600_000)
            .await
            .expect("comp again");
        assert_eq!(again["status"], "ACTIVE");
        // Cancelled subscription is refused, not revived.
        sqlx::query("UPDATE \"Subscription\" SET status = 'CANCELLED'")
            .execute(&mut conn)
            .await
            .expect("cancel sub");
        assert!(
            comp_activate(&mut conn, tenant, 1_767_225_600_000)
                .await
                .is_err()
        );
    }
}
