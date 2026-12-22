//! DTOs + error (Node dto/create-review.dto.ts, phone-utils.ts).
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

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateReviewBody {
    pub product_id: Option<String>,
    pub customer_name: Option<String>,
    pub rating: Option<Value>,
    pub text: Option<String>,
    pub mobile: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub status: Option<String>,
    pub product_id: Option<String>,
    pub search: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
pub struct PageQuery {
    pub page: Option<String>,
    pub limit: Option<String>,
}

/// Node common/utils/phone-utils.ts normalizePhone (exact).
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

/// JS parseInt: leading optional sign + digits; None = NaN.
pub fn parse_int_js(s: &str) -> Option<i64> {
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

pub struct ValidCreate {
    pub product_id: String,
    pub customer_name: Option<String>,
    pub rating: Option<i64>,
    pub text: Option<String>,
    pub mobile: String,
}

pub fn validate_create(body: &CreateReviewBody) -> Result<ValidCreate, ApiError> {
    let product_id = match &body.product_id {
        None => return Err(ApiError::bad("productId must be a string")),
        Some(v) if v.is_empty() => return Err(ApiError::bad("productId should not be empty")),
        Some(v) => v.clone(),
    };
    if let Some(name) = &body.customer_name
        && name.chars().count() < 2
    {
        return Err(ApiError::bad(
            "customerName must be longer than or equal to 2 characters",
        ));
    }
    let rating = match &body.rating {
        None => None,
        Some(v) => {
            let n = v
                .as_i64()
                .ok_or_else(|| ApiError::bad("rating must be an integer number"))?;
            if n < 1 {
                return Err(ApiError::bad("rating must not be less than 1"));
            }
            if n > 5 {
                return Err(ApiError::bad("rating must not be greater than 5"));
            }
            Some(n)
        }
    };
    if let Some(text) = &body.text
        && text.chars().count() > 2000
    {
        return Err(ApiError::bad(
            "text must be shorter than or equal to 2000 characters",
        ));
    }
    let mobile_raw = match &body.mobile {
        None => return Err(ApiError::bad("mobile must be a string")),
        Some(v) if v.is_empty() => return Err(ApiError::bad("mobile should not be empty")),
        Some(v) => v.clone(),
    };
    let mobile = normalize_phone(&mobile_raw)
        .ok_or_else(|| ApiError::bad("Please enter a valid Bangladeshi mobile number."))?;
    Ok(ValidCreate {
        product_id,
        customer_name: body.customer_name.clone(),
        rating,
        text: body.text.clone(),
        mobile,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phone_forms() {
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
        assert_eq!(normalize_phone("1212345678"), None);
        assert_eq!(normalize_phone("017123"), None);
        assert_eq!(normalize_phone(""), None);
    }
    #[test]
    fn parse_int() {
        assert_eq!(parse_int_js("10abc"), Some(10));
        assert_eq!(parse_int_js("abc"), None);
        assert_eq!(parse_int_js(" -3x"), Some(-3));
    }
    #[test]
    fn validate_messages() {
        assert!(validate_create(&CreateReviewBody::default()).is_err());
        let b = CreateReviewBody {
            product_id: Some("p".into()),
            rating: Some(serde_json::json!(6)),
            mobile: Some("01712345678".into()),
            ..Default::default()
        };
        assert!(validate_create(&b).is_err());
        let b = CreateReviewBody {
            product_id: Some("p".into()),
            mobile: Some("123".into()),
            ..Default::default()
        };
        assert!(validate_create(&b).is_err());
        let b = CreateReviewBody {
            product_id: Some("p".into()),
            mobile: Some("01712345678".into()),
            ..Default::default()
        };
        assert!(validate_create(&b).is_ok());
    }
}
