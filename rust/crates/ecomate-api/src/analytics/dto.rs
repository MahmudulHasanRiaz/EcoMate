//! Analytics/dashboard request shapes + Node error mapping.

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde::Deserialize;
use serde_json::Value;

/// Date-range query shared by analytics + dashboard reads.
/// Node: `@Query('startDate')` / `@Query('endDate')` raw strings,
/// resolved server-side to Dhaka days (never client boundaries).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct RangeQuery {
    /// Dhaka date-only or ISO datetime, optional.
    #[serde(rename = "startDate")]
    pub start_date: Option<String>,
    /// Dhaka date-only or ISO datetime, optional.
    #[serde(rename = "endDate")]
    pub end_date: Option<String>,
    /// Top-products limit (Node parseInt, default 10, clamped 1..=100).
    pub limit: Option<String>,
    /// Phase 7 source EcoMate Website filter (flag-gated;
    /// ignored dark, validated uuid when the flag is on).
    #[serde(rename = "websiteId")]
    pub website_id: Option<String>,
    /// Business-analytics preset (by-website report range).
    pub preset: Option<String>,
}

/// API error: Node-shaped body `{statusCode,message,error,timestamp,path}`.
#[derive(Debug)]
pub struct ApiError(pub HttpError);

impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(_: sqlx::Error) -> Self {
        Self(HttpError::internal())
    }
}

impl From<HttpError> for ApiError {
    fn from(e: HttpError) -> Self {
        Self(e)
    }
}

impl ApiError {
    /// Node InternalServerErrorException with the endpoint's exact
    /// message (dashboard service catch blocks).
    pub fn failed(message: &str) -> Self {
        Self(HttpError::new(500, message.to_string()))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string());
        (status, Json(self.0.body("/", &ts))).into_response()
    }
}

/// Handler result alias.
pub type HandlerResult = Result<Json<Value>, ApiError>;
