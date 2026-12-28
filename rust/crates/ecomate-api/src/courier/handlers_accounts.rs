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

/// Console account-count limit for one courier platform: the
/// per-platform key `courier_accounts_<courier>` when the console
/// set it, else the shared `courier_accounts_per_courier`;
/// absent = unlimited. Enforced per target courier in the create
/// handlers (guard MAX-per-courier usage would block a different
/// courier once any courier is at cap, so the route metadata
/// intentionally carries no requires_limit).
pub(super) fn courier_account_limit(
    ctx: &Option<Extension<TenantContext>>,
    courier: &str,
) -> Option<i64> {
    let record = ctx.as_ref().map(|Extension(c)| &c.record)?;
    record
        .limit(&format!("courier_accounts_{courier}"))
        .or_else(|| record.limit("courier_accounts_per_courier"))
}

pub(super) fn limit_reached(used: i64, limit: i64) -> ApiError {
    ApiError(HttpError::new(
        403,
        format!(
            "Plan limit reached for Courier accounts per courier ({used}/{limit}). Upgrade your plan to continue."
        ),
    ))
}

/// Decrypted credential fields of one account row: credentialsEnc
/// blob first, per-field *Enc columns override (Steadfast sets API
/// writes per-field only, so those are the newer values). Encrypted
/// material present but cipher missing/failing = honest 501,
/// never a partial/guessed credential set.
pub(super) fn decrypted_fields(
    s: &CourierState,
    row: &Value,
) -> Result<serde_json::Map<String, Value>, ApiError> {
    let mut fields = serde_json::Map::new();
    if let Some(blob) = row
        .get("credentialsEnc")
        .and_then(Value::as_str)
        .filter(|b| !b.is_empty())
    {
        let cipher = s
            .cipher
            .as_ref()
            .ok_or_else(|| ApiError::not_implemented("credential decrypt seam not wired"))?;
        let plain = cipher
            .decrypt(blob)
            .map_err(|_| ApiError::not_implemented("credential decrypt seam not wired"))?;
        if let Some(obj) = plain.as_object() {
            for (k, v) in obj {
                if v.as_str().is_some_and(|x| !x.is_empty()) {
                    fields.insert(k.clone(), v.clone());
                }
            }
        }
    }
    for (col, field) in [
        ("apiKeyEnc", "apiKey"),
        ("secretKeyEnc", "secretKey"),
        ("webhookSecretEnc", "webhookSecret"),
    ] {
        if let Some(blob) = row
            .get(col)
            .and_then(Value::as_str)
            .filter(|b| !b.is_empty())
        {
            let cipher = s
                .cipher
                .as_ref()
                .ok_or_else(|| ApiError::not_implemented("credential decrypt seam not wired"))?;
            let plain = cipher
                .decrypt_text(blob)
                .map_err(|_| ApiError::not_implemented("credential decrypt seam not wired"))?;
            if !plain.is_empty() {
                fields.insert(field.into(), json!(plain));
            }
        }
    }
    Ok(fields)
}

/// Account meta shape (credential field NAMES only, never values).
/// fieldsPresent/hasStoreShopId come from the decrypted blob; if
/// decryption is unavailable the per-field columns still name
/// their fields, and hasStoreShopId stays honestly false.
pub(super) fn account_meta(s: &CourierState, row: &Value) -> Value {
    let courier = row
        .get("courier")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let (fields, has_store_shop) = match decrypted_fields(s, row) {
        Ok(map) => {
            let has = repo::store_shop_field(courier).is_some_and(|f| {
                map.get(f)
                    .and_then(Value::as_str)
                    .is_some_and(|v| !v.is_empty())
            });
            (map.keys().cloned().collect::<Vec<_>>(), has)
        }
        Err(_) => {
            let fields = [
                ("apiKeyEnc", "apiKey"),
                ("secretKeyEnc", "secretKey"),
                ("webhookSecretEnc", "webhookSecret"),
            ]
            .into_iter()
            .filter(|(col, _)| {
                row.get(col)
                    .and_then(Value::as_str)
                    .is_some_and(|v| !v.is_empty())
            })
            .map(|(_, f)| f.to_string())
            .collect();
            (fields, false)
        }
    };
    json!({
        "id": row.get("id"),
        "courier": row.get("courier"),
        "label": row.get("label"),
        "enabled": row.get("enabled"),
        "mode": row.get("mode"),
        "isDefault": row.get("isDefault"),
        "fieldsPresent": fields,
        "hasStoreShopId": has_store_shop,
        "createdAt": row.get("createdAt"),
        "updatedAt": row.get("updatedAt"),
    })
}

