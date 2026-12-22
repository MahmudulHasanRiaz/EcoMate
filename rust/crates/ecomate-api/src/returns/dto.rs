//! DTOs + error (Node dto/*.ts).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde_json::Value;

#[derive(Debug)]
pub struct ApiError(pub HttpError);
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
#[allow(dead_code)]
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
    }
    pub fn unauthorized(m: impl Into<String>) -> Self {
        Self(HttpError::unauthorized(m))
    }
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self(HttpError::new(501, m))
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.0.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into());
        (status, Json(self.0.body("/", &ts))).into_response()
    }
}
pub type HandlerResult = Result<Json<Value>, ApiError>;

use serde::Deserialize;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    pub order_id: Option<String>,
    pub status: Option<String>,
    #[serde(rename = "type")]
    pub return_type: Option<String>,
    pub source: Option<String>,
    pub courier: Option<String>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub exchange_order_id: Option<String>,
    pub search: Option<String>,
    pub page: Option<String>,
    pub limit: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkRefundBody {
    pub refund_id: Option<String>,
}

pub fn escape_like(v: &str) -> String {
    v.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// Node wall(): ISO instant -> UTC wall-time text for TIMESTAMP(3).
pub fn wall(iso: &str) -> Option<String> {
    let parsed =
        time::OffsetDateTime::parse(iso, &time::format_description::well_known::Rfc3339).ok()?;
    let utc = parsed.to_offset(time::UtcOffset::UTC);
    utc.format(&time::macros::format_description!(
        "[year]-[month]-[day] [hour]:[minute]:[second].[subsecond digits:3]"
    ))
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wall_and_escape() {
        assert_eq!(
            wall("2026-12-22T06:00:00+06:00").as_deref(),
            Some("2026-12-22 00:00:00.000")
        );
        assert_eq!(escape_like("a%b_c"), "a\\%b\\_c");
    }
}
