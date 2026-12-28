//! Steadfast credential sets (Node steadfast-credential-sets.service).

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::with_tenant;
use serde_json::{Value, json};

use super::dto::{ApiError, CredentialSetDto, HandlerResult};
use super::handlers::{CourierState, not_yet, ro, rw, tenant};
use super::handlers_accounts::{
    account_meta, courier_account_limit, limit_reached, multiple_denied, multiple_entitled,
};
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
    // Node per-field *Enc columns alongside the blob (reveal/booking
    // read column-first; blob-only left hasWebhook false). Empty =
    // absent. encrypt_text unwired = honest 501, never blob-only fake.
    let field_enc = |v: &Option<String>| -> Result<Option<String>, ApiError> {
        match v.as_deref().filter(|x| !x.is_empty()) {
            Some(plain) => cipher
                .encrypt_text(plain)
                .map(Some)
                .map_err(|_| ApiError::not_implemented("credential encrypt seam not wired")),
            None => Ok(None),
        }
    };
    let (api_enc, secret_enc, webhook_enc) = (
        field_enc(&dto.api_key)?,
        field_enc(&dto.secret_key)?,
        field_enc(&dto.webhook_secret)?,
    );
    let t = tenant(&ctx)?;
    let entitled = multiple_entitled(&ctx);
    let limit = courier_account_limit(&ctx, "steadfast");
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
            if count.0 >= 1 && !entitled {
                return Err(multiple_denied());
            }
            if let Some(limit) = limit
                && count.0 >= limit
            {
                return Err(limit_reached(count.0, limit));
            }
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
                     "apiKeyEnc", "secretKeyEnc", "webhookSecretEnc",
                     "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,'steadfast',$2,true,
                     'production',$3,$4,$5,$6,$7,now(),now())
                   RETURNING row_to_json("CourierCredentialSet")"#,
            )
            .bind(t)
            .bind(&label)
            .bind(is_default)
            .bind(&enc)
            .bind(&api_enc)
            .bind(&secret_enc)
            .bind(&webhook_enc)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.0)
        })
    })
    .await?;
    Ok(Json(account_meta(&s, &row)))
}

/// Node toMeta: flags only, never values (no updatedAt).
fn set_meta(v: &Value) -> Value {
    let has = |k: &str| {
        v.get(k)
            .and_then(Value::as_str)
            .is_some_and(|x| !x.is_empty())
    };
    json!({
        "id": v.get("id"), "label": v.get("label"),
        "isDefault": v.get("isDefault").and_then(Value::as_bool).unwrap_or(false),
        "hasApiKey": has("apiKeyEnc") || has("credentialsEnc"),
        "hasSecret": has("secretKeyEnc") || has("credentialsEnc"),
        "hasWebhook": has("webhookSecretEnc"),
        "createdAt": v.get("createdAt"),
    })
}

/// Node rowById: tenant-scoped, no courier filter. Non-uuid id is
/// simply not found (Node findFirst by string id).
async fn set_row(
    conn: &mut sqlx::PgConnection,
    t: uuid::Uuid,
    id: &str,
    not_found: &str,
) -> Result<Value, ApiError> {
    let Ok(id) = id.parse::<uuid::Uuid>() else {
        return Err(ApiError::not_found(not_found.to_string()));
    };
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT row_to_json(a) FROM "CourierCredentialSet" a
           WHERE a.tenant_id=$1::uuid AND a.id=$2"#,
    )
    .bind(t)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    row.map(|r| r.0)
        .ok_or_else(|| ApiError::not_found(not_found.to_string()))
}

