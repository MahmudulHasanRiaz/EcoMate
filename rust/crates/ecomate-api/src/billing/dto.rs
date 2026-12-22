//! DTOs + error (Node billing.controller.ts ApplyCouponDto,
//! dto/submit-proof.dto.ts). Tenant billing owns NO local data:
//! every route proxies the platform API (billing.service.ts), so
//! after Node-exact validation each handler is an honest 501
//! naming the platform leg (no fake data, no local SQL exists).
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
use uuid::Uuid;

#[derive(Debug, Default, Deserialize)]
pub struct ApplyCouponBody {
    pub code: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitProofBody {
    pub method_id: Option<String>,
    pub amount: Option<f64>,
    pub transaction_id: Option<String>,
    pub sender_number: Option<String>,
    pub note: Option<String>,
}

/// Nest ParseUUIDPipe message.
pub fn parse_uuid(v: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(v).map_err(|_| ApiError::bad("Validation failed (uuid is expected)"))
}

fn str_len(v: &str) -> usize {
    v.chars().count()
}

/// ApplyCouponDto: @IsString @MinLength(1) @MaxLength(30).
/// Controller trims after validation.
pub fn validate_coupon(body: &ApplyCouponBody) -> Result<String, ApiError> {
    let code = body
        .code
        .as_deref()
        .ok_or_else(|| ApiError::bad("code must be a string"))?;
    if str_len(code) < 1 {
        return Err(ApiError::bad(
            "code must be longer than or equal to 1 characters",
        ));
    }
    if str_len(code) > 30 {
        return Err(ApiError::bad(
            "code must be shorter than or equal to 30 characters",
        ));
    }
    Ok(code.trim().to_string())
}

/// SubmitProofDto class-validator rules.
pub fn validate_proof(body: &SubmitProofBody) -> Result<(), ApiError> {
    match &body.method_id {
        Some(m) if Uuid::parse_str(m).is_ok() => {}
        _ => return Err(ApiError::bad("methodId must be a UUID")),
    }
    let amount = body.amount.ok_or_else(|| {
        ApiError::bad("amount must be a number conforming to the specified constraints")
    })?;
    if !amount.is_finite() || (amount * 100.0).fract().abs() > 1e-9 {
        return Err(ApiError::bad(
            "amount must be a number conforming to the specified constraints",
        ));
    }
    if amount < 0.01 {
        return Err(ApiError::bad("amount must not be less than 0.01"));
    }
    if amount > 999_999_999.0 {
        return Err(ApiError::bad("amount must not be greater than 999999999"));
    }
    let tx = body
        .transaction_id
        .as_deref()
        .ok_or_else(|| ApiError::bad("transactionId must be a string"))?;
    if str_len(tx) < 3 {
        return Err(ApiError::bad(
            "transactionId must be longer than or equal to 3 characters",
        ));
    }
    if str_len(tx) > 100 {
        return Err(ApiError::bad(
            "transactionId must be shorter than or equal to 100 characters",
        ));
    }
    if let Some(s) = &body.sender_number
        && str_len(s) > 30
    {
        return Err(ApiError::bad(
            "senderNumber must be shorter than or equal to 30 characters",
        ));
    }
    if let Some(n) = &body.note
        && str_len(n) > 500
    {
        return Err(ApiError::bad(
            "note must be shorter than or equal to 500 characters",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn coupon_rules() {
        let b = ApplyCouponBody {
            code: Some("  SAVE10 ".into()),
        };
        assert_eq!(validate_coupon(&b).ok().as_deref(), Some("SAVE10"));
        assert!(validate_coupon(&ApplyCouponBody::default()).is_err());
        let long = ApplyCouponBody {
            code: Some("x".repeat(31)),
        };
        assert!(validate_coupon(&long).is_err());
    }
    #[test]
    fn proof_rules() {
        let ok = SubmitProofBody {
            method_id: Some("550e8400-e29b-41d4-a716-446655440000".into()),
            amount: Some(100.50),
            transaction_id: Some("TXN123".into()),
            sender_number: None,
            note: None,
        };
        assert!(validate_proof(&ok).is_ok());
        let bad = SubmitProofBody {
            amount: Some(1.234),
            ..ok
        };
        assert!(validate_proof(&bad).is_err());
    }
}
