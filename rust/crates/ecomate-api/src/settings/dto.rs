//! Settings DTOs + error (Node dto shapes, wave 13).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde::Deserialize;
use serde_json::Value;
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
    pub fn not_found(m: impl Into<String>) -> Self {
        Self(HttpError::not_found(m.into()))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
    }
    pub fn forbidden(m: impl Into<String>) -> Self {
        Self(HttpError::forbidden(m))
    }
    pub fn not_impl(m: impl Into<String>) -> Self {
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

/// Landing create/update body (full Node DTO fields).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandingPageDto {
    pub title: Option<String>,
    pub slug: Option<String>,
    pub page_type: Option<String>,
    pub template_id: Option<Option<String>>,
    pub sections: Option<Value>,
    pub custom_html: Option<String>,
    pub custom_css: Option<String>,
    pub custom_js: Option<String>,
    pub product_ids: Option<Value>,
    pub combo_ids: Option<Value>,
    pub tracking_json: Option<Value>,
    /// Phase 7 EcoMate Website assignment: absent = unchanged
    /// (update) / unassigned (create); null = works without a
    /// website; uuid = that website. Flag-gated in handlers.
    #[serde(default, deserialize_with = "present_option")]
    pub website_id: Option<Option<String>>,
}

/// Deserialize distinguishing absent from explicit null.
fn present_option<'de, D>(d: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(d).map(Some)
}
#[derive(Debug, Default, Deserialize)]
pub struct SmtpTestDto {
    pub to: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthProviderDto {
    pub is_enabled: Option<bool>,
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockSettingsDto {
    pub phone_order_restriction: Option<RestrictionDto>,
    pub ip_order_restriction: Option<RestrictionDto>,
    pub auto_block: Option<AutoBlockDto>,
    pub wordpress_companion: Option<WpCompanionDto>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestrictionDto {
    pub max_orders: Option<f64>,
    pub time_window_minutes: Option<f64>,
    pub block_duration_minutes: Option<f64>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoBlockDto {
    pub failed_login_threshold: Option<f64>,
    pub failed_login_window_minutes: Option<f64>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WpCompanionDto {
    pub order_restriction: Option<WpRestrictionDto>,
    pub cod_ceiling: Option<WpCodCeilingDto>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WpRestrictionDto {
    pub mode: Option<String>,
    pub max_orders: Option<f64>,
    pub time_window_minutes: Option<f64>,
    pub message: Option<String>,
    pub support_phone: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WpCodCeilingDto {
    pub max_amount: Option<f64>,
}