/// PUT credential-sets/{id} — label + secret fields. Present
/// non-"" apiKey/secretKey/webhookSecret write per-field *Enc
/// columns via cipher encrypt_text (Node EncryptionService.
/// encrypt(text)); ""/absent = keep. Cipher absent or encrypt_text
/// unwired/failing = conditional 501 after 404/400 checks, never
/// plaintext and never a blob-only write leaving stale per-field
/// keys winning in booking/reveal. Secrets never logged/returned.
pub async fn update_credential_set(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<Value>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    // Empty label validated in-tx after row read (404-before-400,
    // Node prepare() order).
    let label = dto
        .get("label")
        .map(|v| v.as_str().unwrap_or_default().trim().to_string());
    let secrets: [Option<String>; 3] = ["apiKey", "secretKey", "webhookSecret"]
        .map(|k| dto.get(k).and_then(Value::as_str).map(str::to_string));
    let secret_leg = ["apiKey", "secretKey", "webhookSecret"]
        .iter()
        .any(|k| matches!(dto.get(k), Some(v) if v.as_str() != Some("")));
    let cipher = s.cipher.clone();
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            set_row(conn, t, &id, "Credential set not found").await?;
            if label.as_ref().is_some_and(|l| l.is_empty()) {
                return Err(ApiError::bad("Set label is required"));
            }
            let mut enc: [Option<String>; 3] = [None, None, None];
            if secret_leg {
                let cipher = cipher.as_ref().ok_or_else(|| {
                    ApiError::not_implemented("credential encrypt seam not wired")
                })?;
                for (slot, plain) in enc.iter_mut().zip(&secrets) {
                    if let Some(plain) = plain.as_deref().filter(|v| !v.is_empty()) {
                        *slot = Some(cipher.encrypt_text(plain).map_err(|_| {
                            ApiError::not_implemented("credential encrypt seam not wired")
                        })?);
                    }
                }
                // Non-string secret value: DTO-invalid, never guess.
                if secrets
                    .iter()
                    .all(|v| v.as_deref().is_none_or(str::is_empty))
                {
                    return Err(ApiError::bad("Validation failed"));
                }
            }
            let Ok(uid) = id.parse::<uuid::Uuid>() else {
                return Err(ApiError::not_found("Credential set not found"));
            };
            let row: (Value,) = sqlx::query_as(
                r#"UPDATE "CourierCredentialSet" SET
                     label=COALESCE($3,label),
                     "apiKeyEnc"=COALESCE($4,"apiKeyEnc"),
                     "secretKeyEnc"=COALESCE($5,"secretKeyEnc"),
                     "webhookSecretEnc"=COALESCE($6,"webhookSecretEnc"),
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2
                   RETURNING row_to_json("CourierCredentialSet")"#,
            )
            .bind(t)
            .bind(uid)
            .bind(label.as_deref())
            .bind(&enc[0])
            .bind(&enc[1])
            .bind(&enc[2])
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(set_meta(&row.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// DELETE credential-sets/{id} — Node guard order/messages exact:
/// dispatch refs first, then default (no assignment guard here,
/// unlike accounts delete).
pub async fn delete_credential_set(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let existing = set_row(conn, t, &id, "Credential set not found").await?;
            let courier = existing
                .get("courier")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let uid = id
                .parse::<uuid::Uuid>()
                .map_err(|_| ApiError::not_found("Credential set not found"))?;
            let counts: (i64, i64) = sqlx::query_as(
                r#"SELECT
                  (SELECT count(*) FROM "CourierCredentialSet"
                    WHERE tenant_id=$1::uuid AND courier=$2),
                  (SELECT count(*) FROM "Dispatch"
                    WHERE tenant_id=$1::uuid AND "credentialSetId"=$3)"#,
            )
            .bind(t)
            .bind(&courier)
            .bind(uid)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if counts.1 > 0 {
                return Err(ApiError::bad(format!(
                    "Cannot delete this account: {} dispatch(es) were booked with it.",
                    counts.1
                )));
            }
            if existing.get("isDefault").and_then(Value::as_bool) == Some(true) && counts.0 > 1 {
                return Err(ApiError::bad(format!(
                    "Cannot delete the default Steadfast account '{}' — make another account default first.",
                    existing.get("label").and_then(Value::as_str).unwrap_or_default()
                )));
            }
            sqlx::query(
                r#"DELETE FROM "CourierCredentialSet"
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(uid)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    Ok(Json(json!({"deleted": true})))
}

/// POST credential-sets/{id}/make-default — Node setDefault: no
/// enabled guard (accounts make-default has one; sets do not).
pub async fn make_default_credential_set(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let existing = set_row(conn, t, &id, "Credential set not found").await?;
            let courier = existing
                .get("courier")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let uid = id
                .parse::<uuid::Uuid>()
                .map_err(|_| ApiError::not_found("Credential set not found"))?;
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
            sqlx::query(
                r#"UPDATE "CourierCredentialSet" SET "isDefault"=false,
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND courier=$2 AND id<>$3"#,
            )
            .bind(t)
            .bind(&courier)
            .bind(uid)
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
            .bind(uid)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(set_meta(&row.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// GET credential-sets/{id}/reveal — decrypted keys for ONE set.
/// Only via cipher seam (per-field decrypt_text, else blob
/// decrypt for Rust-created rows); enc present + cipher absent/
/// failing = conditional 501, never plaintext guess. Audit row
/// (no secret material, actor unknown to this lane) must land
/// BEFORE values leave; audit failure fails closed. Node has no
/// audit leg — added per wave-23 rule, named in coverage doc.
pub async fn reveal_credential_set(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let t = tenant(&ctx)?;
    let not_found = format!("Credential set {id} not found");
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let row = set_row(conn, t, &id, &not_found).await?;
            sqlx::query(
                r#"INSERT INTO "AuditLog"
                     (tenant_id, id, action, "entityType", "entityId",
                      metadata, "createdAt")
                   VALUES ($1::uuid, gen_random_uuid()::text,
                     'courier.credential_set.reveal',
                     'CourierCredentialSet', $2, $3::jsonb, now())"#,
            )
            .bind(t)
            .bind(&id)
            .bind(json!({"courier": row.get("courier"), "label": row.get("label")}).to_string())
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row)
        })
    })
    .await?;
    let enc = |k: &str| {
        row.get(k)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    let (api_enc, secret_enc, webhook_enc, blob) = (
        enc("apiKeyEnc"),
        enc("secretKeyEnc"),
        enc("webhookSecretEnc"),
        enc("credentialsEnc"),
    );
    if api_enc.is_none() && secret_enc.is_none() && webhook_enc.is_none() && blob.is_none() {
        return Ok(Json(
            json!({"apiKey": "", "secretKey": "", "webhookSecret": ""}),
        ));
    }
    let cipher = s
        .cipher
        .as_ref()
        .ok_or_else(|| ApiError::not_implemented("credential decrypt seam not wired"))?;
    let seam_err = || ApiError::not_implemented("credential decrypt seam not wired");
    let bag = match &blob {
        Some(b) => cipher.decrypt(b).map_err(|_| seam_err())?,
        None => json!({}),
    };
    let pick = |field_enc: &Option<String>, key: &str| -> Result<String, ApiError> {
        match field_enc {
            Some(e) => cipher.decrypt_text(e).map_err(|_| seam_err()),
            None => Ok(bag
                .get(key)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string()),
        }
    };
    Ok(Json(json!({
        "apiKey": pick(&api_enc, "apiKey")?,
        "secretKey": pick(&secret_enc, "secretKey")?,
        "webhookSecret": pick(&webhook_enc, "webhookSecret")?,
    })))
}
