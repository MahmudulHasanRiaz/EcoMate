//! DTOs + error (departments shape).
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
    pub fn internal() -> Self {
        Self(HttpError::internal())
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
#[allow(dead_code)]
pub(crate) fn de_present<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::<T>::deserialize(d)?))
}

/// JS parseInt: leading signed integer, else None (NaN).
/// Empty string is falsy in Node controllers -> default.
pub fn parse_int_js(v: Option<&str>, default: i64) -> Option<i64> {
    let s = match v {
        None | Some("") => return Some(default),
        Some(s) => s.trim_start(),
    };
    let (sign, rest) = match s.strip_prefix('-') {
        Some(r) => (-1i64, r),
        None => (1i64, s.strip_prefix('+').unwrap_or(s)),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<i64>().ok().map(|n| sign * n)
}

// ---- class-validator-shaped checks over a JSON body ----
pub fn field<'a>(b: &'a Value, k: &str) -> Option<&'a Value> {
    b.as_object().and_then(|o| o.get(k))
}
/// Required @IsString field.
pub fn req_string(b: &Value, k: &str) -> Result<String, ApiError> {
    match field(b, k) {
        Some(Value::String(s)) => Ok(s.clone()),
        _ => Err(ApiError::bad(format!("{k} must be a string"))),
    }
}
/// @IsOptional @IsString: absent/null -> None (outer), else string.
/// Returns Some(None) for explicit null is collapsed: callers that
/// must distinguish use `field` directly.
pub fn opt_string(b: &Value, k: &str) -> Result<Option<String>, ApiError> {
    match field(b, k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        _ => Err(ApiError::bad(format!("{k} must be a string"))),
    }
}
pub fn is_uuid(s: &str) -> bool {
    uuid::Uuid::parse_str(s).is_ok()
}
/// JS number formatting for error messages (300 not 300.0).
pub fn js_num(n: f64) -> String {
    if n == n.trunc() && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        let s = format!("{n}");
        s
    }
}

#[allow(dead_code)]
pub struct CreateRefund {
    pub order_id: String,
    pub amount: f64,
    pub method: String,
    pub gateway_code: Option<String>,
    pub account_id: Option<String>,
    pub reason: String,
    #[allow(dead_code)]
    pub notes: Option<String>,
    pub target_status_id: Option<String>,
    pub cancel_too: bool,
    pub exchange_order_id: Option<String>,
    pub source_payment_id: Option<String>,
    pub source_payment_ids: Option<Vec<String>>,
}

/// CreateRefundDto (class-validator). Amount maxDecimalPlaces 2
/// checked on the JSON number's shortest repr.
pub fn validate_create(body: &Value) -> Result<CreateRefund, ApiError> {
    let order_id = req_string(body, "orderId")?;
    if !is_uuid(&order_id) {
        return Err(ApiError::bad("orderId must be a UUID"));
    }
    let amount = match field(body, "amount") {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        _ => {
            return Err(ApiError::bad(
                "amount must be a number conforming to the specified constraints",
            ));
        }
    };
    if !amount.is_finite() || (amount * 100.0 - (amount * 100.0).round()).abs() > 1e-9 {
        return Err(ApiError::bad(
            "amount must be a number conforming to the specified constraints",
        ));
    }
    if amount < 0.01 {
        return Err(ApiError::bad("amount must not be less than 0.01"));
    }
    let method = req_string(body, "method")?;
    if method.is_empty() {
        return Err(ApiError::bad("method should not be empty"));
    }
    let reason = req_string(body, "reason")?;
    if reason.is_empty() {
        return Err(ApiError::bad("reason should not be empty"));
    }
    let cancel_too = match field(body, "cancelToo") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        _ => return Err(ApiError::bad("cancelToo must be a boolean value")),
    };
    let opt_uuid = |k: &str| -> Result<Option<String>, ApiError> {
        match opt_string(body, k)? {
            None => Ok(None),
            Some(s) if is_uuid(&s) => Ok(Some(s)),
            Some(_) => Err(ApiError::bad(format!("{k} must be a UUID"))),
        }
    };
    let source_payment_ids = match field(body, "sourcePaymentIds") {
        None | Some(Value::Null) => None,
        Some(Value::Array(a)) => {
            let mut out = Vec::new();
            for v in a {
                match v.as_str() {
                    // @IsUUID('4', each)
                    Some(s) if uuid::Uuid::parse_str(s).is_ok_and(|u| u.get_version_num() == 4) => {
                        out.push(s.to_string())
                    }
                    _ => {
                        return Err(ApiError::bad(
                            "each value in sourcePaymentIds must be a UUID",
                        ));
                    }
                }
            }
            Some(out)
        }
        _ => return Err(ApiError::bad("sourcePaymentIds must be an array")),
    };
    Ok(CreateRefund {
        order_id,
        amount,
        method,
        gateway_code: opt_string(body, "gatewayCode")?,
        account_id: opt_string(body, "accountId")?,
        reason,
        notes: opt_string(body, "notes")?,
        target_status_id: opt_string(body, "targetStatusId")?,
        cancel_too,
        exchange_order_id: opt_uuid("exchangeOrderId")?,
        source_payment_id: opt_uuid("sourcePaymentId")?,
        source_payment_ids,
    })
}

/// UpdateRefundStatusDto.
pub fn validate_status(body: &Value) -> Result<(String, Option<String>), ApiError> {
    let status = req_string(body, "status")?;
    if !["pending", "approved", "completed", "rejected"].contains(&status.as_str()) {
        return Err(ApiError::bad(
            "status must be one of the following values: pending, approved, completed, rejected",
        ));
    }
    Ok((status, opt_string(body, "notes")?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn create_validation() {
        let ok = json!({"orderId":"550e8400-e29b-41d4-a716-446655440000",
            "amount":10.5,"method":"bkash","reason":"x"});
        assert!(validate_create(&ok).is_ok());
        let mut bad = ok.clone();
        bad["amount"] = json!(10.555);
        assert!(validate_create(&bad).is_err());
        bad["amount"] = json!(0);
        assert!(validate_create(&bad).is_err());
    }
}
