//! Import catalog leg (Node fetchCatalog/annotateCatalogRows):
//! provider page annotated linked/skip/SKU-match/new.

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, Query, State};
use ecomate_db::with_tenant;
use ecomate_integrations::outbound::store::{ListProducts, StoreProvider, WooStore};
use serde_json::{Map, Value, json};

use super::dto::{ApiError, HandlerResult};
use super::handlers::{StoresState, assert_enabled, ro, tenant, uuid};
use super::handlers_import::{Ctx, assert_allowed, require_importable};
use super::repo;

fn normalize_sku(s: &str) -> String {
    s.trim().to_lowercase()
}
fn to_price(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(n)) => n.as_f64().filter(|x| x.is_finite()),
        Some(Value::String(x)) if !x.is_empty() => x.parse::<f64>().ok().filter(|x| x.is_finite()),
        _ => None,
    }
}

/// GET /api/stores/{id}/import-catalog — provider page (100)
/// annotated linked/skip/SKU-match/new; in-memory filters + slice.
pub async fn import_catalog(
    State(s): State<StoresState>,
    ctx: Ctx,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    assert_enabled()?;
    let t = tenant(&ctx)?;
    let id = uuid(&id)?;
    assert_allowed(&s, t, id).await?;
    let parse_int = |k: &str| -> Result<Option<i64>, ApiError> {
        match q.get(k) {
            None => Ok(None),
            Some(v) => v
                .parse::<i64>()
                .map(Some)
                .map_err(|_| ApiError::bad(format!("{k} must be an integer number"))),
        }
    };
    let page = parse_int("page")?.unwrap_or(1);
    let page_size = parse_int("pageSize")?.unwrap_or(10);
    if page < 1 || !(1..=100).contains(&page_size) {
        return Err(ApiError::bad("page/pageSize out of range"));
    }
    let match_filter = q.get("match").cloned().unwrap_or_else(|| "all".into());
    if !matches!(
        match_filter.as_str(),
        "all" | "unmatched" | "matched" | "linked" | "skipped" | "new"
    ) {
        return Err(ApiError::bad(
            "match must be one of: all, unmatched, matched, linked, skipped, new",
        ));
    }
    for (k, max) in [
        ("search", 255),
        ("status", 32),
        ("category", 255),
        ("stock", 32),
        ("modifiedAfter", 64),
    ] {
        if q.get(k).is_some_and(|v| v.chars().count() > max) {
            return Err(ApiError::bad(format!("{k} is too long")));
        }
    }
    let (store, secrets) = require_importable(&s, t, id).await?;
    let settings = store.get("settings").cloned().unwrap_or_else(|| json!({}));
    let provider_page = ((page - 1) * page_size) / 100 + 1;
    let listed = WooStore::new()
        .list_products(
            &secrets,
            &settings,
            &ListProducts {
                page: provider_page,
                page_size: 100,
                modified_after: q.get("modifiedAfter").cloned(),
                status: q
                    .get("status")
                    .filter(|v| !v.is_empty())
                    .map(|v| vec![v.clone()])
                    .unwrap_or_else(|| vec!["publish".into(), "draft".into()]),
                include: Vec::new(),
                search: q
                    .get("search")
                    .map(|v| v.trim().to_string())
                    .filter(|v| !v.is_empty()),
            },
        )
        .await
        .map_err(|e| ApiError::bad(e.0))?;
    let products = listed
        .get("products")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let provider_has_more = listed
        .get("hasMore")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let total = listed.get("total").and_then(Value::as_i64);
    let remote_ids: Vec<String> = products
        .iter()
        .filter_map(|p| match p.get("id") {
            Some(Value::String(x)) if !x.is_empty() => Some(x.clone()),
            Some(Value::Number(n)) => Some(n.to_string()),
            _ => None,
        })
        .collect();
    let mut sku_candidates: Vec<String> = Vec::new();
    for p in &products {
        if let Some(sku) = p
            .get("sku")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|x| !x.is_empty())
        {
            for c in [sku.to_string(), sku.to_lowercase(), normalize_sku(sku)] {
                if !sku_candidates.contains(&c) {
                    sku_candidates.push(c);
                }
            }
        }
    }
    let (mappings, skips, sku_products, last_import) = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let mappings: Vec<(String, String)> = sqlx::query_as(
                r#"SELECT "externalId", "productId"::text FROM "StoreProductMapping"
                   WHERE tenant_id=$1::uuid AND "storeId"=$2
                     AND "externalId"=ANY($3::text[])"#,
            )
            .bind(t)
            .bind(id)
            .bind(&remote_ids)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let skips: Vec<(String, Option<String>, String)> = sqlx::query_as(
                r#"SELECT "remoteId", note,
                     to_char("createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                   FROM "StoreProductImportSkip"
                   WHERE tenant_id=$1::uuid AND "storeId"=$2
                     AND "remoteId"=ANY($3::text[])"#,
            )
            .bind(t)
            .bind(id)
            .bind(&remote_ids)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let sku_products: Vec<(String, String, Option<String>)> = sqlx::query_as(
                r#"SELECT id::text, name, sku FROM "Product"
                   WHERE tenant_id=$1::uuid AND sku=ANY($2::text[])"#,
            )
            .bind(t)
            .bind(&sku_candidates)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let last: Option<(Option<String>,)> = sqlx::query_as(
                r#"SELECT to_char(max("startedAt"),'YYYY-MM-DD"T"HH24:MI:SS')
                   FROM "SyncRun" WHERE tenant_id=$1::uuid
                     AND scope='PRODUCT_IMPORT' AND "storeId"=$2"#,
            )
            .bind(t)
            .bind(id.to_string())
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((mappings, skips, sku_products, last.and_then(|r| r.0)))
        })
    })
    .await?;
    let mapping_by: HashMap<&str, &str> = mappings
        .iter()
        .map(|(a, b)| (a.as_str(), b.as_str()))
        .collect();
    let skip_by: HashMap<&str, &(String, Option<String>, String)> =
        skips.iter().map(|r| (r.0.as_str(), r)).collect();
    let mut by_norm_sku: HashMap<String, &(String, String, Option<String>)> = HashMap::new();
    for p in &sku_products {
        if let Some(sku) = &p.2 {
            by_norm_sku.entry(normalize_sku(sku)).or_insert(p);
        }
    }
    let rows: Vec<Value> = products
        .iter()
        .map(|b| {
            let remote_id = match b.get("id") {
                Some(Value::String(x)) => x.clone(),
                Some(Value::Number(n)) => n.to_string(),
                _ => String::new(),
            };
            let ty = b
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("simple")
                .to_lowercase();
            let images = b
                .get("images")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let variations = b
                .get("variations")
                .and_then(Value::as_array)
                .map(|a| a.len())
                .unwrap_or(0);
            let categories: Vec<Value> = b
                .get("categories")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|c| {
                            let name = c.get("name").and_then(Value::as_str).unwrap_or("");
                            if name.is_empty() {
                                return None;
                            }
                            let mut o = Map::new();
                            if let Some(cid) = c.get("id") {
                                o.insert(
                                    "id".into(),
                                    json!(match cid {
                                        Value::String(x) => x.clone(),
                                        other => other.to_string(),
                                    }),
                                );
                            }
                            o.insert("name".into(), json!(name));
                            if let Some(slug) = c
                                .get("slug")
                                .and_then(Value::as_str)
                                .filter(|x| !x.is_empty())
                            {
                                o.insert("slug".into(), json!(slug));
                            }
                            Some(Value::Object(o))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let mapping = mapping_by.get(remote_id.as_str());
            let mut row = Map::new();
            row.insert("remoteId".into(), json!(remote_id));
            row.insert(
                "name".into(),
                json!(b.get("name").and_then(Value::as_str).unwrap_or("")),
            );
            if let Some(slug) = b
                .get("slug")
                .and_then(Value::as_str)
                .filter(|x| !x.is_empty())
            {
                row.insert("slug".into(), json!(slug));
            }
            let sku = b
                .get("sku")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !sku.is_empty() {
                row.insert("sku".into(), json!(sku));
            }
            row.insert("type".into(), json!(ty));
            row.insert(
                "status".into(),
                match b
                    .get("status")
                    .and_then(Value::as_str)
                    .filter(|x| !x.is_empty())
                {
                    Some(x) => json!(x),
                    None => Value::Null,
                },
            );
            if let Some(p) = to_price(b.get("regular_price")) {
                row.insert("regularPrice".into(), json!(p));
            }
            if let Some(p) = to_price(b.get("sale_price")) {
                row.insert("salePrice".into(), json!(p));
            }
            if let Some(p) = to_price(b.get("price")).or_else(|| to_price(b.get("regular_price"))) {
                row.insert("priceMin".into(), json!(p));
            }
            row.insert(
                "stockStatus".into(),
                match b
                    .get("stock_status")
                    .and_then(Value::as_str)
                    .filter(|x| !x.is_empty())
                {
                    Some(x) => json!(x),
                    None => Value::Null,
                },
            );
            let qty = b
                .get("stock_quantity")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            row.insert("stockQuantity".into(), json!((qty.floor() as i64).max(0)));
            row.insert(
                "manageStock".into(),
                json!(b.get("manage_stock") == Some(&Value::Bool(true))),
            );
            row.insert("categories".into(), Value::Array(categories));
            row.insert(
                "imageUrl".into(),
                match images
                    .first()
                    .and_then(|i| i.get("src"))
                    .and_then(Value::as_str)
                {
                    Some(x) => json!(x),
                    None => Value::Null,
                },
            );
            row.insert("imageCount".into(), json!(images.len()));
            row.insert("variantCount".into(), json!(variations));
            if mapping.is_none()
                && !sku.is_empty()
                && let Some(hit) = by_norm_sku.get(&normalize_sku(sku))
            {
                let mut m = Map::new();
                m.insert("productId".into(), json!(hit.0));
                m.insert("name".into(), json!(hit.1));
                if let Some(s) = &hit.2 {
                    m.insert("sku".into(), json!(s));
                }
                m.insert("kind".into(), json!("SKU"));
                row.insert("match".into(), Value::Object(m));
            }
            row.insert("alreadyLinked".into(), json!(mapping.is_some()));
            if let Some(pid) = mapping {
                row.insert("linkedProductId".into(), json!(pid));
            }
            let skip = skip_by.get(remote_id.as_str());
            row.insert("skipped".into(), json!(skip.is_some()));
            if let Some(skip) = skip {
                if let Some(note) = &skip.1 {
                    row.insert("skipNote".into(), json!(note));
                }
                row.insert("skippedAt".into(), json!(skip.2));
            }
            let created = b.get("date_created").and_then(Value::as_str).unwrap_or("");
            row.insert(
                "isNew".into(),
                json!(
                    last_import.as_deref().is_some_and(
                        |l| !created.is_empty() && &created[..created.len().min(19)] > l
                    )
                ),
            );
            row.insert(
                "unsupportedType".into(),
                json!(matches!(ty.as_str(), "grouped" | "external")),
            );
            Value::Object(row)
        })
        .collect();
    let mut remote_categories: Vec<Value> = Vec::new();
    let mut seen_cat: HashSet<String> = HashSet::new();
    for r in &rows {
        if let Some(cats) = r.get("categories").and_then(Value::as_array) {
            for c in cats {
                let key = c
                    .get("slug")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| c.get("name").and_then(Value::as_str).unwrap_or(""))
                    .to_lowercase();
                if seen_cat.insert(key) {
                    remote_categories.push(c.clone());
                }
            }
        }
    }
    let filtered: Vec<Value> = rows
        .into_iter()
        .filter(|r| match match_filter.as_str() {
            "all" => r.get("skipped") != Some(&json!(true)),
            "linked" => r.get("alreadyLinked") == Some(&json!(true)),
            "matched" => r.get("match").is_some(),
            "unmatched" => r.get("match").is_none() && r.get("alreadyLinked") != Some(&json!(true)),
            "skipped" => r.get("skipped") == Some(&json!(true)),
            "new" => r.get("isNew") == Some(&json!(true)),
            _ => true,
        })
        .filter(|r| {
            q.get("category")
                .map(|c| c.trim().to_lowercase())
                .filter(|c| !c.is_empty())
                .is_none_or(|slug| {
                    r.get("categories")
                        .and_then(Value::as_array)
                        .is_some_and(|cats| {
                            cats.iter().any(|c| {
                                c.get("slug")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .to_lowercase()
                                    == slug
                            })
                        })
                })
        })
        .filter(|r| {
            q.get("stock")
                .map(|v| v.trim())
                .filter(|v| !v.is_empty())
                .is_none_or(|stock| r.get("stockStatus").and_then(Value::as_str) == Some(stock))
        })
        .collect();
    let offset = ((page - 1) * page_size - (provider_page - 1) * 100).max(0) as usize;
    let data: Vec<Value> = filtered
        .iter()
        .skip(offset)
        .take(page_size as usize)
        .cloned()
        .collect();
    let has_more = provider_has_more || offset + (page_size as usize) < filtered.len();
    let total_pages = match total {
        Some(total) => ((total + page_size - 1) / page_size).max(1),
        None if has_more => page + 1,
        None => page,
    };
    Ok(Json(json!({"data": data,
        "meta": {"total": total, "page": page, "perPage": page_size, "totalPages": total_pages},
        "remoteCategories": remote_categories})))
}
