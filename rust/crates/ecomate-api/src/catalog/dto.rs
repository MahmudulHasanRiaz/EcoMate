//! Catalog request shapes + API error mapping (Node HTTP contract).

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde::Deserialize;
use serde_json::Value;

/// Staff marker extension: session guard (later lane) inserts this;
/// absent = public caller (Node `isStaffUser`: role present, not
/// 'customer'). Public product payloads are stripped.
#[derive(Debug, Clone, Copy)]
pub struct StaffContext(pub bool);

/// API error: Node-shaped body `{statusCode,message,error,timestamp,path}`.
#[derive(Debug)]
pub struct ApiError(pub HttpError);

impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        // Internals hidden exactly as Node unhandled path.
        Self(HttpError::internal())
    }
}

impl From<HttpError> for ApiError {
    fn from(e: HttpError) -> Self {
        Self(e)
    }
}

impl ApiError {
    /// 404 with Node message.
    pub fn not_found(entity: &str) -> Self {
        Self(HttpError::not_found(format!("{entity} not found")))
    }
    /// 409 slug conflict (Node exact message).
    pub fn slug_exists() -> Self {
        Self(HttpError::conflict("Slug already exists"))
    }
    /// Render with request path + UTC ISO-8601 millis timestamp.
    pub fn into_response_with_path(self, path: &str) -> Response {
        let status =
            StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string());
        (status, Json(self.0.body(path, &ts))).into_response()
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        // Path injected by error-rendering middleware in router lane;
        // default keeps Node shape with root path.
        self.into_response_with_path("/")
    }
}

/// Product list query (Node products.controller findAll params).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProductListQuery {
    /// Page number (offset path).
    pub page: Option<i64>,
    /// Page size (clamped in domain).
    pub per_page: Option<i64>,
    /// Free-text search over name/slug/sku.
    pub search: Option<String>,
    /// Product type filter.
    pub r#type: Option<String>,
    /// Category id filter (includes descendant categories).
    pub category_id: Option<String>,
    /// Category slug filter — the storefront archive sends
    /// `?category=<slug>`; without this field serde dropped it and
    /// every category page listed the whole catalogue. Includes
    /// descendant categories, like `category_id`.
    pub category: Option<String>,
    /// Brand slug filter.
    pub brand_slug: Option<String>,
    /// Minimum effective price.
    pub min_price: Option<f64>,
    /// Maximum effective price.
    pub max_price: Option<f64>,
    /// Active filter ('true'/'false').
    pub is_active: Option<String>,
    /// Featured filter ('true'/'false').
    pub is_featured: Option<String>,
    /// Comma-separated ids (Node caps at 200).
    pub ids: Option<String>,
    /// Sort key (allowlisted in domain).
    pub sort: Option<String>,
    /// Sort order ('asc'/'desc').
    pub order: Option<String>,
    /// Stock filter ('true'/'false').
    pub has_stock: Option<String>,
    /// Status filter ('active'/'draft').
    pub status: Option<String>,
}

/// Generic catalog write body: validated per-module in handlers,
/// unknown fields ignored as Node ValidationPipe whitelist does
/// (exact whitelist behaviour labelled unknown until golden pass).
pub type WriteBody = Value;
