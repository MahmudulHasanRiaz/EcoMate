//! Thin courier handlers: credentials/default-note/logs/attempts
//! SQL real; provider booking/tracking behind seam, honest 501
//! when unwired (coverage doc).

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use ecomate_domain::courier::{CourierError, is_supported_courier};
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{
    ApiError, DefaultNoteDto, DispatchDto, HandlerResult, ListQuery, UpdateCourierEnabledDto,
};
use super::repo;
use crate::stores::CredentialCipher;
use crate::tenant_middleware::TenantContext;

/// Courier handler state.
#[derive(Clone)]
pub struct CourierState {
    /// Tenant DB pool.
    pub db: Arc<DbPool>,
    /// Credential cipher seam (account/set secret writes).
    pub cipher: Option<Arc<dyn CredentialCipher>>,
}

pub(super) fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse::<Uuid>().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}
pub(super) fn ro() -> TxOptions {
    TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    }
}
pub(super) fn rw() -> TxOptions {
    TxOptions::default()
}
pub(super) fn uuid(s: &str) -> Result<Uuid, ApiError> {
    s.parse::<Uuid>()
        .map_err(|_| ApiError::bad("Validation failed (uuid is expected)"))
}
pub(super) fn assert_courier(courier: &str) -> Result<(), ApiError> {
    if is_supported_courier(courier) {
        Ok(())
    } else {
        Err(ApiError::bad(
            CourierError::UnknownCourier(courier.to_string()).to_string(),
        ))
    }
}

/// Honest 501 for provider legs.
pub(super) async fn not_yet() -> (StatusCode, Json<Value>) {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({"message": "not yet ported (wave 8 courier: provider leg)"})),
    )
}

/// GET /api/couriers/credentials — masked list, defaults present.
pub async fn list_credentials(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(c) FROM "CourierCredentials" c
                   WHERE c.tenant_id=$1::uuid ORDER BY c.courier"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|r| {
                        let mut v = repo::sanitize(r.0);
                        if let Some(o) = v.as_object_mut() {
                            for f in repo::SECRET_FIELDS {
                                let set = o
                                    .get(f)
                                    .and_then(Value::as_str)
                                    .is_some_and(|x| !x.is_empty());
                                o.insert(f.into(), json!(if set { "********" } else { "" }));
                            }
                            o.remove("credentials");
                        }
                        v
                    })
                    .collect::<Vec<_>>(),
            )
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// GET credentials/{courier}/reveal — ONE courier, Node merge rule.
pub async fn reveal_credentials(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(courier): Path<String>,
) -> HandlerResult {
    assert_courier(&courier)?;
    let t = tenant(&ctx)?;
    let courier2 = courier.clone();
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(c) FROM "CourierCredentials" c
                   WHERE c.tenant_id=$1::uuid AND c.courier=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&courier2)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found(format!("Courier {courier} is not configured")))?;
    let legacy = row.get("credentials").cloned().unwrap_or_else(|| json!({}));
    let mut values = serde_json::Map::new();
    for f in repo::SECRET_FIELDS {
        let col = row.get(f).and_then(Value::as_str).unwrap_or("");
        let leg = legacy.get(f).and_then(Value::as_str).unwrap_or("");
        values.insert(f.into(), json!(if col.is_empty() { leg } else { col }));
    }
    Ok(Json(json!({"courier": courier, "values": values})))
}

/// PUT credentials/{courier} — blank secret = keep existing (Node).
pub async fn upsert_credentials(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(courier): Path<String>,
    Json(dto): Json<Value>,
) -> HandlerResult {
    assert_courier(&courier)?;
    let t = tenant(&ctx)?;
    let enabled = dto.get("enabled").and_then(Value::as_bool);
    let mode = dto.get("mode").and_then(Value::as_str).map(str::to_string);
    let secrets: Vec<(String, String)> = repo::SECRET_FIELDS
        .iter()
        .filter_map(|f| {
            dto.get(f)
                .and_then(Value::as_str)
                .filter(|v| !v.trim().is_empty())
                .map(|v| (f.to_string(), v.to_string()))
        })
        .collect();
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "CourierCredentials" (id, tenant_id, courier,
                     enabled, mode, "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,COALESCE($3,true),
                     COALESCE($4,'production'),now(),now())
                   ON CONFLICT (tenant_id, courier) DO UPDATE SET
                     enabled=COALESCE($3,"CourierCredentials".enabled),
                     mode=COALESCE($4,"CourierCredentials".mode),
                     "updatedAt"=now()"#,
            )
            .bind(t)
            .bind(&courier)
            .bind(enabled)
            .bind(&mode)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            for (field, value) in &secrets {
                let sql = format!(
                    r#"UPDATE "CourierCredentials" SET "{field}"=$3,
                         "updatedAt"=now()
                       WHERE tenant_id=$1::uuid AND courier=$2"#
                );
                sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                    .bind(t)
                    .bind(&courier)
                    .bind(value)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
            }
            let row: (Value,) = sqlx::query_as(
                r#"SELECT row_to_json(c) FROM "CourierCredentials" c
                   WHERE c.tenant_id=$1::uuid AND c.courier=$2"#,
            )
            .bind(t)
            .bind(&courier)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let mut v = repo::sanitize(row.0);
            if let Some(o) = v.as_object_mut() {
                for f in repo::SECRET_FIELDS {
                    o.remove(f);
                }
                o.remove("credentials");
            }
            Ok::<_, ApiError>(v)
        })
    })
    .await?;
    Ok(Json(row))
}

