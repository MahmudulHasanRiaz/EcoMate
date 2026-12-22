//! Marketing DTOs + error (Node dto/marketing.dto.ts).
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
impl From<HttpError> for ApiError {
    fn from(e: HttpError) -> Self {
        Self(e)
    }
}
impl ApiError {
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self(HttpError::new(501, m))
    }
    pub fn not_found_msg(m: &str) -> Self {
        Self(HttpError::not_found(m.to_string()))
    }
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self(HttpError::conflict(m))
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

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub connection_id: Option<String>,
    pub include_inactive: Option<String>,
    pub include_disconnected: Option<String>,
    pub ad_account_id: Option<String>,
    pub status: Option<String>,
    pub search: Option<String>,
    pub from_date: Option<String>,
    pub to_date: Option<String>,
    pub campaign_id: Option<String>,
    pub utm_campaign: Option<String>,
    pub level: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConnection {
    pub name: Option<String>,
    pub access_token: Option<String>,
    pub refresh_token: Option<String>,
    pub token_expiry: Option<String>,
    pub provider_user_id: Option<String>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddAdAccount {
    pub connection_id: String,
    pub provider_account_id: String,
    pub name: String,
    pub currency: Option<String>,
    pub timezone: Option<String>,
    pub status: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAdAccount {
    pub name: Option<String>,
    pub status: Option<String>,
    pub is_active: Option<bool>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCampaign {
    pub name: Option<String>,
    pub is_archived: Option<bool>,
}
#[derive(Debug, Deserialize)]
pub struct AssignProducts {
    #[serde(rename = "productIds")]
    pub product_ids: Vec<String>,
}
#[derive(Debug, Default, Deserialize)]
pub struct AssignSingle {
    #[serde(rename = "productId")]
    pub product_id: Option<String>,
}
#[derive(Debug, Deserialize)]
pub struct Alias {
    #[serde(rename = "utmValue")]
    pub utm_value: String,
    #[serde(rename = "campaignId")]
    pub campaign_id: String,
}
#[derive(Debug, Deserialize)]
pub struct SetAliases {
    pub aliases: Vec<Alias>,
}
