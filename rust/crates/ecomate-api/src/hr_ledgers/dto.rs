//! DTOs + error (Node hr-ledgers/dto/create-{earning,deduction}.dto.ts;
//! enums from database/shared-types.ts).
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
pub struct CreateLedgerBody {
    pub employee_id: Option<String>,
    #[serde(rename = "type")]
    pub ledger_type: Option<String>,
    pub amount: Option<f64>,
    pub reason: Option<String>,
    pub applicable_from: Option<String>,
    pub applicable_to: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerQuery {
    pub employee_id: Option<String>,
    pub status: Option<String>,
    pub page: Option<String>,
    pub per_page: Option<String>,
}

/// Node parseInt(v, 10) leading-integer semantics.
pub fn parse_int(v: Option<&str>, default: i64) -> i64 {
    let Some(s) = v else { return default };
    let s = s.trim_start();
    let (sign, rest) = match s.strip_prefix('-') {
        Some(r) => (-1i64, r),
        None => (1i64, s.strip_prefix('+').unwrap_or(s)),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return default;
    }
    digits.parse::<i64>().map(|n| sign * n).unwrap_or(default)
}

/// Service clamps: page max(1), perPage 1..=100.
pub fn page_params(q: &LedgerQuery) -> (i64, i64) {
    let page = parse_int(q.page.as_deref(), 1).max(1);
    let per_page = parse_int(q.per_page.as_deref(), 20).clamp(1, 100);
    (page, per_page)
}

fn is_date_string(v: &str) -> bool {
    // class-validator @IsDateString (ISO8601): date or datetime.
    if time::OffsetDateTime::parse(v, &time::format_description::well_known::Rfc3339).is_ok() {
        return true;
    }
    let fmt = time::macros::format_description!("[year]-[month]-[day]");
    if time::Date::parse(v, &fmt).is_ok() {
        return true;
    }
    // Naive ISO datetime (Node new Date parses as local time).
    v.len() >= 19
        && v.as_bytes().get(10) == Some(&b'T')
        && v.get(..10)
            .is_some_and(|d| time::Date::parse(d, &fmt).is_ok())
}

/// Exact money: DTO JS number -> shortest round-trip decimal
/// string -> round HALF_UP 2dp once (Node exactAmount/roundMoney).
/// Amount is validated >= 0 before this runs.
pub fn exact_amount(n: f64) -> Result<String, ApiError> {
    if !n.is_finite() {
        return Err(ApiError::bad("amount must be a finite number"));
    }
    Ok(round_half_up_2(&format!("{n}")))
}

/// Round a non-negative decimal string (maybe exponent form)
/// HALF_UP to 2dp, returning fixed 2dp text.
pub fn round_half_up_2(s: &str) -> String {
    // Normalise exponent form via f64-free digit shifting.
    let (mantissa, exp) = match s.split_once(['e', 'E']) {
        Some((m, e)) => (m.to_string(), e.parse::<i32>().unwrap_or(0)),
        None => (s.to_string(), 0),
    };
    let (int, frac) = match mantissa.split_once('.') {
        Some((i, f)) => (i.to_string(), f.to_string()),
        None => (mantissa, String::new()),
    };
    let mut digits: Vec<u8> = format!("{int}{frac}")
        .bytes()
        .filter(|b| b.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        digits.push(b'0');
    }
    // Position of decimal point within digits.
    let mut point = int.len() as i32 + exp;
    while point < 0 {
        digits.insert(0, b'0');
        point += 1;
    }
    while (digits.len() as i32) < point {
        digits.push(b'0');
    }
    let int_part: String = digits[..point as usize]
        .iter()
        .map(|b| *b as char)
        .collect();
    let frac_part: String = digits[point as usize..]
        .iter()
        .map(|b| *b as char)
        .collect();
    let mut cents: Vec<u8> = frac_part.bytes().take(2).collect();
    while cents.len() < 2 {
        cents.push(b'0');
    }
    let round_up = frac_part.as_bytes().get(2).is_some_and(|b| *b >= b'5');
    let mut whole: Vec<u8> = int_part.bytes().collect();
    if whole.is_empty() {
        whole.push(b'0');
    }
    if round_up {
        let mut carry = 1u8;
        for d in cents.iter_mut().rev() {
            let v = (*d - b'0') + carry;
            *d = b'0' + (v % 10);
            carry = v / 10;
        }
        if carry > 0 {
            for d in whole.iter_mut().rev() {
                let v = (*d - b'0') + carry;
                *d = b'0' + (v % 10);
                carry = v / 10;
                if carry == 0 {
                    break;
                }
            }
            if carry > 0 {
                whole.insert(0, b'1');
            }
        }
    }
    let whole_s: String = whole.iter().map(|b| *b as char).collect();
    let whole_s = whole_s.trim_start_matches('0');
    let whole_s = if whole_s.is_empty() { "0" } else { whole_s };
    format!("{whole_s}.{}{}", cents[0] as char, cents[1] as char)
}

/// CreateEarningDto / CreateDeductionDto class-validator rules.
/// kind: "earning" (bonus|incentive|commission|other) or
/// "deduction" (fine|other).
pub fn validate_create(body: &CreateLedgerBody, kind: &str) -> Result<String, ApiError> {
    match &body.employee_id {
        Some(id) if !id.is_empty() => {}
        _ => return Err(ApiError::bad("employeeId should not be empty")),
    }
    let types: &[&str] = if kind == "earning" {
        &["bonus", "incentive", "commission", "other"]
    } else {
        &["fine", "other"]
    };
    match &body.ledger_type {
        Some(t) if types.contains(&t.as_str()) => {}
        _ => {
            return Err(ApiError::bad(format!(
                "type must be one of the following values: {}",
                types.join(", ")
            )));
        }
    }
    let amount = body.amount.ok_or_else(|| {
        ApiError::bad("amount must be a number conforming to the specified constraints")
    })?;
    if amount < 0.0 {
        return Err(ApiError::bad("amount must not be less than 0"));
    }
    match &body.reason {
        Some(r) if !r.is_empty() => {}
        _ => return Err(ApiError::bad("reason should not be empty")),
    }
    for (v, name) in [
        (&body.applicable_from, "applicableFrom"),
        (&body.applicable_to, "applicableTo"),
    ] {
        if let Some(d) = v
            && !is_date_string(d)
        {
            return Err(ApiError::bad(format!(
                "{name} must be a valid ISO 8601 date string"
            )));
        }
    }
    exact_amount(amount)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn money_rounding() {
        assert_eq!(round_half_up_2("100.005"), "100.01");
        assert_eq!(round_half_up_2("100.004"), "100.00");
        assert_eq!(round_half_up_2("0.1"), "0.10");
        assert_eq!(round_half_up_2("999.999"), "1000.00");
        assert_eq!(round_half_up_2("1e3"), "1000.00");
        assert_eq!(round_half_up_2("5e-3"), "0.01");
        assert_eq!(exact_amount(0.0).ok().as_deref(), Some("0.00"));
    }
    #[test]
    fn paging_and_parse() {
        assert_eq!(parse_int(Some("2x"), 1), 2);
        assert_eq!(parse_int(Some("x"), 1), 1);
        assert_eq!(parse_int(None, 20), 20);
        let q = LedgerQuery {
            page: Some("0".into()),
            per_page: Some("500".into()),
            ..Default::default()
        };
        assert_eq!(page_params(&q), (1, 100));
    }
    #[test]
    fn validate_kinds() {
        let b = CreateLedgerBody {
            employee_id: Some("e1".into()),
            ledger_type: Some("bonus".into()),
            amount: Some(10.0),
            reason: Some("r".into()),
            applicable_from: Some("2026-01-01".into()),
            applicable_to: None,
        };
        assert!(validate_create(&b, "earning").is_ok());
        assert!(validate_create(&b, "deduction").is_err());
    }
}
