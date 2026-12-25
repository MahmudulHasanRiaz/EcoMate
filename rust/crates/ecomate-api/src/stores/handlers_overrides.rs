//! Override keep/reset (Node product-sync applyOverride): keep =
//! SQL rebase + audit; reset pushes EcoMate field values via
//! integrations StoreProvider::upsert_product (wave 25), then
//! rebases field state to the EcoMate hash + audit. CUSTOM via
//! the bridge adapter. Secrets via cipher seam
//! only (load_store_secrets), never logged/returned.

use axum::Json;
use axum::extract::{Path, State};
use ecomate_db::with_tenant;
use ecomate_integrations::webhook::sha256_hex;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, ro, rw, tenant, uuid};
use super::handlers_ops::{Ctx, gate};
use super::handlers_provider::load_store_secrets;
use super::repo;

// ── Overrides keep/reset (Node applyOverride) ───────────────────

fn canonical(v: &Value) -> String {
    match v {
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort();
            let inner: Vec<String> = keys
                .iter()
                .map(|k| format!("{:?}:{}", k, canonical(&o[*k])))
                .collect();
            format!("{{{}}}", inner.join(","))
        }
        Value::Array(a) => format!(
            "[{}]",
            a.iter().map(canonical).collect::<Vec<_>>().join(",")
        ),
        other => other.to_string(),
    }
}
/// Node hashFieldValue: sha256 of stable rendering (canonical JSON
/// here; eco field source is the Product row column of same name —
/// readEcoMateFields mapping divergence named in coverage).
fn hash_field(v: &Value) -> String {
    sha256_hex(&[canonical(v).as_bytes()])
}

/// (store, product, mapping externalId) after Node validation.
async fn override_context(
    s: &StoresState,
    t: Uuid,
    store_id: &str,
    product_id: &str,
) -> Result<(Value, Value, Option<String>), ApiError> {
    let store_uuid = uuid(store_id)?;
    let (sid, pid) = (store_id.to_string(), product_id.to_string());
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let store = repo::require_store(conn, t, store_uuid).await?;
            let product: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(p) FROM "Product" p
                   WHERE p.tenant_id=$1::uuid AND p.id::text=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&pid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some(product) = product else {
                return Err(ApiError::not_found("Product not found"));
            };
            let mapping: Option<(Option<String>,)> = sqlx::query_as(
                r#"SELECT "externalId" FROM "StoreProductMapping"
                   WHERE tenant_id=$1::uuid AND "storeId"=$2
                     AND "productId"=$3 LIMIT 1"#,
            )
            .bind(t)
            .bind(&sid)
            .bind(&pid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some(mapping) = mapping else {
                return Err(ApiError::not_found("Product is not mapped to this store"));
            };
            Ok::<_, ApiError>((
                store,
                repo::sanitize(product.0),
                mapping.0.filter(|v| !v.trim().is_empty()),
            ))
        })
    })
    .await
}

#[allow(clippy::too_many_arguments)]
async fn audit_override(
    s: &StoresState,
    t: Uuid,
    store_id: &str,
    product_id: &str,
    field: &str,
    action: &str,
    prev_external: Option<&str>,
    prev_baseline: Option<&str>,
) -> Result<(), ApiError> {
    let reason = format!(
        "override:{action} actor=unknown prevExternal={} prevBaseline={}",
        prev_external.unwrap_or("null"),
        prev_baseline.unwrap_or("null")
    );
    let (sid, pid, fld) = (
        store_id.to_string(),
        product_id.to_string(),
        field.to_string(),
    );
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let run_id = Uuid::new_v4().to_string();
            sqlx::query(
                r#"INSERT INTO "SyncRun" (tenant_id, id, scope, status,
                     "triggerType", "storeId", "correlationId",
                     "startedAt", "finishedAt", "createdAt")
                   VALUES ($1::uuid,$2,'PRODUCT','SUCCESS','MANUAL',$3,$4,
                     now(),now(),now())"#,
            )
            .bind(t)
            .bind(&run_id)
            .bind(&sid)
            .bind(Uuid::new_v4().to_string())
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            sqlx::query(
                r#"INSERT INTO "SyncRunItem" (tenant_id, id, "runId",
                     "storeId", "productId", "objectType", status, reason,
                     field, "auditLevel", "createdAt", "updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,'PRODUCT','SUCCESS',$6,$7,
                     'F',now(),now())"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&run_id)
            .bind(&sid)
            .bind(&pid)
            .bind(&reason)
            .bind(&fld)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await
}

