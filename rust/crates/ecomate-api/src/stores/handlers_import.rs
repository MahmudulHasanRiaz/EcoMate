//! Stores product-import legs (Node stores.controller import
//! routes, store-product-import service, import DTO).
//! Validation/DB legs real;
//! page-job enqueue via SyncEnqueuer::enqueue_import_pages seam —
//! seam absent or not import-capable = honest conditional 501
//! BEFORE any batch run is created (no orphan RUNNING run).
//! Named gaps: product quota pre-check (TenantLimits seam absent),
//! initiatedById (no auth user in handler pattern), catalog NAME
//! match tier + variant-SKU tier (SKU tier + linked/skip/new real).

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_db::with_tenant;
use ecomate_domain::stores::{
    ProductImportSkipReason, product_import_enabled, product_import_skip_reason,
};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, assert_enabled, ro, rw, tenant, uuid};
use super::handlers_provider::load_store_secrets;
use super::repo;
use crate::tenant_middleware::TenantContext;

pub(super) type Ctx = Option<Extension<TenantContext>>;
const MAX_DECISIONS: usize = 10_000;
const PAGE_SIZE: usize = 100;

/// Controller assertProductImportAllowed: store 404, scope/direction
/// 403 with Node messages. Returns store row.
pub(super) async fn assert_allowed(s: &StoresState, t: Uuid, id: Uuid) -> Result<Value, ApiError> {
    let store = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::require_store(conn, t, id).await })
    })
    .await?;
    match product_import_skip_reason(store.get("settings")) {
        Some(ProductImportSkipReason::ProductSyncScopeDisabled) => Err(ApiError::forbidden(
            "Product sync is off for this store — enable Products in Sync settings to import",
        )),
        Some(ProductImportSkipReason::ProductSyncDirectionDisabled) => Err(ApiError::forbidden(
            "Product sync direction is push only for this store — import needs pull",
        )),
        None => Ok(store),
    }
}

/// Node requireImportableStore: Woo-only + CONNECTED/
/// ATTENTION_REQUIRED, then decrypted secrets (cipher seam).
pub(super) async fn require_importable(
    s: &StoresState,
    t: Uuid,
    id: Uuid,
) -> Result<(Value, ecomate_integrations::outbound::store::StoreSecrets), ApiError> {
    let store = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move { repo::require_store(conn, t, id).await })
    })
    .await?;
    let kind = store.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind != "WOOCOMMERCE" {
        return Err(ApiError::bad(format!(
            "Product import is WooCommerce-only in v1 (store {id} is {kind})."
        )));
    }
    let status = store.get("status").and_then(Value::as_str).unwrap_or("");
    if !matches!(status, "CONNECTED" | "ATTENTION_REQUIRED") {
        return Err(ApiError::bad(format!(
            "Store is {status}; connect it before importing products."
        )));
    }
    load_store_secrets(s, t, id, None).await
}

fn env_import_enabled() -> bool {
    let env: HashMap<String, String> = std::env::vars().collect();
    product_import_enabled(&env)
}

fn seam(s: &StoresState) -> Result<std::sync::Arc<dyn super::handlers::SyncEnqueuer>, ApiError> {
    s.sync_enqueue
        .clone()
        .filter(|e| e.supports_import_enqueue())
        .ok_or_else(|| ApiError::not_implemented("store product import enqueue seam not wired"))
}

/// Create PRODUCT_IMPORT batch run + enqueue 100-decision pages.
/// Caller checked seam first; enqueue failure = 500, run stays
/// RUNNING (Node queues.enqueue throw semantics).
async fn create_batch(
    s: &StoresState,
    t: Uuid,
    store_id: Uuid,
    trigger: &str,
    import_meta: Value,
    decisions: &[Value],
) -> Result<String, ApiError> {
    let enqueuer = seam(s)?;
    let run_id = Uuid::new_v4().to_string();
    let metadata = json!({"import": import_meta});
    let (rid, trig, total) = (run_id.clone(), trigger.to_string(), decisions.len() as i64);
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "SyncRun" (tenant_id, id, scope, status,
                     "triggerType", "storeId", "initiatedById",
                     "correlationId", "parentRunId", metadata,
                     "totalCount", "startedAt", "createdAt")
                   VALUES ($1::uuid,$2,'PRODUCT_IMPORT','RUNNING',$3,$4,
                     NULL,$5,NULL,$6,$7,now(),now())"#,
            )
            .bind(t)
            .bind(&rid)
            .bind(&trig)
            .bind(store_id.to_string())
            .bind(Uuid::new_v4().to_string())
            .bind(&metadata)
            .bind(total)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await?;
    let pages: Vec<Value> = decisions
        .chunks(PAGE_SIZE)
        .map(|c| Value::Array(c.to_vec()))
        .collect();
    enqueuer
        .enqueue_import_pages(t, &store_id.to_string(), &run_id, &pages)
        .await
        .map_err(|_| ApiError(ecomate_core::error::HttpError::internal()))?;
    Ok(run_id)
}

