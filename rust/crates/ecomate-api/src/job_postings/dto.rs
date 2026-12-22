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
pub struct PublicQuery {
    pub department: Option<String>,
    #[serde(rename = "type")]
    pub employment_type: Option<String>,
    pub location: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminQuery {
    pub status: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostingBody {
    pub title: Option<String>,
    pub department_id: Option<String>,
    pub designation_id: Option<String>,
    pub location: Option<String>,
    pub employment_type: Option<String>,
    pub salary_min: Option<i64>,
    pub salary_max: Option<i64>,
    pub salary_display: Option<String>,
    pub description: Option<String>,
    pub requirements: Option<String>,
    pub responsibilities: Option<String>,
    pub benefits: Option<Vec<String>>,
    pub deadline: Option<String>,
    pub status: Option<String>,
    pub sort_order: Option<i64>,
}

pub fn to_page(v: &Option<String>) -> i64 {
    v.as_deref()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(1)
}
pub fn to_per_page(v: &Option<String>) -> i64 {
    match v.as_deref().and_then(|s| s.parse::<i64>().ok()) {
        Some(n) if n > 0 => n.min(100),
        _ => 20,
    }
}
/// Node slugify(title).
pub fn slugify(title: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in title.trim().to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            if dash && !out.is_empty() {
                out.push('-');
            }
            dash = false;
            out.push(c);
        } else {
            dash = true;
        }
    }
    if out.is_empty() { "job".into() } else { out }
}
pub fn validate(body: &PostingBody, create: bool) -> Result<(), ApiError> {
    if create {
        if body.title.as_deref().unwrap_or("").is_empty() {
            return Err(ApiError::bad("title should not be empty"));
        }
        if body.location.as_deref().unwrap_or("").is_empty() {
            return Err(ApiError::bad("location should not be empty"));
        }
        if body.description.as_deref().unwrap_or("").is_empty() {
            return Err(ApiError::bad("description should not be empty"));
        }
    }
    if let Some(t) = &body.employment_type
        && !matches!(
            t.as_str(),
            "Full-time" | "Part-time" | "Contract" | "Internship"
        )
    {
        return Err(ApiError::bad(
            "employmentType must be one of the following values: Full-time, Part-time, Contract, Internship",
        ));
    }
    if let Some(s) = &body.status
        && !matches!(s.as_str(), "DRAFT" | "PUBLISHED" | "CLOSED")
    {
        return Err(ApiError::bad(
            "status must be one of the following values: DRAFT, PUBLISHED, CLOSED",
        ));
    }
    if body.salary_min.is_some_and(|v| v < 0) || body.salary_max.is_some_and(|v| v < 0) {
        return Err(ApiError::bad("salary must not be less than 0"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn slug_and_page() {
        assert_eq!(slugify("Senior Sales Executive!"), "senior-sales-executive");
        assert_eq!(slugify("  --  "), "job");
        assert_eq!(slugify("ঢাকা Manager"), "manager");
        assert_eq!(to_page(&Some("0".into())), 1);
        assert_eq!(to_per_page(&Some("500".into())), 100);
        assert_eq!(to_per_page(&None), 20);
    }
}
