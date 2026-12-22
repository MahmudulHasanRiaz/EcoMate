//! DTOs + error (Node blocked-entries controller inline body).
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

/// Outer None = absent (Node undefined), Some(None) = explicit null,
/// Some(Some(v)) = value. Node strips undefined, binds null.
pub(crate) fn de_present<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(d)?))
}

/// Inline create body {type, value, reason?, blockType?}; Node has
/// no DTO class, so no class-validator rules apply.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateBlockedBody {
    #[serde(default, deserialize_with = "de_present")]
    pub r#type: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub value: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub reason: Option<Option<String>>,
    #[serde(default, deserialize_with = "de_present")]
    pub block_type: Option<Option<String>>,
}

/// Node common/utils/phone-utils normalizePhone: canonical BD
/// mobile +8801XXXXXXXXX or None.
pub fn normalize_phone(input: &str) -> Option<String> {
    let cleaned: String = input
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '+')
        .collect();
    let digits = if cleaned.starts_with("+8801") && cleaned.len() == 14 {
        cleaned[1..].to_string()
    } else if cleaned.starts_with("8801") && cleaned.len() == 13 {
        cleaned.clone()
    } else if cleaned.starts_with("01") && cleaned.len() == 11 {
        format!("880{}", &cleaned[1..])
    } else if cleaned.starts_with('1')
        && cleaned.len() == 10
        && cleaned[1..2].chars().all(|c| ('3'..='9').contains(&c))
    {
        format!("880{cleaned}")
    } else {
        return None;
    };
    if digits.len() != 13 || !digits.starts_with("8801") {
        return None;
    }
    Some(format!("+{digits}"))
}

/// Node listEntries search pattern: escaped, %-wrapped.
pub fn search_pattern(needle: &str) -> String {
    let mut out = String::from("%");
    for c in needle.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn normalize_phone_forms() {
        assert_eq!(
            normalize_phone("01712345678").as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(
            normalize_phone("+880 1712-345678").as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(
            normalize_phone("8801712345678").as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(
            normalize_phone("1712345678").as_deref(),
            Some("+8801712345678")
        );
        assert_eq!(normalize_phone("1212345678"), None); // 12 not 13-19
        assert_eq!(normalize_phone("017123"), None);
        assert_eq!(normalize_phone(""), None);
    }
    #[test]
    fn pattern_escapes() {
        assert_eq!(search_pattern("a%b"), "%a\\%b%");
    }
}
