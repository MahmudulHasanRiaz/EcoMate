//! Courier accounts + channel assignments + Steadfast credential
//! sets (Node courier-accounts.service / steadfast-credential-sets).
//! Meta never carries secret values; secret writes need cipher seam.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::with_tenant;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{AccountDto, ApiError, AssignmentDto, HandlerResult, ListQuery};
use super::handlers::{CourierState, assert_courier, not_yet, ro, rw, tenant, uuid};
use super::repo;
use crate::tenant_middleware::TenantContext;

/// multiple_courier_accounts micro: first account per courier is
/// the admin_courier baseline; a second account, channel-routing
/// assignments and default-switching need the micro.
pub(super) fn multiple_entitled(ctx: &Option<Extension<TenantContext>>) -> bool {
    let held: std::collections::HashSet<String> = ctx
        .as_ref()
        .and_then(|Extension(c)| c.record.features.clone())
        .unwrap_or_default()
        .into_iter()
        .collect();
    crate::guard::can_use(&held, "multiple_courier_accounts")
}

pub(super) fn multiple_denied() -> ApiError {
    ApiError(HttpError::forbidden(
        "Feature \"multiple_courier_accounts\" is not included in your plan",
    ))
}

/// Account meta shape (fieldsPresent only, never values).
pub(super) fn account_meta(row: &Value) -> Value {
    let fields: Vec<&str> = [
        "credentialsEnc",
        "apiKeyEnc",
        "secretKeyEnc",
        "webhookSecretEnc",
    ]
    .into_iter()
    .filter(|f| {
        row.get(f)
            .and_then(Value::as_str)
            .is_some_and(|v| !v.is_empty())
    })
    .collect();
    json!({
        "id": row.get("id"),
        "courier": row.get("courier"),
        "label": row.get("label"),
        "enabled": row.get("enabled"),
        "mode": row.get("mode"),
        "isDefault": row.get("isDefault"),
        "fieldsPresent": fields,
        "hasStoreShopId": false,
        "createdAt": row.get("createdAt"),
        "updatedAt": row.get("updatedAt"),
    })
}

async fn account_row(conn: &mut sqlx::PgConnection, t: Uuid, id: Uuid) -> Result<Value, ApiError> {
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT row_to_json(a) FROM "CourierCredentialSet" a
           WHERE a.tenant_id=$1::uuid AND a.id=$2"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(conn)
    .await
    .map_err(repo::db_err)?;
    row.map(|r| r.0)
        .ok_or_else(|| ApiError::not_found("Courier account not found"))
}

