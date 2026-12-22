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

#[derive(Debug, Clone, Deserialize)]
pub struct Social {
    pub platform: Option<String>,
    pub url: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocationBody {
    pub name: Option<String>,
    #[serde(rename = "type")]
    pub loc_type: Option<String>,
    pub address: Option<String>,
    pub city: Option<String>,
    pub district: Option<String>,
    pub phone: Option<String>,
    pub email: Option<String>,
    pub hours: Option<String>,
    pub map_url: Option<String>,
    pub socials: Option<Vec<Social>>,
    pub photo: Option<String>,
    pub coming_soon: Option<bool>,
    pub opening_date: Option<String>,
    pub is_active: Option<bool>,
    pub sort_order: Option<i64>,
}

/// Node google-maps-url.ts isGoogleMapsUrl.
pub fn is_google_maps_url(value: &str) -> bool {
    let Some(rest) = value
        .strip_prefix("https://")
        .or_else(|| value.strip_prefix("http://"))
    else {
        return false;
    };
    let (host, path) = match rest.split_once('/') {
        Some((h, p)) => (h.to_lowercase(), format!("/{p}")),
        None => (rest.to_lowercase(), "/".to_string()),
    };
    let host = host.split(':').next().unwrap_or("");
    if host == "maps.app.goo.gl" || host == "maps.google.com" {
        return true;
    }
    if host == "google.com" || host.ends_with(".google.com") {
        return path == "/maps" || path.starts_with("/maps/");
    }
    false
}

pub fn validate(body: &LocationBody, create: bool) -> Result<(), ApiError> {
    if create {
        if body.name.as_deref().unwrap_or("").is_empty() {
            return Err(ApiError::bad("name should not be empty"));
        }
        if body.address.as_deref().unwrap_or("").is_empty() {
            return Err(ApiError::bad("address should not be empty"));
        }
        if body.loc_type.is_none() {
            return Err(ApiError::bad(
                "type must be one of the following values: SHOWROOM, BRANCH, OFFICE",
            ));
        }
    }
    if let Some(t) = &body.loc_type
        && !matches!(t.as_str(), "SHOWROOM" | "BRANCH" | "OFFICE")
    {
        return Err(ApiError::bad(
            "type must be one of the following values: SHOWROOM, BRANCH, OFFICE",
        ));
    }
    if let Some(m) = &body.map_url
        && !m.is_empty()
        && !is_google_maps_url(m)
    {
        return Err(ApiError::bad(
            "mapUrl must be a valid Google Maps link (maps.app.goo.gl or google.com/maps)",
        ));
    }
    if let Some(s) = body.sort_order
        && s < 0
    {
        return Err(ApiError::bad("sortOrder must not be less than 0"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn maps_url() {
        assert!(is_google_maps_url("https://maps.app.goo.gl/abc"));
        assert!(is_google_maps_url("https://www.google.com/maps/place/x"));
        assert!(is_google_maps_url("https://maps.google.com/?q=x"));
        assert!(!is_google_maps_url("https://www.google.com/search?q=x"));
        assert!(!is_google_maps_url("https://evil.com/maps"));
        assert!(!is_google_maps_url("not a url"));
    }
}
