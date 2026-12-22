//! Thin courier handlers (Node courier.service.ts search/summary).
use super::dto::*;
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, DbPool, TxOptions, with_tenant};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

#[derive(Clone)]
pub struct CourierExtraState {
    pub db: Arc<DbPool>,
}

fn tenant(ctx: &Option<Extension<TenantContext>>) -> Result<Uuid, ApiError> {
    ctx.as_ref()
        .and_then(|Extension(c)| c.tenant_id.parse().ok())
        .ok_or_else(|| ApiError(HttpError::forbidden("Tenant context required")))
}

#[derive(Debug, Default, Deserialize)]
pub struct PhoneQuery {
    pub phone: Option<String>,
}

const BASE_URL: &str = "https://dash.hoorin.com/api/courier";

/// Node search -> GET {BASE}/api, summary -> GET {BASE}/sheet,
/// both ?apiKey=..&searchTerm=phone. Missing key = 503, provider
/// non-2xx / transport / bad JSON = 502 (Node messages verbatim).
async fn hoorin(
    s: &CourierExtraState,
    ctx: &Option<Extension<TenantContext>>,
    q: &PhoneQuery,
    summary: bool,
) -> HandlerResult {
    let phone = match q.phone.as_deref() {
        Some(p) if !p.is_empty() => p.to_string(),
        _ => return Err(ApiError::bad("Phone number required")),
    };
    let t = tenant(ctx)?;
    let api_key = with_tenant(
        &s.db,
        t,
        TxOptions {
            access_mode: AccessMode::ReadOnly,
            ..Default::default()
        },
        |conn| Box::pin(async move { repo::hoorin_api_key(conn, t).await }),
    )
    .await?
    .filter(|k| !k.is_empty())
    .ok_or_else(|| ApiError(HttpError::new(503, "Hoorin API key not configured")))?;
    let fail_msg = if summary {
        "Failed to fetch courier summary"
    } else {
        "Failed to fetch courier data"
    };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|_| ApiError(HttpError::new(502, fail_msg)))?;
    let path = if summary { "sheet" } else { "api" };
    let url = format!(
        "{BASE_URL}/{path}?apiKey={}&searchTerm={}",
        encode_uri_component(&api_key),
        encode_uri_component(&phone)
    );
    let res = client
        .get(&url)
        .send()
        .await
        .map_err(|_| ApiError(HttpError::new(502, fail_msg)))?;
    if !res.status().is_success() {
        return Err(ApiError(HttpError::new(
            502,
            format!("Hoorin API error: {}", res.status().as_u16()),
        )));
    }
    let data: Value = res
        .json()
        .await
        .map_err(|_| ApiError(HttpError::new(502, fail_msg)))?;
    Ok(Json(data))
}

pub async fn search(
    State(s): State<CourierExtraState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PhoneQuery>,
) -> HandlerResult {
    hoorin(&s, &ctx, &q, false).await
}

pub async fn summary(
    State(s): State<CourierExtraState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<PhoneQuery>,
) -> HandlerResult {
    hoorin(&s, &ctx, &q, true).await
}
