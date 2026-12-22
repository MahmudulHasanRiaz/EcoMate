//! Catalog taxonomy write handlers (wave 2): categories tree/menu,
//! brands/tags/attributes/size-charts/combos writes. Node messages
//! exact where extracted (main 69d487c services).

use axum::Json;
use axum::extract::{Extension, Path, State};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use ecomate_domain::catalog::build_category_tree;
use serde_json::{Value, json};
use uuid::Uuid;

use super::dto::{ApiError, WriteBody};
use super::handlers::{CatalogState, HandlerResult, read_opts_pub, tenant_uuid_pub};
use super::handlers_write::{ids_from, parse_id};
use super::repo::{self, SimpleTable};
use super::repo_write::{self as rw, Col};
use crate::tenant_middleware::TenantContext;

const CATEGORY_COLS: &[(&str, &str, Col)] = &[
    ("name", "name", Col::Text),
    ("slug", "slug", Col::Text),
    ("parentId", "parentId", Col::Uuid),
    ("image", "image", Col::Text),
    ("sortOrder", "sortOrder", Col::Int),
    ("isActive", "isActive", Col::Bool),
    ("showInMenu", "showInMenu", Col::Bool),
    ("menuSortOrder", "menuSortOrder", Col::Int),
    ("sizeChartId", "sizeChartId", Col::Uuid),
];
const BRAND_COLS: &[(&str, &str, Col)] = &[
    ("name", "name", Col::Text),
    ("slug", "slug", Col::Text),
    ("image", "image", Col::Text),
    ("logo", "logo", Col::Text),
    ("description", "description", Col::Text),
    ("isActive", "isActive", Col::Bool),
    ("sortOrder", "sortOrder", Col::Int),
];
const TAG_COLS: &[(&str, &str, Col)] = &[("name", "name", Col::Text), ("slug", "slug", Col::Text)];
const ATTRIBUTE_COLS: &[(&str, &str, Col)] = &[
    ("name", "name", Col::Text),
    ("swatchFit", "swatchFit", Col::Text),
];
const ATTRIBUTE_VALUE_COLS: &[(&str, &str, Col)] = &[
    ("value", "value", Col::Text),
    ("hexCode", "hexCode", Col::Text),
    ("image", "image", Col::Text),
    ("sortOrder", "sortOrder", Col::Int),
    ("attributeId", "attributeId", Col::Uuid),
];
const SIZE_CHART_COLS: &[(&str, &str, Col)] = &[
    ("name", "name", Col::Text),
    ("description", "description", Col::Text),
    ("image", "image", Col::Text),
    ("tableData", "tableData", Col::Json),
    ("isActive", "isActive", Col::Bool),
];
const COMBO_COLS: &[(&str, &str, Col)] = &[
    ("name", "name", Col::Text),
    ("slug", "slug", Col::Text),
    ("description", "description", Col::Text),
    ("price", "price", Col::Money),
    ("salePrice", "salePrice", Col::Money),
    ("image", "image", Col::Text),
    ("images", "images", Col::Json),
    ("isActive", "isActive", Col::Bool),
    ("startsAt", "startsAt", Col::Ts),
    ("endsAt", "endsAt", Col::Ts),
];

async fn patch_simple(
    state: &CatalogState,
    ctx: &Option<Extension<TenantContext>>,
    table: &str,
    entity: &str,
    id: &str,
    body: Value,
    cols: &'static [(&str, &str, Col)],
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(ctx)?;
    let id = parse_id(id, entity)?;
    let table = table.to_string();
    let row = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { rw::patch_row(conn, &table, tenant_id, id, &body, cols).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found(entity))?;
    Ok(Json(row))
}

/// GET /api/categories/tree
pub async fn category_tree(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move { rw::category_rows(conn, tenant_id, false).await })
    })
    .await?;
    Ok(Json(Value::Array(build_category_tree(rows))))
}

/// GET /api/categories/menu
pub async fn category_menu(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move { rw::category_rows(conn, tenant_id, true).await })
    })
    .await?;
    Ok(Json(Value::Array(build_category_tree(rows))))
}

/// PUT /api/categories/:id
pub async fn update_category(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    patch_simple(
        &state,
        &ctx,
        "\"Category\"",
        "Category",
        &id,
        body,
        CATEGORY_COLS,
    )
    .await
}

/// PUT /api/brands/:id — Node 404 message includes id.
pub async fn update_brand(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    patch_simple(&state, &ctx, "\"Brand\"", "Brand", &id, body, BRAND_COLS)
        .await
        .map_err(|_| {
            ApiError(HttpError::not_found(format!(
                "Brand with ID {id} not found"
            )))
        })
}