/// Per-field *Enc values for the Steadfast-shaped fields present
/// (non-empty) in a credentials object, so generic account writes
/// never leave stale per-field keys overriding the blob.
pub(super) fn field_encs(
    s: &CourierState,
    credentials: &Value,
) -> Result<[Option<String>; 3], ApiError> {
    let mut out: [Option<String>; 3] = [None, None, None];
    for (slot, field) in out.iter_mut().zip(["apiKey", "secretKey", "webhookSecret"]) {
        if let Some(plain) = credentials
            .get(field)
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
        {
            let cipher = s
                .cipher
                .as_ref()
                .ok_or_else(|| ApiError::not_implemented("credential encrypt seam not wired"))?;
            *slot = Some(
                cipher
                    .encrypt_text(plain)
                    .map_err(|_| ApiError::not_implemented("credential encrypt seam not wired"))?,
            );
        }
    }
    Ok(out)
}

/// Required-field validation against a credentials object.
pub(super) fn validate_required(courier: &str, credentials: &Value) -> Result<(), ApiError> {
    let missing: Vec<&str> = repo::required_fields(courier)
        .iter()
        .filter(|f| {
            credentials
                .get(f)
                .and_then(Value::as_str)
                .is_none_or(|v| v.trim().is_empty())
        })
        .copied()
        .collect();
    if missing.is_empty() {
        Ok(())
    } else {
        Err(ApiError::bad(format!(
            "Missing required {courier} credential field(s): {}",
            missing.join(", ")
        )))
    }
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
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect::<Vec<_>>())
        })
    })
    .await?;
    Ok(Json(Value::Array(
        rows.iter().map(|r| account_meta(&s, r)).collect(),
    )))
}

/// POST accounts/{courier} — label + required credential fields;
/// first = default; multiple-accounts feature gate for the second
/// account, console per-courier count limit always enforced.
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
    let credentials = dto.credentials.clone().unwrap_or_else(|| json!({}));
    validate_required(&courier, &credentials)?;
    let Some(cipher) = s.cipher.as_ref() else {
        return Ok(not_yet().await.1);
    };
    let enc = Some(
        cipher
            .encrypt(&credentials)
            .map_err(|_| ApiError(HttpError::internal()))?,
    );
    let encs = field_encs(&s, &credentials)?;
    let t = tenant(&ctx)?;
    let entitled = multiple_entitled(&ctx);
    let limit = courier_account_limit(&ctx, &courier);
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
                     "apiKeyEnc", "secretKeyEnc", "webhookSecretEnc",
                     "createdAt", "updatedAt")
                   VALUES (gen_random_uuid(),$1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,now(),now())
                   RETURNING row_to_json("CourierCredentialSet")"#,
            )
            .bind(t)
            .bind(&courier)
            .bind(&label)
            .bind(dto.enabled != Some(false))
            .bind(dto.mode.as_deref().unwrap_or("production"))
            .bind(is_default)
            .bind(&enc)
            .bind(&encs[0])
            .bind(&encs[1])
            .bind(&encs[2])
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.0)
        })
    })
    .await?;
    Ok(Json(account_meta(&s, &row)))
}

