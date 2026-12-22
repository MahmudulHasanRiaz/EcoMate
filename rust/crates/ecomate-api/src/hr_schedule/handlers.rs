//! Thin HR-schedule handlers (Node hr-schedule.service.ts +
//! drizzle repo, incl. same-days close-without-recreate quirk).
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct HrScheduleState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..Default::default()
    }
}

pub async fn get_schedule(
    State(s): State<HrScheduleState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            if !repo::employee_exists(conn, t, &p1).await? {
                return Err(ApiError::not_found("Employee not found"));
            }
            let rows: Vec<(i32, Option<String>)> = sqlx::query_as(
                r#"SELECT w."dayOfWeek", w.note FROM "WeeklyOff" w
                   WHERE w.tenant_id=$1::uuid AND w."employeeId"=$2
                     AND w."effectiveTo" IS NULL"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut days: Vec<i32> = rows.iter().map(|r| r.0).collect();
            days.sort_unstable();
            days.dedup();
            let note = rows.iter().find_map(|r| r.1.clone());
            Ok::<_, ApiError>(json!({"days": days, "note": note}))
        })
    })
    .await?;
    Ok(Json(out))
}

pub async fn set_schedule(
    State(s): State<HrScheduleState>,
    ctx: Option<Extension<TenantContext>>,
    user: Option<Extension<AuthUser>>,
    Path(p1): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let days_dto = validate_days_dto(&body)?;
    let note = opt_string(&body, "note")?;
    // Node actor: user?.userId ?? user?.id (profile id).
    let actor = user.as_ref().map(|Extension(u)| u.user_id.clone());
    let out = with_tenant(&s.db, t, TxOptions::default(), |conn| {
        Box::pin(async move {
            if !repo::employee_exists(conn, t, &p1).await? {
                return Err(ApiError::not_found("Employee not found"));
            }
            // Service validation after the 404, as in Node.
            let new_days = validate_days_service(&days_dto)?;
            let open: Vec<(i32,)> = sqlx::query_as(
                r#"SELECT w."dayOfWeek" FROM "WeeklyOff" w
                   WHERE w.tenant_id=$1::uuid AND w."employeeId"=$2
                     AND w."effectiveTo" IS NULL"#,
            )
            .bind(t)
            .bind(&p1)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut old_days: Vec<i64> = open.iter().map(|r| r.0 as i64).collect();
            old_days.sort_unstable();
            old_days.dedup();
            if !open.is_empty() {
                sqlx::query(
                    r#"UPDATE "WeeklyOff" AS w
                       SET "effectiveTo"=(now() AT TIME ZONE 'UTC'),
                           "updatedAt"=(now() AT TIME ZONE 'UTC')
                       WHERE w.tenant_id=$1::uuid AND w."employeeId"=$2
                         AND w."effectiveTo" IS NULL"#,
                )
                .bind(t)
                .bind(&p1)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            // Quirk preserved: same days -> rows closed, none
            // recreated, no history; clearing writes no history.
            if !new_days.is_empty() && old_days != new_days {
                for day in &new_days {
                    sqlx::query(
                        r#"INSERT INTO "WeeklyOff"
                           (tenant_id,id,"employeeId","dayOfWeek",
                            "effectiveFrom","effectiveTo","createdById",
                            note,"createdAt","updatedAt")
                           VALUES ($1::uuid,$2,$3,$4,
                             (now() AT TIME ZONE 'UTC'),NULL,$5,$6,
                             (now() AT TIME ZONE 'UTC'),
                             (now() AT TIME ZONE 'UTC'))"#,
                    )
                    .bind(t)
                    .bind(Uuid::new_v4().to_string())
                    .bind(&p1)
                    .bind(*day as i32)
                    .bind(&actor)
                    .bind(&note)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                }
                sqlx::query(
                    r#"INSERT INTO "EmploymentHistory"
                       (tenant_id,id,"employeeId",field,"oldValue",
                        "newValue","effectiveFrom","changedById",
                        "createdAt")
                       VALUES ($1::uuid,$2,$3,
                         'weekly_off'::"EmploymentHistoryField",$4,$5,
                         (now() AT TIME ZONE 'UTC'),$6,
                         (now() AT TIME ZONE 'UTC'))"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&p1)
                .bind(json!(old_days).to_string())
                .bind(json!(new_days).to_string())
                .bind(&actor)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            Ok::<_, ApiError>(json!({"days": new_days}))
        })
    })
    .await?;
    Ok(Json(out))
}

#[derive(Debug, Default, Deserialize)]
pub struct HistoryQuery {
    pub page: Option<String>,
    #[serde(rename = "perPage")]
    pub per_page: Option<String>,
}

pub async fn get_history(
    State(s): State<HrScheduleState>,
    ctx: Option<Extension<TenantContext>>,
    Path(p1): Path<String>,
    Query(q): Query<HistoryQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Controller parseInt defaults 1/20; service clamps perPage
    // min(100,max(1,floor(perPage)||20)) — NaN perPage -> 20,
    // NaN/<=0 page -> negative/NaN offset DB error after 404 check.
    let page = parse_int_js(q.page.as_deref(), 1);
    let per_page = match parse_int_js(q.per_page.as_deref(), 20) {
        None | Some(0) => 20,
        Some(v) => v.clamp(1, 100),
    };
    let out = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            if !repo::employee_exists(conn, t, &p1).await? {
                return Err(ApiError::not_found("Employee not found"));
            }
            let page = match page {
                Some(p) if p >= 1 => p,
                _ => return Err(ApiError::internal()),
            };
            let (data, total) =
                repo::history_page(conn, t, &p1, per_page, (page - 1) * per_page).await?;
            Ok::<_, ApiError>(json!({
                "data": data,
                "meta": {"total": total, "page": page, "perPage": per_page,
                         "totalPages": (total as f64 / per_page as f64).ceil() as i64}
            }))
        })
    })
    .await?;
    Ok(Json(out))
}
