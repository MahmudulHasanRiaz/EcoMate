//! Channel-entities DTOs (Node channel-entities.dto.ts) + error.
//! Double-Option fields preserve Node clean() semantics: absent =
//! undefined (stripped), explicit null / "" = null.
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
pub type OptStr = Option<Option<String>>;
pub type OptBool = Option<Option<bool>>;

/// Node clean()/blank(): absent stays absent; ""/null -> Some(None).
pub fn clean(v: &OptStr) -> Option<Option<String>> {
    match v {
        None => None,
        Some(None) => Some(None),
        Some(Some(s)) if s.is_empty() => Some(None),
        Some(Some(s)) => Some(Some(s.clone())),
    }
}

pub const MESSAGING_PLATFORMS: [&str; 6] = [
    "facebook",
    "instagram",
    "whatsapp",
    "tiktok",
    "telegram",
    "threads",
];
pub const POS_ROLES: [&str; 4] = ["POS_ADMIN", "POS_MANAGER", "POS_CASHIER", "POS_SALESMAN"];

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateEntity {
    pub channel: Option<String>,
    pub platform: OptStr,
    pub name: OptStr,
    pub username: OptStr,
    pub link: OptStr,
    pub phone: OptStr,
    pub address: OptStr,
    pub note: OptStr,
    pub logo_url: OptStr,
    pub icon: OptStr,
    pub is_active: OptBool,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateEntity {
    pub platform: OptStr,
    pub name: OptStr,
    pub username: OptStr,
    pub link: OptStr,
    pub phone: OptStr,
    pub address: OptStr,
    pub note: OptStr,
    pub logo_url: OptStr,
    pub icon: OptStr,
    pub is_active: OptBool,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreateShowroom {
    pub name: OptStr,
    pub warehouse_id: Option<String>,
    pub address: OptStr,
    pub city: OptStr,
    pub phone: OptStr,
    pub hours: OptStr,
    pub logo_url: OptStr,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateShowroom {
    pub name: OptStr,
    pub address: OptStr,
    pub city: OptStr,
    pub phone: OptStr,
    pub hours: OptStr,
    pub logo_url: OptStr,
    pub is_active: OptBool,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AssignStaff {
    pub user_id: Option<String>,
    pub roles: Option<Vec<String>>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Terminal {
    pub name: OptStr,
    pub device: OptStr,
    pub printer: OptStr,
    pub cash_drawer: OptStr,
    pub barcode_scanner: OptStr,
    pub card_machine: OptStr,
    pub offline_selling: OptBool,
    pub shift: OptStr,
    pub is_active: OptBool,
}
pub type UpdateTerminal = Terminal;
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Heartbeat {
    pub offline_queue_count: Option<i64>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DayClose {
    pub date: Option<String>,
    pub closing_balance: Option<f64>,
    pub notes: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct EntitiesQuery {
    pub channel: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct DayCloseQuery {
    pub date: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ReportQuery {
    pub from: Option<String>,
    pub to: Option<String>,
    pub staff_id: Option<String>,
    pub payment: Option<String>,
}