/// PUT accounts/{id} — default-disable guard exact Node message.
/// Credential edits are a partial merge: fields staff typed
/// (non-empty) overwrite, blank/absent fields keep the stored
/// value; the merged blob is re-encrypted and per-field *Enc
/// columns are refreshed for any Steadfast-shaped field typed.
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
    let label = dto.label.clone().or(dto.name.clone());
    if label.as_ref().is_some_and(|v| v.trim().is_empty()) {
        return Err(ApiError::bad("Account name is required"));
    }
    let state = s.clone();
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
            // Partial merge inside the transaction: decrypt stored,
            // overlay typed non-empty fields, re-encrypt whole.
            let (enc, encs) = match &dto.credentials {
                Some(incoming) => {
                    let mut merged = decrypted_fields(&state, &existing)?;
                    if let Some(obj) = incoming.as_object() {
                        for (k, v) in obj {
                            if v.as_str().is_some_and(|x| !x.trim().is_empty()) {
                                merged.insert(k.clone(), v.clone());
                            }
                        }
                    }
                    let merged = Value::Object(merged);
                    validate_required(&courier, &merged)?;
                    let cipher = state
                        .cipher
                        .as_ref()
                        .ok_or_else(|| {
                            ApiError::not_implemented("credential encrypt seam not wired")
                        })?;
                    let enc = cipher
                        .encrypt(&merged)
                        .map_err(|_| ApiError(HttpError::internal()))?;
                    (Some(enc), field_encs(&state, incoming)?)
                }
                None => (None, [None, None, None]),
            };
            let row: (Value,) = sqlx::query_as(
                r#"UPDATE "CourierCredentialSet" SET
                     label=COALESCE($3,label), mode=COALESCE($4,mode),
                     enabled=COALESCE($5,enabled),
                     "credentialsEnc"=COALESCE($6,"credentialsEnc"),
                     "apiKeyEnc"=COALESCE($7,"apiKeyEnc"),
                     "secretKeyEnc"=COALESCE($8,"secretKeyEnc"),
                     "webhookSecretEnc"=COALESCE($9,"webhookSecretEnc"),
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
            .bind(&encs[0])
            .bind(&encs[1])
            .bind(&encs[2])
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.0)
        })
    })
    .await?;
    Ok(Json(account_meta(&s, &row)))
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
            Ok::<_, ApiError>(row.0)
        })
    })
    .await?;
    Ok(Json(account_meta(&s, &row)))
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

