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
#[allow(dead_code)]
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
#[allow(dead_code)]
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

pub struct ExchangeItem {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub quantity: i64,
    pub price: f64,
}
pub struct ReturningItem {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub quantity: i64,
}
pub struct CreateExchange {
    pub mode: String,
    pub returning_items: Option<Vec<ReturningItem>>,
    pub items: Vec<ExchangeItem>,
    pub discount: f64,
    pub discount_type: String,
    pub shipping_charge: f64,
    pub paid_confirmed: Option<f64>,
    pub paid_adjustment_reason: Option<String>,
    pub return_reason: Option<String>,
    pub customer_notes: Option<String>,
    pub office_notes: Option<String>,
    pub payment_option_type: Option<String>,
}

fn opt_num(body: &Value, k: &str) -> Result<Option<f64>, ApiError> {
    match field(body, k) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => {
            let v = n.as_f64().unwrap_or(f64::NAN);
            if v < 0.0 {
                return Err(ApiError::bad(format!("{k} must not be less than 0")));
            }
            Ok(Some(v))
        }
        _ => Err(ApiError::bad(format!(
            "{k} must be a number conforming to the specified constraints"
        ))),
    }
}
fn opt_enum(body: &Value, k: &str, vals: &[&str]) -> Result<Option<String>, ApiError> {
    match opt_string(body, k)? {
        None => Ok(None),
        Some(s) if vals.contains(&s.as_str()) => Ok(Some(s)),
        Some(_) => Err(ApiError::bad(format!(
            "{k} must be one of the following values: {}",
            vals.join(", ")
        ))),
    }
}
fn opt_max_len(body: &Value, k: &str, max: usize) -> Result<Option<String>, ApiError> {
    let v = opt_string(body, k)?;
    if let Some(s) = &v
        && s.chars().count() > max
    {
        return Err(ApiError::bad(format!(
            "{k} must be shorter than or equal to {max} characters"
        )));
    }
    Ok(v)
}
fn item_qty(v: &Value) -> Result<i64, ApiError> {
    match field(v, "quantity").and_then(Value::as_i64) {
        Some(q) if q >= 1 => Ok(q),
        Some(_) => Err(ApiError::bad("quantity must not be less than 1")),
        None => Err(ApiError::bad("quantity must be an integer number")),
    }
}

/// CreateExchangeOrderDto (nested items/returningItems).
pub fn validate_create(body: &Value) -> Result<CreateExchange, ApiError> {
    let mode = opt_enum(body, "mode", &["FULL", "PARTIAL"])?.unwrap_or_else(|| "FULL".into());
    let returning_items = match field(body, "returningItems") {
        None | Some(Value::Null) => None,
        Some(Value::Array(a)) => {
            let mut out = Vec::new();
            for it in a {
                out.push(ReturningItem {
                    product_id: req_string(it, "productId")?,
                    variant_id: opt_string(it, "variantId")?,
                    quantity: item_qty(it)?,
                });
            }
            Some(out)
        }
        _ => return Err(ApiError::bad("returningItems must be an array")),
    };
    let return_reason = opt_max_len(body, "returnReason", 500)?;
    let items_raw = match field(body, "items") {
        Some(Value::Array(a)) if !a.is_empty() => a.clone(),
        Some(Value::Array(_)) => return Err(ApiError::bad("items should not be empty")),
        _ => return Err(ApiError::bad("items must be an array")),
    };
    let mut items = Vec::new();
    for it in &items_raw {
        let price = match field(it, "price") {
            Some(Value::Number(n)) => {
                let v = n.as_f64().unwrap_or(f64::NAN);
                if v < 0.0 {
                    return Err(ApiError::bad("price must not be less than 0"));
                }
                v
            }
            _ => {
                return Err(ApiError::bad(
                    "price must be a number conforming to the specified constraints",
                ));
            }
        };
        items.push(ExchangeItem {
            product_id: req_string(it, "productId")?,
            variant_id: opt_string(it, "variantId")?,
            quantity: item_qty(it)?,
            price,
        });
    }
    let discount = opt_num(body, "discount")?.unwrap_or(0.0);
    let discount_type =
        opt_enum(body, "discountType", &["flat", "percentage"])?.unwrap_or_else(|| "flat".into());
    let shipping_charge = opt_num(body, "shippingCharge")?.unwrap_or(0.0);
    let customer_notes = opt_max_len(body, "customerNotes", 2000)?;
    let office_notes = opt_max_len(body, "officeNotes", 2000)?;
    let paid_confirmed = opt_num(body, "paidConfirmed")?;
    let paid_adjustment_reason = opt_max_len(body, "paidAdjustmentReason", 500)?;
    let payment_option_type = opt_enum(
        body,
        "paymentOptionType",
        &["CASH_ON_DELIVERY", "FULL_PAYMENT", "PARTIAL_PAYMENT"],
    )?;
    Ok(CreateExchange {
        mode,
        returning_items,
        items,
        discount,
        discount_type,
        shipping_charge,
        paid_confirmed,
        paid_adjustment_reason,
        return_reason,
        customer_notes,
        office_notes,
        payment_option_type,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn create_validation() {
        let ok = json!({"items":[{"productId":"p1","quantity":1,"price":100}]});
        assert!(validate_create(&ok).is_ok());
        assert!(validate_create(&json!({"items":[]})).is_err());
        assert!(
            validate_create(
                &json!({"mode":"X","items":[{"productId":"p","quantity":1,"price":1}]})
            )
            .is_err()
        );
    }
}