/// GET /api/couriers/accounts?courier=
pub async fn list_accounts(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    if let Some(c) = &q.courier {
        assert_courier(c)?;
    }
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(a) FROM "CourierCredentialSet" a
                   WHERE a.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR a.courier=$2)
                   ORDER BY a.courier, a."createdAt" ASC"#,
            )
            .bind(t)
            .bind(&q.courier)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|r| account_meta(&r.0))
                    .collect::<Vec<_>>(),
            )
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// POST accounts/{courier} — label required; first = default;
/// credentials need cipher seam (feature/limit gate = named gap).
pub async fn create_account(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(courier): Path<String>,
    Json(dto): Json<AccountDto>,
) -> HandlerResult {
    assert_courier(&courier)?;
    let label = dto
        .label
        .clone()
        .or(dto.name.clone())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .ok_or_else(|| ApiError::bad("Account name is required"))?;
    let enc = match (&dto.credentials, &s.cipher) {
        (Some(c), Some(cipher)) => Some(
            cipher
                .encrypt(c)
                .map_err(|_| ApiError(HttpError::internal()))?,
        ),
        (Some(_), None) => return Ok(not_yet().await.1),
        _ => None,
    };
    let t = tenant(&ctx)?;
    let entitled = multiple_entitled(&ctx);
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let count: (i64,) = sqlx::query_as(
                r#"SELECT count(*) FROM "CourierCredentialSet"
                   WHERE tenant_id=$1::uuid AND courier=$2"#,
            )
            .bind(t)
            .bind(&courier)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if count.0 >= 1 && !entitled {
                return Err(multiple_denied());
            }
            let is_default = count.0 == 0 || dto.is_default == Some(true);
            if is_default && count.0 > 0 {
                sqlx::query(
                    r#"UPDATE "CourierCredentialSet" SET "isDefault"=false,
                         "updatedAt"=now()
                       WHERE tenant_id=$1::uuid AND courier=$2"#,
                )
                .bind(t)
                .bind(&courier)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            let row: (Value,) = sqlx::query_as(
                r#"INSERT INTO "CourierCredentialSet" (id, tenant_id, courier,
                     label, enabled, mode, "isDefault", "credentialsEnc",
                     "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,$4,$5,$6,$7,now(),now())
                   RETURNING row_to_json("CourierCredentialSet")"#,
            )
            .bind(t)
            .bind(&courier)
            .bind(&label)
            .bind(dto.enabled != Some(false))
            .bind(dto.mode.as_deref().unwrap_or("production"))
            .bind(is_default)
            .bind(&enc)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(account_meta(&row.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// PUT accounts/{id} — default-disable guard exact Node message.
pub async fn update_account(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<AccountDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    if dto.credentials.is_some() && s.cipher.is_none() {
        return Ok(not_yet().await.1);
    }
    let enc = match (&dto.credentials, &s.cipher) {
        (Some(c), Some(cipher)) => Some(
            cipher
                .encrypt(c)
                .map_err(|_| ApiError(HttpError::internal()))?,
        ),
        _ => None,
    };
    let label = dto.label.clone().or(dto.name.clone());
    if label.as_ref().is_some_and(|v| v.trim().is_empty()) {
        return Err(ApiError::bad("Account name is required"));
    }
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let existing = account_row(conn, t, id).await?;
            let courier = existing
                .get("courier")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if dto.enabled == Some(false)
                && existing.get("isDefault").and_then(Value::as_bool) == Some(true)
            {
                let count: (i64,) = sqlx::query_as(
                    r#"SELECT count(*) FROM "CourierCredentialSet"
                       WHERE tenant_id=$1::uuid AND courier=$2"#,
                )
                .bind(t)
                .bind(&courier)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if count.0 > 1 {
                    return Err(ApiError::bad(format!(
                        "Cannot disable the default {courier} account '{}' — make another account default first.",
                        existing.get("label").and_then(Value::as_str).unwrap_or_default()
                    )));
                }
            }
            if dto.enabled == Some(true) && !multiple_entitled(&ctx) {
                let others: (i64,) = sqlx::query_as(
                    r#"SELECT count(*) FROM "CourierCredentialSet"
                       WHERE tenant_id=$1::uuid AND courier=$2 AND id<>$3
                         AND enabled=true"#,
                )
                .bind(t)
                .bind(&courier)
                .bind(id)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if others.0 >= 1 {
                    return Err(multiple_denied());
                }
            }
            let row: (Value,) = sqlx::query_as(
                r#"UPDATE "CourierCredentialSet" SET
                     label=COALESCE($3,label), mode=COALESCE($4,mode),
                     enabled=COALESCE($5,enabled),
                     "credentialsEnc"=COALESCE($6,"credentialsEnc"),
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2
                   RETURNING row_to_json("CourierCredentialSet")"#,
            )
            .bind(t)
            .bind(id)
            .bind(label.as_deref().map(str::trim))
            .bind(&dto.mode)
            .bind(dto.enabled)
            .bind(&enc)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(account_meta(&row.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// DELETE accounts/{id} — default/dispatch/assignment guards.
pub async fn delete_account(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let existing = account_row(conn, t, id).await?;
            let courier = existing
                .get("courier")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let counts: (i64, i64, i64) = sqlx::query_as(
                r#"SELECT
                  (SELECT count(*) FROM "CourierCredentialSet"
                    WHERE tenant_id=$1::uuid AND courier=$2),
                  (SELECT count(*) FROM "Dispatch"
                    WHERE tenant_id=$1::uuid AND "credentialSetId"=$3),
                  (SELECT count(*) FROM "CourierChannelAssignment"
                    WHERE tenant_id=$1::uuid AND "accountId"=$3)"#,
            )
            .bind(t)
            .bind(&courier)
            .bind(id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if existing.get("isDefault").and_then(Value::as_bool) == Some(true)
                && counts.0 > 1
            {
                return Err(ApiError::bad(format!(
                    "Cannot delete the default {courier} account '{}' — make another account default first.",
                    existing.get("label").and_then(Value::as_str).unwrap_or_default()
                )));
            }
            if counts.1 > 0 {
                return Err(ApiError::bad(format!(
                    "Cannot delete this account: {} dispatch(es) were booked with it. Disable it instead.",
                    counts.1
                )));
            }
            if counts.2 > 0 {
                return Err(ApiError::bad(format!(
                    "Cannot delete this account: {} channel assignment(s) point to it. Reassign those channels first.",
                    counts.2
                )));
            }
            sqlx::query(
                r#"DELETE FROM "CourierCredentialSet"
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"deleted": true})))
}

/// POST accounts/{id}/make-default — enabled guard exact.
pub async fn make_default(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let existing = account_row(conn, t, id).await?;
            let courier = existing
                .get("courier")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if !multiple_entitled(&ctx) {
                let count: (i64,) = sqlx::query_as(
                    r#"SELECT count(*) FROM "CourierCredentialSet"
                       WHERE tenant_id=$1::uuid AND courier=$2"#,
                )
                .bind(t)
                .bind(&courier)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if count.0 > 1 {
                    return Err(multiple_denied());
                }
            }
            if existing.get("enabled").and_then(Value::as_bool) == Some(false) {
                return Err(ApiError::bad(format!(
                    "Enable '{}' before making it the default {courier} account.",
                    existing
                        .get("label")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                )));
            }
            sqlx::query(
                r#"UPDATE "CourierCredentialSet" SET "isDefault"=false,
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND courier=$2"#,
            )
            .bind(t)
            .bind(&courier)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let row: (Value,) = sqlx::query_as(
                r#"UPDATE "CourierCredentialSet" SET "isDefault"=true,
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2
                   RETURNING row_to_json("CourierCredentialSet")"#,
            )
            .bind(t)
            .bind(id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(account_meta(&row.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET channel-assignments?courier=
pub async fn list_assignments(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    if let Some(c) = &q.courier {
        assert_courier(c)?;
    }
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(a) FROM "CourierChannelAssignment" a
                   WHERE a.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR a.courier=$2)
                   ORDER BY a.courier, a."createdAt" ASC"#,
            )
            .bind(t)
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

/// POST channel-assignments — one channel -> one account per courier.
pub async fn create_assignment(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<AssignmentDto>,
) -> HandlerResult {
    let courier = dto.courier.clone().unwrap_or_default();
    assert_courier(&courier)?;
    let account_id = uuid(dto.account_id.as_deref().unwrap_or_default())?;
    let channel_kind = dto.channel_kind.clone().unwrap_or_default();
    if !["website", "showroom", "call_center", "messaging"].contains(&channel_kind.as_str()) {
        return Err(ApiError::bad("Invalid channel kind"));
    }
    let channel_ref = dto.channel_ref_id.clone().unwrap_or_default();
    if channel_ref.trim().is_empty() {
        return Err(ApiError::bad("channelRefId is required"));
    }
    if !multiple_entitled(&ctx) {
        return Err(multiple_denied());
    }
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            account_row(conn, t, account_id).await?;
            if dto.replace == Some(true) {
                sqlx::query(
                    r#"DELETE FROM "CourierChannelAssignment"
                       WHERE tenant_id=$1::uuid AND courier=$2
                         AND "channelKind"=$3 AND "channelRefId"=$4"#,
                )
                .bind(t)
                .bind(&courier)
                .bind(&channel_kind)
                .bind(&channel_ref)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            let row: (Value,) = sqlx::query_as(
                r#"INSERT INTO "CourierChannelAssignment" (id, tenant_id,
                     courier, "accountId", "channelKind", "channelRefId",
                     "channelName", "separateStoreShopId",
                     "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,$4,$5,$6,$7,now(),now())
                   RETURNING row_to_json("CourierChannelAssignment")"#,
            )
            .bind(t)
            .bind(&courier)
            .bind(account_id)
            .bind(&channel_kind)
            .bind(&channel_ref)
            .bind(&dto.channel_name)
            .bind(&dto.separate_store_shop_id)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(repo::sanitize(row.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// PUT channel-assignments/{id}
pub async fn update_assignment(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<AssignmentDto>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    if !multiple_entitled(&ctx) {
        return Err(multiple_denied());
    }
    let id = uuid(&id)?;
    let account_id = dto.account_id.as_deref().map(uuid).transpose()?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                r#"UPDATE "CourierChannelAssignment" SET
                     "accountId"=COALESCE($3,"accountId"),
                     "channelName"=COALESCE($4,"channelName"),
                     "separateStoreShopId"=COALESCE($5,"separateStoreShopId"),
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2
                   RETURNING row_to_json("CourierChannelAssignment")"#,
            )
            .bind(t)
            .bind(id)
            .bind(account_id)
            .bind(&dto.channel_name)
            .bind(&dto.separate_store_shop_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            row.map(|r| repo::sanitize(r.0))
                .ok_or_else(|| ApiError::not_found("Channel assignment not found"))
        })
    })
    .await?;
    Ok(Json(row))
}

/// DELETE channel-assignments/{id}
pub async fn delete_assignment(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let n = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let r = sqlx::query(
                r#"DELETE FROM "CourierChannelAssignment"
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r.rows_affected())
        })
    })
    .await?;
    if n == 0 {
        return Err(ApiError::not_found("Channel assignment not found"));
    }
    Ok(Json(json!({"deleted": true})))
}

/// GET channel-options — sales channel entities for the picker.
pub async fn channel_options(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(e) FROM "SalesChannelEntity" e
                   WHERE e.tenant_id=$1::uuid ORDER BY e."createdAt" ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let _ = &q.courier;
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