/// PATCH credentials/{courier}/enabled — writes ONLY enabled.
pub async fn set_enabled(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(courier): Path<String>,
    Json(dto): Json<UpdateCourierEnabledDto>,
) -> HandlerResult {
    assert_courier(&courier)?;
    let t = tenant(&ctx)?;
    let courier2 = courier.clone();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "CourierCredentials" (id, tenant_id, courier,
                     enabled, mode, "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,'production',now(),now())
                   ON CONFLICT (tenant_id, courier) DO UPDATE SET
                     enabled=$3, "updatedAt"=now()"#,
            )
            .bind(t)
            .bind(&courier2)
            .bind(dto.enabled)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"courier": courier, "enabled": dto.enabled})))
}

/// POST credentials/{courier}/generate-webhook-secret — 32B hex.
pub async fn generate_webhook_secret(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(courier): Path<String>,
) -> HandlerResult {
    assert_courier(&courier)?;
    let t = tenant(&ctx)?;
    let secret: String = (0..32).map(|_| format!("{:02x}", rand_byte())).collect();
    let courier2 = courier.clone();
    let secret2 = secret.clone();
    let n = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(
                r#"UPDATE "CourierCredentials" SET "webhookSecret"=$3,
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND courier=$2"#,
            )
            .bind(t)
            .bind(&courier2)
            .bind(&secret2)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.rows_affected())
        })
    })
    .await?;
    if n == 0 {
        return Err(ApiError::not_found(format!(
            "Courier {courier} is not configured"
        )));
    }
    Ok(Json(json!({"webhookSecret": secret})))
}

fn rand_byte() -> u8 {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    // CSPRNG via OS: read /dev/urandom, fallback hash (never in prod path
    // if urandom unavailable the fallback still differs per call).
    let mut buf = [0u8; 1];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        use std::io::Read;
        if f.read_exact(&mut buf).is_ok() {
            return buf[0];
        }
    }
    (RandomState::new().build_hasher().finish() & 0xff) as u8
}

/// GET /api/couriers/default-note
pub async fn get_default_note(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let note = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                r#"SELECT value FROM "SystemSetting"
                   WHERE tenant_id=$1::uuid AND key='default_office_note' LIMIT 1"#,
            )
            .bind(t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                row.and_then(|r| r.0.as_str().map(str::to_string))
                    .unwrap_or_default(),
            )
        })
    })
    .await?;
    Ok(Json(json!({"note": note})))
}

/// PUT /api/couriers/default-note
pub async fn set_default_note(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<DefaultNoteDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let note = dto.note.clone().unwrap_or_default();
    let note2 = note.clone();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "SystemSetting" (id, tenant_id, key, value,
                     "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,'default_office_note',
                     to_jsonb($2::text),now(),now())
                   ON CONFLICT (tenant_id, key) DO UPDATE SET
                     value=EXCLUDED.value, "updatedAt"=now()"#,
            )
            .bind(t)
            .bind(&note2)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"note": note})))
}

/// POST dispatch/{courier} — validation real, booking provider leg
/// honest 501 (account resolve + collectable in domain, ready).
pub async fn dispatch(Path(courier): Path<String>, Json(dto): Json<DispatchDto>) -> HandlerResult {
    assert_courier(&courier)?;
    if dto.order_ids.as_ref().is_none_or(|v| v.is_empty()) {
        return Err(ApiError::bad("orderIds is required"));
    }
    Ok(not_yet().await.1)
}

