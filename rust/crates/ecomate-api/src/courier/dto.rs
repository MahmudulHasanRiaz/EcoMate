//! Courier DTO shapes (Node courier-manager controller bodies).

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde::Deserialize;
use serde_json::Value;

/// Handler error: Node `{...payload,timestamp,path}` contract.
#[derive(Debug)]
pub struct ApiError(pub HttpError);
impl From<DbError> for ApiError {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self(HttpError::new(501, m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m.into()))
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

/// PATCH credentials/{courier}/enabled body.
#[derive(Debug, Deserialize)]
pub(crate) struct UpdateCourierEnabledDto {
    pub enabled: bool,
}

/// PUT default-note body.
#[derive(Debug, Deserialize)]
pub(crate) struct DefaultNoteDto {
    pub note: Option<String>,
}

/// POST accounts/{courier} + PUT accounts/{id} body.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountDto {
    pub label: Option<String>,
    pub name: Option<String>,
    pub credentials: Option<Value>,
    pub mode: Option<String>,
    pub enabled: Option<bool>,
    pub is_default: Option<bool>,
}

/// POST/PUT channel-assignments body.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssignmentDto {
    pub courier: Option<String>,
    pub account_id: Option<String>,
    pub channel_kind: Option<String>,
    pub channel_ref_id: Option<String>,
    pub channel_name: Option<String>,
    pub separate_store_shop_id: Option<String>,
    pub replace: Option<bool>,
}

/// POST credential-sets body (Steadfast hybrid sets).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CredentialSetDto {
    pub label: Option<String>,
    pub api_key: Option<String>,
    pub secret_key: Option<String>,
    pub webhook_secret: Option<String>,
    pub is_default: Option<bool>,
}

/// POST dispatch/{courier} body.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DispatchDto {
    pub order_ids: Option<Vec<String>>,
}

/// List query.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ListQuery {
    pub courier: Option<String>,
    pub order_id: Option<String>,
    pub outcome: Option<String>,
    pub limit: Option<String>,
    pub phone: Option<String>,
}
