//! Features handlers: Node role gates (READ for reads, WRITE =
//! SUPERADMIN+BILLING for mutations), real SQL via PlatformState
//! audit tx. Kind emitted in API vocabulary (initial/add-on).

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::{Value, json};

use super::dto::{
    bad, kind_api, kind_db, parse_bulk_kind, parse_convert, parse_patch, validate_kind,
};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;

fn shape(mut row: Value) -> Value {
    if let Some(kind) = row["kind"].as_str().map(str::to_string) {
        row["kind"] = json!(kind_api(&kind));
    }
    row
}

fn not_found() -> ApiError {
    ApiError(HttpError::not_found("Feature not found"))
}

/// List query (Node kind/category/search).
#[derive(Deserialize)]
pub struct KindQuery {
    kind: Option<String>,
    category: Option<String>,
    search: Option<String>,
}

/// GET /api/features?kind=initial|add-on&category=&search=
pub async fn list_features(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<KindQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    validate_kind(q.kind.as_deref()).map_err(|m| ApiError(HttpError::bad_request(m)))?;
    let kind = q.kind.as_deref().and_then(kind_db);
    let category = q.category.clone();
    let search = q.search.clone();
    let rows = state
        .read(&op, "features.read", |conn| {
            Box::pin(async move {
                repo::list_features(conn, kind, category.as_deref(), search.as_deref()).await
            })
        })
        .await?;
    Ok(Json(Value::Array(rows.into_iter().map(shape).collect())))
}

/// GET /api/features/{key}
pub async fn detail_feature(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(key): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let (row, plans) = state
        .read(&op, "features.read", |conn| {
            Box::pin(async move {
                let row = repo::feature_by_key(conn, &key).await?;
                let plans = if row.is_some() {
                    repo::feature_plans(conn, &key).await?
                } else {
                    Vec::new()
                };
                Ok::<_, ApiError>((row, plans))
            })
        })
        .await?;
    match row {
        Some(row) => {
            let mut detail = shape(row);
            detail["plans"] = Value::Array(plans);
            Ok(Json(detail))
        }
        None => Err(not_found()),
    }
}

/// PATCH /api/features/{key} (WRITE_ROLES).
pub async fn update_feature(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(key): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let patch = parse_patch(&body)?;
    let row = state
        .write(&op, "features.write", |conn| {
            Box::pin(async move { repo::update_feature(conn, &key, &patch).await })
        })
        .await?;
    match row {
        Some(row) => Ok(Json(shape(row))),
        None => Err(not_found()),
    }
}

/// POST /api/features/bulk-kind (WRITE_ROLES), atomic.
pub async fn bulk_kind(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let items = parse_bulk_kind(&body)?;
    let kind = items
        .first()
        .map(|(_, kind)| kind_api(kind))
        .unwrap_or("initial");
    let (requested, changed) = state
        .write(&op, "features.write", |conn| {
            Box::pin(async move { repo::bulk_kind(conn, &items).await })
        })
        .await?;
    // Node envelope: {kind, requested, updated, keys}.
    Ok(Json(json!({
        "kind": kind,
        "requested": requested,
        "updated": changed.len(),
        "keys": changed,
    })))
}

/// POST /api/features/{key}/convert-to-addon (WRITE_ROLES).
/// Node parity: dryRun defaults true (preview only, no writes);
/// already converted = 409; execute returns the Node envelope
/// and pushes an entitlement refresh.
pub async fn convert_to_addon(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(key): Path<String>,
    body: Option<Json<Value>>,
) -> HandlerResult {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let body = body.map(|Json(v)| v).unwrap_or_else(|| json!({}));
    let dto = parse_convert(&body)?;
    if key.trim().is_empty() {
        return Err(bad("key should not be empty"));
    }
    let dry_run = dto.dry_run;
    let purpose = if dry_run {
        "features.convert-to-addon.dry-run"
    } else {
        "features.convert-to-addon"
    };
    let out = state
        .write(&op, purpose, |conn| {
            Box::pin(async move { repo::convert_to_addon(conn, &key, &dto).await })
        })
        .await?;
    if !dry_run {
        // Node pushRefresh('*') after execute; best-effort.
        let _ = crate::proxy::push_entitlement_refresh().await;
    }
    Ok(Json(out))
}