/// GET /api/tags/:id
pub async fn get_tag(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Tag")?;
    let row = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move { repo::get_simple(conn, tenant_id, SimpleTable::Tag, id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Tag"))?;
    Ok(Json(row))
}

/// PUT /api/tags/:id — slug conflict message exact.
pub async fn update_tag(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    patch_simple(&state, &ctx, "\"Tag\"", "Tag", &id, body, TAG_COLS)
        .await
        .map_err(|e| {
            if e.0.status == 409 {
                ApiError(HttpError::conflict("Tag slug already exists"))
            } else {
                e
            }
        })
}

/// GET /api/tags/facets
pub async fn tag_facets(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let rows = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move { rw::tag_facets(conn, tenant_id).await })
    })
    .await?;
    Ok(Json(Value::Array(rows)))
}

/// POST /api/tags/bulk-delete {ids}
pub async fn bulk_delete_tags(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let ids = ids_from(&body);
    let count = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { rw::bulk_delete_tags(conn, tenant_id, &ids).await })
    })
    .await?;
    Ok(Json(json!({ "message": format!("{count} tags deleted") })))
}

/// POST /api/tags/merge {keepId, removeId}
pub async fn merge_tags(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let keep = body
        .get("keepId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let remove = body
        .get("removeId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if keep == remove {
        return Err(ApiError(HttpError::bad_request(
            "Cannot merge a tag with itself",
        )));
    }
    let keep = parse_id(keep, "Keep tag")?;
    let remove = parse_id(remove, "Remove tag")?;
    let outcome = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { rw::merge_tags(conn, tenant_id, keep, remove).await })
    })
    .await?;
    match outcome {
        "keep-not-found" => Err(ApiError::not_found("Keep tag")),
        "remove-not-found" => Err(ApiError::not_found("Remove tag")),
        _ => Ok(Json(json!({ "message": "Tags merged" }))),
    }
}

/// GET /api/attributes/:id
pub async fn get_attribute(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Attribute")?;
    let rows = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move { repo::list_attributes(conn, tenant_id).await })
    })
    .await?;
    let row = rows
        .into_iter()
        .find(|r| r["id"].as_str() == Some(&id.to_string()))
        .ok_or_else(|| ApiError::not_found("Attribute"))?;
    Ok(Json(row))
}

/// POST /api/attributes {name, values[]}
pub async fn create_attribute(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    if body
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        return Err(ApiError(HttpError::validation(vec![
            "name should not be empty".into(),
        ])));
    }
    let created = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let row = rw::insert_row(
                conn,
                "\"Attribute\"",
                tenant_id,
                &body,
                ATTRIBUTE_COLS,
                true,
            )
            .await
            .map_err(|e| {
                if e.0.status == 409 {
                    ApiError(HttpError::conflict("Attribute already exists"))
                } else {
                    e
                }
            })?;
            let aid = row["id"]
                .as_str()
                .unwrap_or_default()
                .parse::<Uuid>()
                .unwrap_or_default();
            if let Some(values) = body.get("values").and_then(Value::as_array) {
                for v in values {
                    let mut v = v.clone();
                    v["attributeId"] = json!(aid.to_string());
                    rw::insert_row(
                        conn,
                        "\"AttributeValue\"",
                        tenant_id,
                        &v,
                        ATTRIBUTE_VALUE_COLS,
                        true,
                    )
                    .await?;
                }
            }
            Ok::<_, ApiError>(row)
        })
    })
    .await?;
    Ok(Json(created))
}

/// PUT /api/attributes/:id
pub async fn update_attribute(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    patch_simple(
        &state,
        &ctx,
        "\"Attribute\"",
        "Attribute",
        &id,
        body,
        ATTRIBUTE_COLS,
    )
    .await
}

/// DELETE /api/attributes/:id
pub async fn delete_attribute(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Attribute")?;
    let deleted = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let r = sqlx::query("DELETE FROM \"Attribute\" WHERE tenant_id=$1::uuid AND id=$2")
                .bind(tenant_id)
                .bind(id)
                .execute(&mut *conn)
                .await
                .map_err(super::repo::db_err_pub)?;
            Ok::<bool, ApiError>(r.rows_affected() > 0)
        })
    })
    .await?;
    if !deleted {
        return Err(ApiError::not_found("Attribute"));
    }
    Ok(Json(json!({ "message": "Attribute deleted" })))
}

/// POST /api/attributes/:id/values
pub async fn add_attribute_value(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(mut body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Attribute")?;
    body["attributeId"] = json!(id.to_string());
    let created = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            rw::insert_row(
                conn,
                "\"AttributeValue\"",
                tenant_id,
                &body,
                ATTRIBUTE_VALUE_COLS,
                true,
            )
            .await
            .map_err(|e| {
                if e.0.status == 409 {
                    ApiError(HttpError::conflict(
                        "Value already exists for this attribute",
                    ))
                } else {
                    e
                }
            })
        })
    })
    .await?;
    Ok(Json(created))
}

