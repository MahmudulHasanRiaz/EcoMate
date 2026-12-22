//! DTOs + error + pure logic (Node dto/update-job-application
//! .dto.ts, cv-file.ts, service transitions/paging).
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use ecomate_core::error::HttpError;
use ecomate_db::DbError;
use serde::{Deserialize, Deserializer};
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
    pub fn forbidden(m: impl Into<String>) -> Self {
        Self(HttpError::forbidden(m))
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

pub fn double_option<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(de).map(Some)
}

pub const STATUSES: [&str; 5] = ["NEW", "SHORTLISTED", "INTERVIEW", "REJECTED", "HIRED"];

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBody {
    pub status: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub internal_note: Option<Option<String>>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    pub job_id: Option<String>,
    pub status: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
}

pub fn validate_update(body: &UpdateBody) -> Result<(), ApiError> {
    if let Some(status) = &body.status
        && !STATUSES.contains(&status.as_str())
    {
        return Err(ApiError::bad(
            "status must be one of the following values: NEW, SHORTLISTED, INTERVIEW, REJECTED, HIRED",
        ));
    }
    if let Some(Some(note)) = &body.internal_note
        && note.chars().count() > 5000
    {
        return Err(ApiError::bad(
            "internalNote must be shorter than or equal to 5000 characters",
        ));
    }
    Ok(())
}

/// Node ALLOWED_TRANSITIONS; REJECTED/HIRED terminal.
pub fn transition_allowed(from: &str, to: &str) -> bool {
    match from {
        "NEW" => matches!(to, "SHORTLISTED" | "REJECTED"),
        "SHORTLISTED" => matches!(to, "INTERVIEW" | "REJECTED"),
        "INTERVIEW" => matches!(to, "HIRED" | "REJECTED"),
        _ => false,
    }
}

fn parse_int_js(s: &str) -> Option<i64> {
    let s = s.trim_start();
    let (sign, rest) = match s.strip_prefix('-') {
        Some(r) => (-1i64, r),
        None => (1, s.strip_prefix('+').unwrap_or(s)),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse::<i64>().ok().map(|n| sign * n)
    }
}

/// Node toPage/toPerPage.
pub fn to_page(value: Option<&str>) -> i64 {
    match value.and_then(parse_int_js) {
        Some(n) if n > 0 => n,
        _ => 1,
    }
}
pub fn to_per_page(value: Option<&str>) -> i64 {
    match value.and_then(parse_int_js) {
        Some(n) if n > 0 => n.min(100),
        _ => 20,
    }
}

/// Node cv-file.ts sanitizeCvOriginalName.
#[allow(dead_code)] // CV storage leg (501) helpers, tested
pub fn sanitize_cv_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("cv");
    // Node regex replaces each run of disallowed chars with one '_'.
    let mut cleaned = String::new();
    let mut in_bad_run = false;
    for c in base.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-' | '(' | ')' | ' ') {
            cleaned.push(c);
            in_bad_run = false;
        } else if !in_bad_run {
            cleaned.push('_');
            in_bad_run = true;
        }
    }
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "cv".to_string()
    } else {
        trimmed.to_string()
    }
}

#[allow(dead_code)] // CV storage leg (501) helpers, tested
fn ext_of(key: &str) -> String {
    let base = key.rsplit('/').next().unwrap_or(key);
    match base.rfind('.') {
        Some(i) if i > 0 => base[i..].to_lowercase(),
        _ => String::new(),
    }
}

/// Node cvMimeTypeForKey / cvDownloadFilename.
#[allow(dead_code)] // CV storage leg (501) helpers, tested
pub fn cv_mime_type(key: &str) -> &'static str {
    match ext_of(key).as_str() {
        ".pdf" => "application/pdf",
        ".doc" => "application/msword",
        ".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        _ => "application/octet-stream",
    }
}
#[allow(dead_code)] // CV storage leg (501) helpers, tested
pub fn cv_download_filename(original: Option<&str>, key: &str) -> String {
    let ext = ext_of(key);
    let base = sanitize_cv_name(original.unwrap_or(""));
    if base != "cv" && ext_of(&base) == ext {
        return base;
    }
    format!("cv{}", if ext.is_empty() { ".pdf" } else { &ext })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transitions() {
        assert!(transition_allowed("NEW", "SHORTLISTED"));
        assert!(transition_allowed("INTERVIEW", "HIRED"));
        assert!(!transition_allowed("NEW", "HIRED"));
        assert!(!transition_allowed("HIRED", "REJECTED"));
        assert!(!transition_allowed("REJECTED", "NEW"));
    }
    #[test]
    fn paging() {
        assert_eq!(to_page(None), 1);
        assert_eq!(to_page(Some("0")), 1);
        assert_eq!(to_page(Some("3x")), 3);
        assert_eq!(to_per_page(None), 20);
        assert_eq!(to_per_page(Some("500")), 100);
        assert_eq!(to_per_page(Some("-2")), 20);
    }
    #[test]
    fn cv_names() {
        assert_eq!(sanitize_cv_name("../etc/passwd"), "passwd");
        assert_eq!(sanitize_cv_name(""), "cv");
        assert_eq!(cv_mime_type("private-local/cvs/x.PDF"), "application/pdf");
        assert_eq!(cv_mime_type("x.exe"), "application/octet-stream");
        assert_eq!(
            cv_download_filename(Some("My CV.pdf"), "private-local/cvs/a.pdf"),
            "My CV.pdf"
        );
        assert_eq!(
            cv_download_filename(Some("cv"), "private-local/cvs/a.docx"),
            "cv.docx"
        );
        assert_eq!(cv_download_filename(None, "noext"), "cv.pdf");
    }
    #[test]
    fn update_validation() {
        let b: UpdateBody =
            serde_json::from_value(serde_json::json!({"internalNote":null})).unwrap_or_default();
        assert_eq!(b.internal_note, Some(None));
        assert!(validate_update(&b).is_ok());
        let b = UpdateBody {
            status: Some("MAYBE".into()),
            ..Default::default()
        };
        assert!(validate_update(&b).is_err());
    }
}