/// EcoMate Websites of the tenant from the registry record
/// (platform DB entity; tenant DB has no Website table). Deleted
/// websites are not assignable. (id, display name)
fn tenant_websites(ctx: &Option<Extension<TenantContext>>) -> Vec<(String, String)> {
    ctx.as_ref()
        .map(|Extension(c)| {
            c.record
                .websites
                .iter()
                .filter(|w| !w.status.eq_ignore_ascii_case("DELETED"))
                .map(|w| {
                    let name = w
                        .name
                        .clone()
                        .filter(|n| !n.trim().is_empty())
                        .or_else(|| w.main_host.clone())
                        .unwrap_or_else(|| w.slug.clone());
                    (w.id.clone(), name)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn valid_kind(kind: &str) -> bool {
    [
        "website",
        "landing",
        "woocommerce",
        "shopify",
        "custom",
        "showroom",
        "call_center",
        "messaging",
    ]
    .contains(&kind)
}

/// Canonical channel name if the channel exists, else None.
/// website = EcoMate Website (registry), landing = LandingPage,
/// woocommerce/shopify/custom = connected Store of that kind,
/// showroom = Warehouse type showroom, messaging/call_center =
/// SalesChannelEntity.
async fn channel_name_if_exists(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    kind: &str,
    channel_ref: &str,
    websites: &[(String, String)],
) -> Result<Option<String>, ApiError> {
    match kind {
        "website" => Ok(websites
            .iter()
            .find(|(id, _)| id == channel_ref)
            .map(|(_, name)| name.clone())),
        "showroom" => {
            let row: Option<(String,)> = sqlx::query_as(
                r#"SELECT name FROM "Warehouse"
                   WHERE tenant_id=$1::uuid AND id::text=$2
                     AND type::text='showroom' LIMIT 1"#,
            )
            .bind(t)
            .bind(channel_ref)
            .fetch_optional(conn)
            .await
            .map_err(repo::db_err)?;
            Ok(row.map(|r| r.0))
        }
        "landing" => {
            let row: Option<(String,)> = sqlx::query_as(
                r#"SELECT title FROM "LandingPage"
                   WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(channel_ref)
            .fetch_optional(conn)
            .await
            .map_err(repo::db_err)?;
            Ok(row.map(|r| r.0))
        }
        "woocommerce" | "shopify" | "custom" => {
            let row: Option<(String,)> = sqlx::query_as(
                r#"SELECT name FROM "Store"
                   WHERE tenant_id=$1::uuid AND id::text=$2
                     AND lower(kind::text)=$3 LIMIT 1"#,
            )
            .bind(t)
            .bind(channel_ref)
            .bind(kind)
            .fetch_optional(conn)
            .await
            .map_err(repo::db_err)?;
            Ok(row.map(|r| r.0))
        }
        "messaging" | "call_center" => {
            let channel = if kind == "messaging" {
                "MESSAGING"
            } else {
                "PHONE_CALL"
            };
            let row: Option<(String,)> = sqlx::query_as(
                r#"SELECT name FROM "SalesChannelEntity"
                   WHERE tenant_id=$1::uuid AND id=$2 AND channel=$3
                   LIMIT 1"#,
            )
            .bind(t)
            .bind(channel_ref)
            .bind(channel)
            .fetch_optional(conn)
            .await
            .map_err(repo::db_err)?;
            Ok(row.map(|r| r.0))
        }
        _ => Ok(None),
    }
}

/// Assignment integrity: account exists, belongs to the same
/// courier, is enabled; channel exists; Steadfast never carries a
/// separate Store/Shop ID. Returns the canonical channel name
/// (stored, so order channelEntity name matching stays truthful).
#[allow(clippy::too_many_arguments)]
async fn validate_assignment(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    courier: &str,
    account_id: Uuid,
    kind: &str,
    channel_ref: &str,
    separate: &Option<String>,
    websites: &[(String, String)],
) -> Result<String, ApiError> {
    if courier == "steadfast" && separate.is_some() {
        return Err(ApiError::bad(
            "Steadfast has no Store/Shop ID — separateStoreShopId must be null",
        ));
    }
    let account = account_row(conn, t, account_id).await?;
    if account.get("courier").and_then(Value::as_str) != Some(courier) {
        return Err(ApiError::bad(format!(
            "Account does not belong to courier {courier}"
        )));
    }
    if account.get("enabled").and_then(Value::as_bool) == Some(false) {
        return Err(ApiError::bad(format!(
            "Account '{}' is disabled — enable it before assigning channels.",
            account
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or_default()
        )));
    }
    channel_name_if_exists(conn, t, kind, channel_ref, websites)
        .await?
        .ok_or_else(|| ApiError::bad("Channel not found"))
}

/// Existing assignment for (courier, kind, ref), optionally
/// excluding one row (update self-check).
async fn existing_assignment(
    conn: &mut sqlx::PgConnection,
    t: Uuid,
    courier: &str,
    kind: &str,
    channel_ref: &str,
    exclude: Option<Uuid>,
) -> Result<Option<Value>, ApiError> {
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT row_to_json(a) FROM "CourierChannelAssignment" a
           WHERE a.tenant_id=$1::uuid AND a.courier=$2
             AND a."channelKind"=$3 AND a."channelRefId"=$4
             AND ($5::uuid IS NULL OR a.id<>$5)
           LIMIT 1"#,
    )
    .bind(t)
    .bind(courier)
    .bind(kind)
    .bind(channel_ref)
    .bind(exclude)
    .fetch_optional(conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row.map(|r| r.0))
}

fn conflict(courier: &str) -> ApiError {
    ApiError(HttpError::new(
        409,
        format!(
            "This channel is already assigned to another {courier} account. Send replace:true to move it."
        ),
    ))
}

fn clean_separate(v: &Option<Option<String>>) -> Option<String> {
    v.clone()
        .flatten()
        .map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty())
}

/// POST channel-assignments — one channel -> one account per
/// courier. Without replace:true an existing assignment for the
/// channel is a 409, never a silent duplicate.
pub async fn create_assignment(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Json(dto): Json<AssignmentDto>,
) -> HandlerResult {
    let courier = dto.courier.clone().unwrap_or_default();
    assert_courier(&courier)?;
    let account_id = uuid(dto.account_id.as_deref().unwrap_or_default())?;
    let channel_kind = dto.channel_kind.clone().unwrap_or_default();
    if !valid_kind(&channel_kind) {
        return Err(ApiError::bad("Invalid channel kind"));
    }
    let channel_ref = dto.channel_ref_id.clone().unwrap_or_default();
    if channel_ref.trim().is_empty() {
        return Err(ApiError::bad("channelRefId is required"));
    }
    if !multiple_entitled(&ctx) {
        return Err(multiple_denied());
    }
    let separate = clean_separate(&dto.separate_store_shop_id);
    let websites = tenant_websites(&ctx);
    let t = tenant(&ctx)?;
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let channel_name = validate_assignment(
                conn,
                t,
                &courier,
                account_id,
                &channel_kind,
                &channel_ref,
                &separate,
                &websites,
            )
            .await?;
            let existing =
                existing_assignment(conn, t, &courier, &channel_kind, &channel_ref, None).await?;
            if existing.is_some() {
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
                } else {
                    return Err(conflict(&courier));
                }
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
            .bind(&channel_name)
            .bind(&separate)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(repo::sanitize(row.0))
        })
    })
    .await?;
    Ok(Json(row))
}

