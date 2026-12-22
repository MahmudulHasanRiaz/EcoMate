//! Steadfast credential sets (Node steadfast-credential-sets.service).

use axum::Json;
use axum::extract::{Extension, State};
use ecomate_core::error::HttpError;
use ecomate_db::with_tenant;
use serde_json::{Value, json};

use super::dto::{ApiError, CredentialSetDto, HandlerResult};
use super::handlers::{CourierState, not_yet, ro, rw, tenant};
use super::handlers_accounts::account_meta;
use super::repo;
use crate::tenant_middleware::TenantContext;

/// Steadfast credential sets = accounts filtered courier=steadfast,
/// meta flags hasApiKey/hasSecret/hasWebhook (Node listSets shape).
pub async fn list_credential_sets(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(a) FROM "CourierCredentialSet" a
                   WHERE a.tenant_id=$1::uuid AND a.courier='steadfast'
                   ORDER BY a."createdAt" ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(
                rows.into_iter()
                    .map(|r| {
                        let v = &r.0;
                        let has = |k: &str| {
                            v.get(k)
                                .and_then(Value::as_str)
                                .is_some_and(|x| !x.is_empty())
                        };
                        json!({
                            "id": v.get("id"), "label": v.get("label"),
                            "isDefault": v.get("isDefault"),
                            "hasApiKey": has("apiKeyEnc") || has("credentialsEnc"),
                            "hasSecret": has("secretKeyEnc") || has("credentialsEnc"),
                            "hasWebhook": has("webhookSecretEnc"),
                            "createdAt": v.get("createdAt"),
                            "updatedAt": v.get("updatedAt"),
                        })
                    })
                    .collect::<Vec<_>>(),
            )
        })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// POST credential-sets — secret write via cipher seam.
pub async fn create_credential_set(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<CredentialSetDto>,
) -> HandlerResult {
    let label = dto
        .label
        .clone()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .ok_or_else(|| ApiError::bad("Label is required"))?;
    let Some(cipher) = &s.cipher else {
        return Ok(not_yet().await.1);
    };
    let enc = cipher
        .encrypt(&json!({"apiKey": dto.api_key, "secretKey": dto.secret_key,
                         "webhookSecret": dto.webhook_secret}))
        .map_err(|_| ApiError(HttpError::internal()))?;
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let count: (i64,) = sqlx::query_as(
                r#"SELECT count(*) FROM "CourierCredentialSet"
                   WHERE tenant_id=$1::uuid AND courier='steadfast'"#,
            )
            .bind(t)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let is_default = count.0 == 0 || dto.is_default == Some(true);
            if is_default && count.0 > 0 {
                sqlx::query(
                    r#"UPDATE "CourierCredentialSet" SET "isDefault"=false,
                         "updatedAt"=now()
                       WHERE tenant_id=$1::uuid AND courier='steadfast'"#,
                )
                .bind(t)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            let row: (Value,) = sqlx::query_as(
                r#"INSERT INTO "CourierCredentialSet" (id, tenant_id, courier,
                     label, enabled, mode, "isDefault", "credentialsEnc",
                     "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,'steadfast',$2,true,
                     'production',$3,$4,now(),now())
                   RETURNING row_to_json("CourierCredentialSet")"#,
            )
            .bind(t)
            .bind(&label)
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
