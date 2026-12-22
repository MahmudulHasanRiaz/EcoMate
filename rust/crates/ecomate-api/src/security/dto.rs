//! DTOs + error (departments pattern).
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

/// Node common/utils/phone-utils normalizePhone: canonical BD
/// mobile +8801XXXXXXXXX or None (same port as blocked_entries).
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

/// Node BlockSettingsService.deepMerge: plain objects merge
/// recursively, everything else (incl. arrays/null) replaces.
pub fn deep_merge(target: Value, source: &Value) -> Value {
    let (Value::Object(mut out), Value::Object(src)) = (target, source) else {
        return source.clone();
    };
    for (key, value) in src {
        match out.get(key) {
            Some(existing) if existing.is_object() && value.is_object() => {
                let merged = deep_merge(existing.clone(), value);
                out.insert(key.clone(), merged);
            }
            _ => {
                out.insert(key.clone(), value.clone());
            }
        }
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
        assert_eq!(normalize_phone("12345"), None);
    }

    #[test]
    fn deep_merge_nested_and_replace() {
        let merged = deep_merge(
            json!({"a": {"x": 1, "y": 2}, "b": [1]}),
            &json!({"a": {"y": 3}, "b": [2], "c": null}),
        );
        assert_eq!(merged, json!({"a": {"x": 1, "y": 3}, "b": [2], "c": null}));
    }
}