fn str_field<'a>(o: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str)
}

/// StartImportDto + service decision validation (Node messages).
fn validate_start(dto: &Value) -> Result<(Vec<Value>, Map<String, Value>), ApiError> {
    let o = dto.as_object().cloned().unwrap_or_default();
    let decisions = o
        .get("decisions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if decisions.is_empty() {
        return Err(ApiError::bad("At least one decision is required."));
    }
    if decisions.len() > MAX_DECISIONS {
        return Err(ApiError::bad(format!(
            "At most {MAX_DECISIONS} decisions per import (100 pages of 100). Split the import and retry."
        )));
    }
    let publish = str_field(&o, "publishMode").unwrap_or("");
    if !matches!(publish, "draft" | "active") {
        return Err(ApiError::bad("publishMode must be one of: draft, active"));
    }
    let category_mode = str_field(&o, "categoryMode").unwrap_or("");
    if !matches!(category_mode, "with_categories" | "assign_one" | "none") {
        return Err(ApiError::bad(
            "categoryMode must be one of: with_categories, assign_one, none",
        ));
    }
    let idem = str_field(&o, "idempotencyKey").unwrap_or("");
    if idem.is_empty() || idem.chars().count() > 128 {
        return Err(ApiError::bad("idempotencyKey must be a non-empty string"));
    }
    for k in ["stockTick", "skipImages"] {
        if let Some(v) = o.get(k)
            && !v.is_boolean()
            && !v.is_null()
        {
            return Err(ApiError::bad(format!("{k} must be a boolean value")));
        }
    }
    let mut seen: HashSet<String> = HashSet::new();
    for d in &decisions {
        let d = d.as_object().cloned().unwrap_or_default();
        let remote = str_field(&d, "remoteId").unwrap_or("");
        if remote.is_empty() || remote.chars().count() > 64 {
            return Err(ApiError::bad("remoteId must be a non-empty string"));
        }
        let action = str_field(&d, "action").unwrap_or("");
        if !matches!(action, "create" | "link" | "skip") {
            return Err(ApiError::bad("action must be one of: create, link, skip"));
        }
        if seen.contains(remote) {
            return Err(ApiError::bad(format!(
                "Duplicate decision for remote product {remote}."
            )));
        }
        seen.insert(remote.to_string());
        if action == "link" && str_field(&d, "productId").is_none_or(|p| p.is_empty()) {
            return Err(ApiError::bad(format!(
                "Link decision for remote product {remote} is missing its local product."
            )));
        }
    }
    Ok((decisions, o))
}