/// PUT channel-assignments/{id} — merged validation same as
/// create; separateStoreShopId absent = keep, explicit null =
/// clear back to the account default.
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
    let websites = tenant_websites(&ctx);
    let row = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let current: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(a) FROM "CourierChannelAssignment" a
                   WHERE a.tenant_id=$1::uuid AND a.id=$2"#,
            )
            .bind(t)
            .bind(id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let current = current
                .map(|r| r.0)
                .ok_or_else(|| ApiError::not_found("Channel assignment not found"))?;
            let courier = dto
                .courier
                .clone()
                .or_else(|| {
                    current
                        .get("courier")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_default();
            assert_courier(&courier)?;
            let account_id = match &dto.account_id {
                Some(v) => uuid(v)?,
                None => current
                    .get("accountId")
                    .and_then(Value::as_str)
                    .and_then(|v| v.parse::<Uuid>().ok())
                    .ok_or_else(|| ApiError::bad("accountId is required"))?,
            };
            let channel_kind = dto
                .channel_kind
                .clone()
                .or_else(|| {
                    current
                        .get("channelKind")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_default();
            if !valid_kind(&channel_kind) {
                return Err(ApiError::bad("Invalid channel kind"));
            }
            let channel_ref = dto
                .channel_ref_id
                .clone()
                .or_else(|| {
                    current
                        .get("channelRefId")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_default();
            if channel_ref.trim().is_empty() {
                return Err(ApiError::bad("channelRefId is required"));
            }
            let separate = match &dto.separate_store_shop_id {
                // Absent: keep stored. Explicit null: clear.
                None => current
                    .get("separateStoreShopId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .filter(|v| !v.is_empty()),
                Some(_) => clean_separate(&dto.separate_store_shop_id),
            };
            let channel_name = validate_assignment(
                conn,
                t,
                &courier,
                account_id,
                &channel_kind,
                &channel_ref,
                &separate,
                &websites,
            )
            .await?;
            if existing_assignment(conn, t, &courier, &channel_kind, &channel_ref, Some(id))
                .await?
                .is_some()
            {
                if dto.replace == Some(true) {
                    sqlx::query(
                        r#"DELETE FROM "CourierChannelAssignment"
                           WHERE tenant_id=$1::uuid AND courier=$2
                             AND "channelKind"=$3 AND "channelRefId"=$4
                             AND id<>$5"#,
                    )
                    .bind(t)
                    .bind(&courier)
                    .bind(&channel_kind)
                    .bind(&channel_ref)
                    .bind(id)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                } else {
                    return Err(conflict(&courier));
                }
            }
            let row: (Value,) = sqlx::query_as(
                r#"UPDATE "CourierChannelAssignment" SET
                     courier=$3, "accountId"=$4, "channelKind"=$5,
                     "channelRefId"=$6, "channelName"=$7,
                     "separateStoreShopId"=$8, "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2
                   RETURNING row_to_json("CourierChannelAssignment")"#,
            )
            .bind(t)
            .bind(id)
            .bind(&courier)
            .bind(account_id)
            .bind(&channel_kind)
            .bind(&channel_ref)
            .bind(&channel_name)
            .bind(&separate)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(repo::sanitize(row.0))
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

/// GET channel-options?courier= — every assignable channel in
/// courier kind vocabulary: EcoMate Websites (registry), landing
/// pages, connected stores (WooCommerce/Shopify/Custom),
/// showrooms (Warehouse), messaging pages + call centers
/// (SalesChannelEntity), each with its current assignment for
/// the requested courier.
pub async fn channel_options(
    State(s): State<CourierState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    if let Some(c) = &q.courier {
        assert_courier(c)?;
    }
    let websites = tenant_websites(&ctx);
    let t = tenant(&ctx)?;
    let courier = q.courier.clone();
    let rows = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let showrooms: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id', w.id::text, 'name', w.name)
                   FROM "Warehouse" w
                   WHERE w.tenant_id=$1::uuid AND w.type::text='showroom'
                   ORDER BY w.name ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let landing: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id', id, 'name', title)
                   FROM "LandingPage" WHERE tenant_id=$1::uuid
                   ORDER BY "createdAt" DESC LIMIT 200"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let stores: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object(
                     'id', id::text, 'name', name,
                     'kind', lower(kind::text))
                   FROM "Store" WHERE tenant_id=$1::uuid
                     AND kind::text <> 'NATIVE'
                   ORDER BY "createdAt" DESC LIMIT 200"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let entities: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object('id', e.id, 'name', e.name,
                        'channel', e.channel)
                   FROM "SalesChannelEntity" e
                   WHERE e.tenant_id=$1::uuid
                     AND e.channel IN ('MESSAGING','PHONE_CALL')
                   ORDER BY e.channel, e.name ASC"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            // Current assignments for this courier (all couriers
            // when unspecified: first row per channel wins).
            let assigned: Vec<(Value,)> = sqlx::query_as(
                r#"SELECT jsonb_build_object(
                        'channelKind', a."channelKind",
                        'channelRefId', a."channelRefId",
                        'assignmentId', a.id,
                        'assignedAccountId', a."accountId",
                        'assignedAccountName', acc.label)
                   FROM "CourierChannelAssignment" a
                   LEFT JOIN "CourierCredentialSet" acc
                     ON acc.tenant_id=a.tenant_id AND acc.id=a."accountId"
                   WHERE a.tenant_id=$1::uuid
                     AND ($2::text IS NULL OR a.courier=$2)"#,
            )
            .bind(t)
            .bind(&courier)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((
                showrooms.into_iter().map(|r| r.0).collect::<Vec<_>>(),
                entities.into_iter().map(|r| r.0).collect::<Vec<_>>(),
                assigned.into_iter().map(|r| r.0).collect::<Vec<_>>(),
                landing.into_iter().map(|r| r.0).collect::<Vec<_>>(),
                stores.into_iter().map(|r| r.0).collect::<Vec<_>>(),
            ))
        })
    })
    .await?;
    let (showrooms, entities, assigned, landing, stores) = rows;
    let lookup = |kind: &str, id: &str| {
        assigned.iter().find(|a| {
            a.get("channelKind").and_then(Value::as_str) == Some(kind)
                && a.get("channelRefId").and_then(Value::as_str) == Some(id)
        })
    };
    let mut options: Vec<Value> = Vec::new();
    let mut push = |kind: &str, id: &str, name: &str| {
        let a = lookup(kind, id);
        options.push(json!({
            "id": id,
            "kind": kind,
            "name": name,
            "assignmentId": a.and_then(|v| v.get("assignmentId").cloned()),
            "assignedAccountId": a.and_then(|v| v.get("assignedAccountId").cloned()),
            "assignedAccountName": a.and_then(|v| v.get("assignedAccountName").cloned()),
        }));
    };
    for (id, name) in &websites {
        push("website", id, name);
    }
    for l in &landing {
        push(
            "landing",
            l.get("id").and_then(Value::as_str).unwrap_or_default(),
            l.get("name").and_then(Value::as_str).unwrap_or_default(),
        );
    }
    for st in &stores {
        push(
            st.get("kind").and_then(Value::as_str).unwrap_or("custom"),
            st.get("id").and_then(Value::as_str).unwrap_or_default(),
            st.get("name").and_then(Value::as_str).unwrap_or_default(),
        );
    }
    for w in &showrooms {
        push(
            "showroom",
            w.get("id").and_then(Value::as_str).unwrap_or_default(),
            w.get("name").and_then(Value::as_str).unwrap_or_default(),
        );
    }
    for e in &entities {
        let kind = if e.get("channel").and_then(Value::as_str) == Some("PHONE_CALL") {
            "call_center"
        } else {
            "messaging"
        };
        push(
            kind,
            e.get("id").and_then(Value::as_str).unwrap_or_default(),
            e.get("name").and_then(Value::as_str).unwrap_or_default(),
        );
    }
    Ok(Json(Value::Array(options)))
}
