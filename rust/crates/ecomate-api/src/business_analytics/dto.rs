//! Business-analytics DTOs (analytics-filter.dto.ts) + error.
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
#[allow(dead_code)]
pub type HandlerResult = Result<Json<Value>, ApiError>;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterQuery {
    pub preset: Option<String>,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub granularity: Option<String>,
    pub source: Option<String>,
}
pub fn validate(q: &FilterQuery) -> Result<(), ApiError> {
    if let Some(p) = &q.preset
        && ![
            "today",
            "yesterday",
            "last_7_days",
            "last_30_days",
            "this_month",
            "this_quarter",
            "this_year",
            "custom",
        ]
        .contains(&p.as_str())
    {
        return Err(ApiError::bad(
            "preset must be one of the following values: today, yesterday, last_7_days, last_30_days, this_month, this_quarter, this_year, custom",
        ));
    }
    for (v, n) in [(&q.start_date, "startDate"), (&q.end_date, "endDate")] {
        if let Some(d) = v {
            let ok = d.len() == 10
                && d.as_bytes()[4] == b'-'
                && d.as_bytes()[7] == b'-'
                && d.chars().filter(|c| *c != '-').all(|c| c.is_ascii_digit());
            if !ok {
                return Err(ApiError::bad(format!("{n} must be YYYY-MM-DD")));
            }
        }
    }
    if let Some(g) = &q.granularity
        && !["hour", "day", "week", "month"].contains(&g.as_str())
    {
        return Err(ApiError::bad(
            "granularity must be one of the following values: hour, day, week, month",
        ));
    }
    if let Some(s) = &q.source
        && !["POS", "ECOMMERCE", "MANUAL"].contains(&s.as_str())
    {
        return Err(ApiError::bad(
            "source must be one of the following values: POS, ECOMMERCE, MANUAL",
        ));
    }
    Ok(())
}
#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn v() {
        assert!(validate(&FilterQuery::default()).is_ok());
        assert!(
            validate(&FilterQuery {
                preset: Some("x".into()),
                ..Default::default()
            })
            .is_err()
        );
    }
}