/// PUT /api/attributes/:id/values/:valueId
pub async fn update_attribute_value(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path((_id, value_id)): Path<(String, String)>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    patch_simple(
        &state,
        &ctx,
        "\"AttributeValue\"",
        "Value",
        &value_id,
        body,
        ATTRIBUTE_VALUE_COLS,
    )
    .await
}

/// DELETE /api/attributes/:id/values/:valueId
pub async fn delete_attribute_value(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path((_id, value_id)): Path<(String, String)>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let value_id = parse_id(&value_id, "Value")?;
    let deleted = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let r =
                sqlx::query("DELETE FROM \"AttributeValue\" WHERE tenant_id=$1::uuid AND id=$2")
                    .bind(tenant_id)
                    .bind(value_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(super::repo::db_err_pub)?;
            Ok::<bool, ApiError>(r.rows_affected() > 0)
        })
    })
    .await?;
    if !deleted {
        return Err(ApiError::not_found("Value"));
    }
    Ok(Json(json!({ "message": "Value deleted" })))
}

/// GET /api/size-charts/:id
pub async fn get_size_chart(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Size chart")?;
    let row = with_tenant(&state.db, tenant_id, read_opts_pub(), |conn| {
        Box::pin(async move { repo::get_simple(conn, tenant_id, SimpleTable::SizeChart, id).await })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Size chart"))?;
    Ok(Json(row))
}

/// POST /api/size-charts
pub async fn create_size_chart(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let created = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            rw::insert_row(
                conn,
                "\"SizeChart\"",
                tenant_id,
                &body,
                SIZE_CHART_COLS,
                true,
            )
            .await
        })
    })
    .await?;
    Ok(Json(created))
}

/// PUT /api/size-charts/:id
pub async fn update_size_chart(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    patch_simple(
        &state,
        &ctx,
        "\"SizeChart\"",
        "Size chart",
        &id,
        body,
        SIZE_CHART_COLS,
    )
    .await
}

/// DELETE /api/size-charts/:id
pub async fn delete_size_chart(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Size chart")?;
    let deleted = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(
            async move { repo::delete_simple(conn, tenant_id, SimpleTable::SizeChart, id).await },
        )
    })
    .await?;
    if !deleted {
        return Err(ApiError::not_found("Size chart"));
    }
    Ok(Json(json!({ "message": "Size chart deleted" })))
}

/// POST /api/combos {.., items:[{productId,quantity}]}
pub async fn create_combo(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let created = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            if let Some(slug) = body.get("slug").and_then(Value::as_str) {
                let taken: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM \"Combo\" WHERE tenant_id=$1::uuid AND slug=$2)",
                )
                .bind(tenant_id)
                .bind(slug)
                .fetch_one(&mut *conn)
                .await
                .map_err(super::repo::db_err_pub)?;
                if taken {
                    return Err(ApiError::slug_exists());
                }
            }
            let row = rw::insert_row(conn, "\"Combo\"", tenant_id, &body, COMBO_COLS, true).await?;
            let cid = row["id"]
                .as_str()
                .unwrap_or_default()
                .parse::<Uuid>()
                .unwrap_or_default();
            if let Some(items) = body.get("items").and_then(Value::as_array) {
                rw::replace_combo_items(conn, tenant_id, cid, items).await?;
            }
            rw::combo_with_items(conn, tenant_id, cid)
                .await
                .map(|r| r.unwrap_or(row))
        })
    })
    .await?;
    Ok(Json(created))
}

/// PUT /api/combos/:id
pub async fn update_combo(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<WriteBody>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Combo")?;
    let updated = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            let row = rw::patch_row(conn, "\"Combo\"", tenant_id, id, &body, COMBO_COLS).await?;
            if row.is_none() {
                return Ok(None);
            }
            if let Some(items) = body.get("items").and_then(Value::as_array) {
                rw::replace_combo_items(conn, tenant_id, id, items).await?;
            }
            rw::combo_with_items(conn, tenant_id, id).await
        })
    })
    .await?
    .ok_or_else(|| ApiError::not_found("Combo"))?;
    Ok(Json(updated))
}

/// DELETE /api/combos/:id
pub async fn delete_combo(
    State(state): State<CatalogState>,
    ctx: Option<Extension<TenantContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let tenant_id = tenant_uuid_pub(&ctx)?;
    let id = parse_id(&id, "Combo")?;
    let deleted = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move { repo::delete_simple(conn, tenant_id, SimpleTable::Combo, id).await })
    })
    .await?;
    if !deleted {
        return Err(ApiError::not_found("Combo"));
    }
    Ok(Json(json!({ "message": "Combo deleted" })))
}
