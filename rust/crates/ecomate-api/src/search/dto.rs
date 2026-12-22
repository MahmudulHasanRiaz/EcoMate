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

use ecomate_core::error::HttpError as CoreHttpError;
use serde::Deserialize;

/// Node SearchQueryDto, raw strings (ValidationPipe transform +
/// whitelist: unknown params stripped, limit Number()-coerced).
#[derive(Debug, Default, Deserialize)]
pub struct SearchQuery {
    pub q: Option<String>,
    pub limit: Option<String>,
}

/// Validated query: q + capped limit (service cap 1..=20).
pub struct ValidatedSearch {
    pub q: String,
    pub limit: i64,
}

/// class-validator messages, q first then limit (DTO order).
/// JS string length = UTF-16 code units.
pub fn validate(query: &SearchQuery) -> Result<ValidatedSearch, ApiError> {
    let mut messages: Vec<String> = Vec::new();
    let q = match &query.q {
        None => {
            messages.push("q must be longer than or equal to 2 characters".into());
            messages.push("q must be a string".into());
            String::new()
        }
        Some(q) => {
            if q.encode_utf16().count() < 2 {
                messages.push("q must be longer than or equal to 2 characters".into());
            }
            q.clone()
        }
    };
    // @Type(() => Number): Number("")=0, Number("abc")=NaN (fails
    // both Min and Max), absent = undefined (@IsOptional skips).
    let mut limit = 5.0_f64;
    if let Some(raw) = &query.limit {
        let parsed: f64 = if raw.trim().is_empty() {
            0.0
        } else {
            raw.trim().parse().unwrap_or(f64::NAN)
        };
        if !matches!(
            parsed.partial_cmp(&1.0),
            Some(std::cmp::Ordering::Greater | std::cmp::Ordering::Equal)
        ) {
            messages.push("limit must not be less than 1".into());
        }
        if !matches!(
            parsed.partial_cmp(&100.0),
            Some(std::cmp::Ordering::Less | std::cmp::Ordering::Equal)
        ) {
            messages.push("limit must not be greater than 100".into());
        }
        limit = parsed;
    }
    if !messages.is_empty() {
        return Err(ApiError(CoreHttpError::validation(messages)));
    }
    // Service cap: Math.min(Math.max(1, limit), 20); fractional
    // limits truncate (Node binds them to LIMIT $n::int and errors
    // — documented gap, truncation is the forgiving reading).
    let capped = limit.clamp(1.0, 20.0) as i64;
    Ok(ValidatedSearch { q, limit: capped })
}

/// Node scanner-resolver extractScanIdentifier: URL query id
/// (id/displayId/orderId/order) wins, else last path segment
/// unless it is "orders"; non-URL input returned trimmed.
pub fn extract_scan_identifier(raw: &str) -> String {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        if let Some(id) = extract_from_url(trimmed) {
            return id;
        }
        // Invalid URL / no identifier: Node returns trimmed input
        // only on parse failure; a parsed URL with no usable
        // segment falls through to trimmed too.
        return trimmed.to_string();
    }
    trimmed.to_string()
}

fn extract_from_url(url: &str) -> Option<String> {
    let after_scheme = url.split("://").nth(1)?;
    if after_scheme.is_empty() || after_scheme.starts_with('/') {
        return None;
    }
    let (before_query, query) = match after_scheme.split_once('?') {
        Some((b, q)) => (b, Some(q.split('#').next().unwrap_or(""))),
        None => (after_scheme.split('#').next().unwrap_or(""), None),
    };
    if let Some(query) = query {
        for key in ["id", "displayId", "orderId", "order"] {
            for pair in query.split('&') {
                let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
                if percent_decode(k) == key {
                    let value = percent_decode(v);
                    if !value.is_empty() {
                        return Some(value.trim().to_string());
                    }
                }
            }
        }
    }
    let path = before_query.split_once('/').map(|(_, p)| p).unwrap_or("");
    let last = path.split('/').rfind(|s| !s.is_empty()).unwrap_or("");
    if !last.is_empty() && !last.eq_ignore_ascii_case("orders") {
        return Some(last.to_string());
    }
    None
}

/// URLSearchParams decoding: '+' is space, %XX is a byte (UTF-8).
fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(b) => {
                        out.push(b);
                        i += 3;
                    }
                    Err(_) => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Node service sanitize: [%_\\] -> space, then trim. Length is
/// JS UTF-16 units; < 2 short-circuits to empty results.
pub fn sanitize(query: &str) -> String {
    let cleaned = extract_scan_identifier(query);
    cleaned
        .chars()
        .map(|c| {
            if matches!(c, '%' | '_' | '\\') {
                ' '
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .to_string()
}

/// ILIKE pattern escaping (Node escapeLikePattern), defence in
/// depth on top of the service sanitize.
pub fn escape_like(needle: &str) -> String {
    let mut out = String::with_capacity(needle.len());
    for c in needle.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// Node Number(decimalText) as JSON: integral values print without
/// a fraction (JS JSON.stringify), NaN becomes null.
pub fn js_number(text: &str) -> Value {
    match text.parse::<f64>() {
        Ok(v) if v.is_finite() && v.fract() == 0.0 && v.abs() < 9_007_199_254_740_992.0 => {
            Value::from(v as i64)
        }
        Ok(v) if v.is_finite() => serde_json::Number::from_f64(v)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn query(q: Option<&str>, limit: Option<&str>) -> SearchQuery {
        SearchQuery {
            q: q.map(str::to_string),
            limit: limit.map(str::to_string),
        }
    }

    #[test]
    fn validation_messages_and_cap() {
        assert!(validate(&query(None, None)).is_err());
        assert!(validate(&query(Some("a"), None)).is_err());
        assert!(validate(&query(Some("ab"), Some("0"))).is_err());
        assert!(validate(&query(Some("ab"), Some("101"))).is_err());
        assert!(validate(&query(Some("ab"), Some("abc"))).is_err());
        assert_eq!(validate(&query(Some("ab"), None)).unwrap().limit, 5);
        assert_eq!(validate(&query(Some("ab"), Some("100"))).unwrap().limit, 20);
    }

    #[test]
    fn extract_and_sanitize() {
        assert_eq!(extract_scan_identifier("  ORD-1 "), "ORD-1");
        assert_eq!(
            extract_scan_identifier("https://shop.example/orders/ORD-9?x=1"),
            "ORD-9"
        );
        assert_eq!(
            extract_scan_identifier("https://shop.example/o?id=ORD-7"),
            "ORD-7"
        );
        assert_eq!(
            extract_scan_identifier("https://shop.example/orders"),
            "https://shop.example/orders"
        );
        assert_eq!(sanitize("a%b_c\\d"), "a b c d");
        assert_eq!(escape_like("a%b"), "a\\%b");
    }

    #[test]
    fn js_number_shapes() {
        assert_eq!(js_number("1500.00"), Value::from(1500));
        assert_eq!(js_number("99.50"), serde_json::json!(99.5));
        assert_eq!(js_number("NaN"), Value::Null);
    }
}