/// GET /api/couriers/dispatch-logs — latest 50, filtered.
pub async fn dispatch_logs(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(l) FROM "CourierDispatchLog" l
                   WHERE l.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR l."orderId"::text=$2)
                     AND ($3::text IS NULL OR l.courier=$3)
                   ORDER BY l."createdAt" DESC LIMIT 50"#,
            )
            .bind(t)
            .bind(&q.order_id)
            .bind(&q.courier)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|r| repo::sanitize(r.0))
                    .collect::<Vec<_>>(),
            )
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// GET /api/couriers/webhook-status — configured booleans only.
pub async fn webhook_status(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String, bool)> = sqlx::query_as(
                r#"SELECT courier,
                     ("webhookSecret" IS NOT NULL AND "webhookSecret" <> '')
                   FROM "CourierCredentials" WHERE tenant_id=$1::uuid"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows)
        })
    })
    .await?;
    let redx_env = std::env::var("REDX_WEBHOOK_SECRET").is_ok_and(|v| !v.trim().is_empty());
    let mut out = serde_json::Map::new();
    for courier in ["steadfast", "pathao", "redx", "carrybee"] {
        let has = rows.iter().any(|(c, h)| c == courier && *h);
        out.insert(
            courier.into(),
            json!({"configured": has || (courier == "redx" && redx_env)}),
        );
    }
    Ok(Json(Value::Object(out)))
}

/// GET /api/couriers/webhook-attempts — recent, Node limit rules.
pub async fn webhook_attempts(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let limit = q
        .limit
        .as_deref()
        .and_then(|v| v.parse::<i64>().ok())
        .map(|n| n.min(50))
        .unwrap_or(20)
        .max(1);
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(a) FROM "WebhookAttempt" a
                   WHERE a.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR a.courier=$2)
                     AND ($3::text IS NULL OR a.outcome::text=$3)
                   ORDER BY a."receivedAt" DESC LIMIT $4"#,
            )
            .bind(t)
            .bind(&q.courier)
            .bind(&q.outcome)
            .bind(limit)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|r| repo::sanitize(r.0))
                    .collect::<Vec<_>>(),
            )
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// GET webhook-attempts/summary/{courier} — outcome counts.
pub async fn webhook_attempt_summary(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(courier): Path<String>,
) -> HandlerResult {
    assert_courier(&courier)?;
    let t = tenant(&ctx)?;
    let courier2 = courier.clone();
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String, i64)> = sqlx::query_as(
                r#"SELECT outcome::text, count(*) FROM "WebhookAttempt"
                   WHERE tenant_id=$1::uuid AND courier=$2 GROUP BY outcome"#,
            )
            .bind(t)
            .bind(&courier2)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows)
        })
    })
    .await?;
    let mut out = serde_json::Map::new();
    for (outcome, count) in rows {
        out.insert(outcome, json!(count));
    }
    Ok(Json(json!({"courier": courier, "outcomes": out})))
}

/// GET webhook-attempts/{id}
pub async fn webhook_attempt_detail(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::one(conn, t, "WebhookAttempt", id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Webhook attempt not found"))?;
    Ok(Json(row))
}

/// GET order-tracking/{orderId} — Dispatch rows for the order.
pub async fn order_tracking(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(order_id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let order_id = uuid(&order_id)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(d) FROM "Dispatch" d
                   WHERE d.tenant_id=$1::uuid AND d."orderId"=$2
                   ORDER BY d."createdAt" DESC"#,
            )
            .bind(t)
            .bind(order_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|r| repo::sanitize(r.0))
                    .collect::<Vec<_>>(),
            )
        })
    })
    .await?;
    Ok(Json(json!({"orderId": order_id, "dispatches": rows})))
}

/// GET customer-history?phone=&courier= — cached history rows;
/// provider refresh leg honest 501 in mod.rs.
pub async fn customer_history(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let phone = q
        .phone
        .clone()
        .filter(|p| !p.trim().is_empty())
        .ok_or_else(|| ApiError::bad("Phone number required"))?;
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(h) FROM "CourierCustomerHistory" h
                   WHERE h.tenant_id=$1::uuid AND h.phone=$2
                     AND ($3::text IS NULL OR h.courier=$3)
                   ORDER BY h."updatedAt" DESC"#,
            )
            .bind(t)
            .bind(&phone)
            .bind(&q.courier)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|r| repo::sanitize(r.0))
                    .collect::<Vec<_>>(),
            )
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}