/// POST /api/stores/{id}/import — confirm: validate, category/link
/// DB legs, idempotency dedup, batch run + page enqueue seam.
pub async fn start_import(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
    Json(dto): Json<Value>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    assert_allowed(&s, t, id).await?;
    if !env_import_enabled() {
        return Err(ApiError::forbidden(
            "Product import is disabled for this deployment (store_product_import_enabled).",
        ));
    }
    require_importable(&s, t, id).await?;
    let (decisions, o) = validate_start(&dto)?;
    let category_mode = str_field(&o, "categoryMode").unwrap_or("").to_string();
    let category_id = str_field(&o, "categoryId").map(str::to_string);
    if category_mode == "assign_one" && category_id.is_none() {
        return Err(ApiError::bad(
            "categoryId is required for assign_one category mode.",
        ));
    }
    let link_ids: Vec<String> = {
        let mut v: Vec<String> = decisions
            .iter()
            .filter(|d| d.get("action").and_then(Value::as_str) == Some("link"))
            .filter_map(|d| {
                d.get("productId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .collect();
        v.sort();
        v.dedup();
        v
    };
    let idem = str_field(&o, "idempotencyKey").unwrap_or("").to_string();
    let (cat_mode_c, cat_id_c, idem_c) = (category_mode.clone(), category_id.clone(), idem.clone());
    let existing = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            if cat_mode_c == "assign_one" {
                let cat = cat_id_c.clone().unwrap_or_default();
                let found: Option<(String,)> = sqlx::query_as(
                    r#"SELECT id::text FROM "Category"
                       WHERE tenant_id=$1::uuid AND id::text=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&cat)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                if found.is_none() {
                    return Err(ApiError::bad(format!("Category {cat} does not exist.")));
                }
            }
            if !link_ids.is_empty() {
                let rows: Vec<(String,)> = sqlx::query_as(
                    r#"SELECT id::text FROM "Product"
                       WHERE tenant_id=$1::uuid AND id::text=ANY($2::text[])"#,
                )
                .bind(t)
                .bind(&link_ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                let found: HashSet<&str> = rows.iter().map(|r| r.0.as_str()).collect();
                let missing: Vec<&str> = link_ids
                    .iter()
                    .map(String::as_str)
                    .filter(|x| !found.contains(x))
                    .collect();
                if !missing.is_empty() {
                    let extra = if missing.len() > 5 {
                        format!(" (+{} more)", missing.len() - 5)
                    } else {
                        String::new()
                    };
                    return Err(ApiError::bad(format!(
                        "Link target product(s) not found: {}{extra}.",
                        missing[..missing.len().min(5)].join(", ")
                    )));
                }
            }
            let row: Option<(String,)> = sqlx::query_as(
                r#"SELECT id FROM "SyncRun"
                   WHERE tenant_id=$1::uuid AND scope='PRODUCT_IMPORT'
                     AND "storeId"=$2 AND "parentRunId" IS NULL
                     AND metadata->'import'->>'idempotencyKey'=$3
                   ORDER BY "createdAt" ASC LIMIT 1"#,
            )
            .bind(t)
            .bind(id.to_string())
            .bind(&idem_c)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await?;
    if let Some(run_id) = existing {
        return Ok(Json(json!({"runId": run_id, "deduped": true})));
    }
    // Quota pre-check omitted: TenantLimits seam absent (named gap).
    let page_count = decisions.len().div_ceil(PAGE_SIZE);
    let mut meta = Map::new();
    meta.insert("publishMode".into(), json!(str_field(&o, "publishMode")));
    meta.insert("categoryMode".into(), json!(category_mode));
    if let Some(c) = &category_id {
        meta.insert("categoryId".into(), json!(c));
    }
    meta.insert(
        "stockTick".into(),
        json!(o.get("stockTick").and_then(Value::as_bool).unwrap_or(true)),
    );
    meta.insert(
        "skipImages".into(),
        json!(
            o.get("skipImages")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        ),
    );
    meta.insert("idempotencyKey".into(), json!(idem));
    meta.insert("pageCount".into(), json!(page_count));
    meta.insert("imageJobsTotal".into(), json!(0));
    meta.insert("decisions".into(), Value::Array(decisions.clone()));
    let run_id = create_batch(&s, t, id, "MANUAL", Value::Object(meta), &decisions).await?;
    Ok(Json(json!({"runId": run_id, "deduped": false})))
}

/// POST /api/stores/{id}/import/runs/{runId}/retry — FAILED items
/// only, from stored decisions; new RETRY batch + enqueue seam.
pub async fn retry_import(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path((id, run_id)): Path<(String, String)>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    let run_uuid = uuid(&run_id)?;
    assert_allowed(&s, t, id).await?;
    if !env_import_enabled() {
        return Err(ApiError::forbidden(
            "Product import is disabled for this deployment.",
        ));
    }
    let batch = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let row: Option<(Value,)> = sqlx::query_as(
                r#"SELECT row_to_json(r) FROM "SyncRun" r
                   WHERE r.tenant_id=$1::uuid AND r.id=$2 LIMIT 1"#,
            )
            .bind(t)
            .bind(run_uuid.to_string())
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(row.map(|r| r.0))
        })
    })
    .await?;
    let Some(batch) = batch.filter(|b| {
        b.get("scope").and_then(Value::as_str) == Some("PRODUCT_IMPORT")
            && b.get("parentRunId").is_none_or(Value::is_null)
    }) else {
        return Err(ApiError::bad(format!("No import batch run {run_id}.")));
    };
    if batch.get("storeId").and_then(Value::as_str) != Some(id.to_string().as_str()) {
        return Err(ApiError::bad(format!(
            "Run {run_id} does not belong to this store."
        )));
    }
    match batch.get("status").and_then(Value::as_str) {
        Some("RUNNING") => {
            return Err(ApiError::bad(
                "This import is still running; retry after it finishes.",
            ));
        }
        Some("CANCELLED") => {
            return Err(ApiError::bad(
                "A cancelled import cannot be retried; start a new import.",
            ));
        }
        _ => {}
    }
    let stored = batch
        .get("metadata")
        .and_then(|m| m.get("import"))
        .cloned()
        .unwrap_or(Value::Null);
    let stored_decisions = stored
        .get("decisions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if stored_decisions.is_empty() {
        return Err(ApiError::bad(
            "This run predates retry support (no stored decisions).",
        ));
    }
    require_importable(&s, t, id).await?;
    let failed: HashSet<String> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let rows: Vec<(String,)> = sqlx::query_as(
                r#"SELECT DISTINCT i."externalObjectId" FROM "SyncRunItem" i
                   JOIN "SyncRun" c ON c.tenant_id=$1::uuid AND c.id=i."runId"
                   WHERE i.tenant_id=$1::uuid AND c."parentRunId"=$2
                     AND i.status::text='FAILED'
                     AND i."externalObjectId" IS NOT NULL"#,
            )
            .bind(t)
            .bind(run_uuid.to_string())
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(rows.into_iter().map(|r| r.0).collect())
        })
    })
    .await?;
    let retry: Vec<Value> = stored_decisions
        .iter()
        .filter(|d| {
            d.get("remoteId")
                .and_then(Value::as_str)
                .is_some_and(|r| failed.contains(r))
        })
        .cloned()
        .collect();
    if retry.is_empty() {
        return Err(ApiError::bad("No failed items to retry on this run."));
    }
    let mut meta = stored.as_object().cloned().unwrap_or_default();
    meta.insert(
        "idempotencyKey".into(),
        json!(format!("retry:{}", Uuid::new_v4())),
    );
    meta.insert("pageCount".into(), json!(retry.len().div_ceil(PAGE_SIZE)));
    meta.insert("imageJobsTotal".into(), json!(0));
    meta.insert("decisions".into(), Value::Array(retry.clone()));
    meta.insert("retriesRunId".into(), json!(run_id));
    let new_id = create_batch(&s, t, id, "RETRY", Value::Object(meta), &retry).await?;
    Ok(Json(json!({"runId": new_id, "retried": retry.len()})))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn validate_start_node_messages() {
        let bad = validate_start(&json!({"decisions": [], "publishMode": "draft",
            "categoryMode": "none", "idempotencyKey": "k"}))
        .unwrap_err();
        assert_eq!(bad.0.message, json!("At least one decision is required."));
        let dup = validate_start(&json!({"decisions": [
            {"remoteId": "1", "action": "create"}, {"remoteId": "1", "action": "skip"}],
            "publishMode": "draft", "categoryMode": "none", "idempotencyKey": "k"}))
        .unwrap_err();
        assert!(
            dup.0
                .message
                .as_str()
                .unwrap()
                .contains("Duplicate decision")
        );
        let link = validate_start(&json!({"decisions": [{"remoteId": "2", "action": "link"}],
            "publishMode": "active", "categoryMode": "none", "idempotencyKey": "k"}))
        .unwrap_err();
        assert!(
            link.0
                .message
                .as_str()
                .unwrap()
                .contains("missing its local product")
        );
        assert!(
            validate_start(
                &json!({"decisions": [{"remoteId": "2", "action": "create"}],
            "publishMode": "draft", "categoryMode": "assign_one",
            "idempotencyKey": "k"})
            )
            .is_ok()
        );
    }
}