fn fields_of(body: &Value) -> Result<Vec<String>, ApiError> {
    let fields: Vec<String> = body
        .get("fields")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if fields.is_empty() {
        return Err(ApiError::bad("fields should not be empty"));
    }
    Ok(fields)
}

/// POST overrides/keep {fields} — rebase baseline to external hash
/// (pure SQL; external read best-effort in Node, stored hash used).
pub(crate) async fn overrides_keep(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path((id, product_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    let fields = fields_of(&body)?;
    let (_store, product, _ext) = override_context(&s, t, &id, &product_id).await?;
    let mut results = Vec::new();
    for field in &fields {
        let (sid, pid, fld) = (id.clone(), product_id.clone(), field.clone());
        let state = with_tenant(&s.db, t, ro(), |conn| {
            Box::pin(async move {
                let row: Option<(Value,)> = sqlx::query_as(
                    r#"SELECT row_to_json(f) FROM "ProductStoreFieldState" f
                       WHERE f.tenant_id=$1::uuid AND f."storeId"=$2
                         AND f."productId"=$3 AND f.field=$4 LIMIT 1"#,
                )
                .bind(t)
                .bind(&sid)
                .bind(&pid)
                .bind(&fld)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(row.map(|r| repo::sanitize(r.0)))
            })
        })
        .await?;
        let prev_baseline = state
            .as_ref()
            .and_then(|st| st.get("baselineHash"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let prev_external = state
            .as_ref()
            .and_then(|st| st.get("externalHash"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let eco_hash = hash_field(product.get(field).unwrap_or(&Value::Null));
        let ext_hash = prev_external.clone().unwrap_or_else(|| eco_hash.clone());
        let external_value = state
            .as_ref()
            .and_then(|st| st.get("externalValue").cloned())
            .unwrap_or(Value::Null);
        let (sid, pid, fld, ext, eco) = (
            id.clone(),
            product_id.clone(),
            field.clone(),
            ext_hash,
            eco_hash,
        );
        with_tenant(&s.db, t, rw(), |conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"INSERT INTO "ProductStoreFieldState" (tenant_id, id,
                         "storeId", "productId", field, ownership,
                         "baselineHash", "externalHash", "externalValue",
                         "ecoMateHashAtRebase", evidence,
                         "createdAt", "updatedAt")
                       VALUES ($1::uuid,$2,$3,$4,$5,'EXTERNAL',$6,$6,$7,$8,
                         'INFERRED',now(),now())
                       ON CONFLICT (tenant_id, "storeId", "productId", field)
                       DO UPDATE SET ownership='EXTERNAL',
                         "baselineHash"=EXCLUDED."baselineHash",
                         "externalHash"=EXCLUDED."externalHash",
                         "ecoMateHashAtRebase"=EXCLUDED."ecoMateHashAtRebase",
                         evidence='INFERRED', "updatedAt"=now()"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&sid)
                .bind(&pid)
                .bind(&fld)
                .bind(&ext)
                .bind(&external_value)
                .bind(&eco)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(())
            })
        })
        .await?;
        audit_override(
            &s,
            t,
            &id,
            &product_id,
            field,
            "keep",
            prev_external.as_deref(),
            prev_baseline.as_deref(),
        )
        .await?;
        results.push(json!({"field": field, "ok": true}));
    }
    Ok(Json(json!({"storeId": id, "productId": product_id,
        "mode": "keep", "actor": Value::Null, "results": results})))
}

/// Canonical fields upsert_product can push (store_write builders).
const PUSHABLE: [&str; 15] = [
    "name",
    "title",
    "description",
    "shortDescription",
    "sku",
    "slug",
    "price",
    "regularPrice",
    "salePrice",
    "effectivePrice",
    "basePrice",
    "stock",
    "stockQuantity",
    "status",
    "isActive",
];

/// Shared reset leg: push EcoMate values for `fields` in ONE
/// upsert_product call, then per-field rebase (baseline=external=
/// EcoMate hash, ownership ECOMATE — vocabulary divergence named
/// in coverage) + audit. Unpushable/absent fields report
/// ok:false and are never faked; provider error aborts before any
/// state change. Mapping externalId refreshed when create returns
/// a new one.
async fn reset_fields(
    s: &StoresState,
    t: Uuid,
    id: &str,
    product_id: &str,
    fields: &[String],
) -> Result<Value, ApiError> {
    let (store, product, external_id) = override_context(s, t, id, product_id).await?;
    let kind = store.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind != "SHOPIFY" && kind != "WOOCOMMERCE" && kind != "CUSTOM" {
        return Err(ApiError::bad(format!("Unknown store kind: {kind}")));
    }
    let mut push = serde_json::Map::new();
    let mut results: Vec<Value> = Vec::new();
    for field in fields {
        match product.get(field) {
            Some(v) if PUSHABLE.contains(&field.as_str()) && !v.is_null() => {
                push.insert(field.clone(), v.clone());
            }
            _ => results.push(json!({"field": field, "ok": false,
                "error": "field not pushable to provider"})),
        }
    }
    if !push.is_empty() {
        let store_uuid = uuid(id)?;
        let (_store, secrets) = load_store_secrets(s, t, store_uuid, None).await?;
        let settings = store.get("settings").cloned().unwrap_or_else(|| json!({}));
        let req = ecomate_integrations::outbound::store_write::UpsertProduct {
            external_id: external_id.clone(),
            fields: Value::Object(push),
        };
        use ecomate_integrations::outbound::store::{ShopifyStore, StoreProvider, WooStore};
        use ecomate_integrations::outbound::store_custom::CustomBridgeStore;
        let pushed = match kind {
            "SHOPIFY" => {
                ShopifyStore::new()
                    .upsert_product(&secrets, &settings, &req)
                    .await
            }
            "CUSTOM" => {
                CustomBridgeStore::new()
                    .upsert_product(&secrets, &settings, &req)
                    .await
            }
            _ => {
                WooStore::new()
                    .upsert_product(&secrets, &settings, &req)
                    .await
            }
        }
        .map_err(|e| ApiError::bad(e.0))?;
        if let Some(new_ext) = pushed
            .get("externalId")
            .and_then(Value::as_str)
            .filter(|v| Some(*v) != external_id.as_deref())
        {
            let (sid, pid, ext) = (id.to_string(), product_id.to_string(), new_ext.to_string());
            with_tenant(&s.db, t, rw(), |conn| {
                Box::pin(async move {
                    sqlx::query(
                        r#"UPDATE "StoreProductMapping" SET "externalId"=$3,
                             "updatedAt"=now()
                           WHERE tenant_id=$1::uuid AND "storeId"=$2
                             AND "productId"=$4"#,
                    )
                    .bind(t)
                    .bind(&sid)
                    .bind(&ext)
                    .bind(&pid)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    Ok::<_, ApiError>(())
                })
            })
            .await?;
        }
    }
    for field in fields {
        if !PUSHABLE.contains(&field.as_str()) || product.get(field).is_none_or(Value::is_null) {
            continue;
        }
        let eco_hash = hash_field(product.get(field).unwrap_or(&Value::Null));
        let (sid, pid, fld, eco) = (
            id.to_string(),
            product_id.to_string(),
            field.clone(),
            eco_hash,
        );
        let prev: Option<(Option<String>, Option<String>)> = with_tenant(&s.db, t, rw(), |conn| {
            Box::pin(async move {
                let prev: Option<(Option<String>, Option<String>)> = sqlx::query_as(
                    r#"SELECT "externalHash", "baselineHash"
                       FROM "ProductStoreFieldState"
                       WHERE tenant_id=$1::uuid AND "storeId"=$2
                         AND "productId"=$3 AND field=$4 LIMIT 1"#,
                )
                .bind(t)
                .bind(&sid)
                .bind(&pid)
                .bind(&fld)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                sqlx::query(
                    r#"INSERT INTO "ProductStoreFieldState" (tenant_id, id,
                         "storeId", "productId", field, ownership,
                         "baselineHash", "externalHash", "externalValue",
                         "ecoMateHashAtRebase", evidence,
                         "createdAt", "updatedAt")
                       VALUES ($1::uuid,$2,$3,$4,$5,'ECOMATE',$6,$6,NULL,$6,
                         'INFERRED',now(),now())
                       ON CONFLICT (tenant_id, "storeId", "productId", field)
                       DO UPDATE SET ownership='ECOMATE',
                         "baselineHash"=EXCLUDED."baselineHash",
                         "externalHash"=EXCLUDED."externalHash",
                         "ecoMateHashAtRebase"=EXCLUDED."ecoMateHashAtRebase",
                         "updatedAt"=now()"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&sid)
                .bind(&pid)
                .bind(&fld)
                .bind(&eco)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(prev)
            })
        })
        .await?;
        let (prev_ext, prev_base) = prev.unwrap_or((None, None));
        audit_override(
            s,
            t,
            id,
            product_id,
            field,
            "reset",
            prev_ext.as_deref(),
            prev_base.as_deref(),
        )
        .await?;
        results.push(json!({"field": field, "ok": true}));
    }
    // Node result order = requested field order.
    results.sort_by_key(|r| {
        fields
            .iter()
            .position(|f| Some(f.as_str()) == r.get("field").and_then(Value::as_str))
            .unwrap_or(usize::MAX)
    });
    Ok(json!({"storeId": id, "productId": product_id,
        "mode": "reset", "actor": Value::Null, "results": results}))
}

/// POST overrides/reset {fields} — push EcoMate values (above).
pub(crate) async fn overrides_reset(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path((id, product_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    let fields = fields_of(&body)?;
    Ok(Json(reset_fields(&s, t, &id, &product_id, &fields).await?))
}
/// POST overrides/reset-all — every EXTERNAL/CONFLICT field; no
/// drift = empty results success (Node), else same reset leg.
pub(crate) async fn overrides_reset_all(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path((id, product_id)): Path<(String, String)>,
) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    let (sid, pid) = (id.clone(), product_id.clone());
    let fields: Vec<String> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String,)> = sqlx::query_as(
                r#"SELECT DISTINCT field FROM "ProductStoreFieldState"
                   WHERE tenant_id=$1::uuid AND "storeId"=$2
                     AND "productId"=$3
                     AND ownership IN ('EXTERNAL','CONFLICT')
                   ORDER BY field"#,
            )
            .bind(t)
            .bind(&sid)
            .bind(&pid)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect())
        })
    })
    .await?;
    if fields.is_empty() {
        return Ok(Json(json!({"storeId": id, "productId": product_id,
            "mode": "reset", "actor": Value::Null, "results": []})));
    }
    Ok(Json(reset_fields(&s, t, &id, &product_id, &fields).await?))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::super::handlers_store_lifecycle::preserved;
    use super::*;

    #[test]
    fn preserved_secret_matrix() {
        let cur = json!({"webhookSecret": "old"});
        let (c, changed) = preserved("WOOCOMMERCE", &json!({"a": 1}), &cur);
        assert_eq!(c["webhookSecret"], "old");
        assert!(!changed);
        let (c, changed) = preserved("WOOCOMMERCE", &json!({"webhookSecret": "new"}), &cur);
        assert_eq!(c["webhookSecret"], "new");
        assert!(changed);
        let (c, changed) = preserved("WOOCOMMERCE", &json!({}), &json!({}));
        assert_eq!(c["webhookSecret"].as_str().unwrap().len(), 64);
        assert!(changed);
        let (c, changed) = preserved("SHOPIFY", &json!({}), &json!({}));
        assert!(c.get("webhookSecret").is_none());
        assert!(!changed);
    }

    #[test]
    fn hash_field_canonical_key_order() {
        assert_eq!(
            hash_field(&json!({"b": 1, "a": 2})),
            hash_field(&json!({"a": 2, "b": 1}))
        );
    }
}
