//! DTOs + error (Node dto/create-plan-change-request.dto.ts).
//! Tenant subscription owns NO local data: every route proxies
//! the platform API (tenant-subscription.service.ts), so after
//! Node-exact validation each handler is an honest 501 naming
//! the platform leg.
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
use uuid::Uuid;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePlanChangeRequestBody {
    pub target_plan_id: Option<String>,
    pub note: Option<String>,
    pub add_on_ids: Option<Vec<String>>,
    pub coupon_code: Option<String>,
}

/// Nest ParseUUIDPipe message.
pub fn parse_uuid(v: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(v).map_err(|_| ApiError::bad("Validation failed (uuid is expected)"))
}

/// CreatePlanChangeRequestDto class-validator rules.
pub fn validate_create(body: &CreatePlanChangeRequestBody) -> Result<(), ApiError> {
    match &body.target_plan_id {
        Some(id) if Uuid::parse_str(id).is_ok() => {}
        _ => return Err(ApiError::bad("targetPlanId must be a UUID")),
    }
    if let Some(n) = &body.note
        && n.chars().count() > 500
    {
        return Err(ApiError::bad(
            "note must be shorter than or equal to 500 characters",
        ));
    }
    if let Some(ids) = &body.add_on_ids {
        for id in ids {
            if Uuid::parse_str(id).is_err() {
                return Err(ApiError::bad("each value in addOnIds must be a UUID"));
            }
        }
    }
    if let Some(c) = &body.coupon_code
        && c.chars().count() > 30
    {
        return Err(ApiError::bad(
            "couponCode must be shorter than or equal to 30 characters",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn create_rules() {
        let ok = CreatePlanChangeRequestBody {
            target_plan_id: Some("550e8400-e29b-41d4-a716-446655440000".into()),
            note: None,
            add_on_ids: Some(vec!["550e8400-e29b-41d4-a716-446655440001".into()]),
            coupon_code: Some("SAVE".into()),
        };
        assert!(validate_create(&ok).is_ok());
        let bad = CreatePlanChangeRequestBody {
            add_on_ids: Some(vec!["nope".into()]),
            ..ok
        };
        assert!(validate_create(&bad).is_err());
        assert!(validate_create(&CreatePlanChangeRequestBody::default()).is_err());
    }
}
