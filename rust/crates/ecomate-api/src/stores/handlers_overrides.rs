//! Wave 23 override keep/reset (Node product-sync applyOverride):
//! keep = SQL rebase + audit; reset push leg not in integrations
//! StoreProvider trait = conditional 501 after validation.

use axum::Json;
use axum::extract::{Path, State};
use ecomate_db::with_tenant;
use ecomate_integrations::webhook::sha256_hex;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, ro, rw, tenant, uuid};
use super::handlers_ops::{Ctx, gate};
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

async fn override_context(
    s: &StoresState,
    t: Uuid,
    store_id: &str,
    product_id: &str,
) -> Result<(Value, Value), ApiError> {
    let store_uuid = uuid(store_id)?;
    let (sid, pid) = (store_id.to_string(), product_id.to_string());
    with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            repo::require_store(conn, t, store_uuid).await?;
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
            let mapping: Option<(String,)> = sqlx::query_as(
                r#"SELECT id::text FROM "StoreProductMapping"
                   WHERE tenant_id=$1::uuid AND "storeId"=$2
                     AND "productId"=$3 LIMIT 1"#,
            )
            .bind(t)
            .bind(&sid)
            .bind(&pid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if mapping.is_none() {
                return Err(ApiError::not_found("Product is not mapped to this store"));
            }
            Ok::<_, ApiError>((repo::sanitize(product.0), json!({})))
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
    let (product, _) = override_context(&s, t, &id, &product_id).await?;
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

/// POST overrides/reset {fields} + reset-all — provider push leg
/// (upsertProduct) not in integrations trait = conditional 501
/// after store/product/mapping validation. reset-all with no
/// EXTERNAL/CONFLICT states succeeds with empty results (Node).
pub(crate) async fn overrides_reset(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path((id, product_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    let _fields = fields_of(&body)?;
    override_context(&s, t, &id, &product_id).await?;
    Err(ApiError::not_implemented(
        "provider override push (upsertProduct) not in integrations StoreProvider trait",
    ))
}
pub(crate) async fn overrides_reset_all(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path((id, product_id)): Path<(String, String)>,
) -> HandlerResult {
    gate()?;
    let t = tenant(&ctx)?;
    let (sid, pid) = (id.clone(), product_id.clone());
    let drifted: i64 = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let n: i64 = sqlx::query_scalar(
                r#"SELECT count(*) FROM "ProductStoreFieldState"
                   WHERE tenant_id=$1::uuid AND "storeId"=$2
                     AND "productId"=$3
                     AND ownership IN ('EXTERNAL','CONFLICT')"#,
            )
            .bind(t)
            .bind(&sid)
            .bind(&pid)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(n)
        })
    })
    .await?;
    if drifted == 0 {
        return Ok(Json(json!({"storeId": id, "productId": product_id,
            "mode": "reset", "actor": Value::Null, "results": []})));
    }
    override_context(&s, t, &id, &product_id).await?;
    Err(ApiError::not_implemented(
        "provider override push (upsertProduct) not in integrations StoreProvider trait",
    ))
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
