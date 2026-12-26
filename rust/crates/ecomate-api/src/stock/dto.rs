//! Stock DTOs (Node inventory/dto/*.ts) + error.
//! Quantity/unitCost stay `Value` so fractional/garbage input gets the
//! Node class-validator 400, not an axum extractor 422.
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
pub struct ApiError {
    pub http: HttpError,
    /// Nest object-body `code` (e.g. DESTRUCTIVE_ADJUSTMENT).
    pub code: Option<String>,
    /// Postgres SQLSTATE, for serializable retry / unique-race handling.
    pub db_code: Option<String>,
}
impl From<DbError> for ApiError {
    fn from(e: DbError) -> Self {
        let db_code = match &e {
            DbError::Sqlx(sqlx::Error::Database(db)) => db.code().map(|c| c.into_owned()),
            _ => None,
        };
        tracing::error!(error = %e, "stock tx failed");
        Self {
            http: HttpError::internal(),
            code: None,
            db_code,
        }
    }
}
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self::wrap(HttpError::bad_request(m))
    }
    pub fn not_found(m: impl Into<String>) -> Self {
        Self::wrap(HttpError::not_found(m))
    }
    pub fn conflict(m: impl Into<String>) -> Self {
        Self::wrap(HttpError::conflict(m))
    }
    pub fn forbidden(m: impl Into<String>) -> Self {
        Self::wrap(HttpError::forbidden(m))
    }
    pub fn coded(code: &str, m: impl Into<String>) -> Self {
        Self {
            http: HttpError::bad_request(m),
            code: Some(code.into()),
            db_code: None,
        }
    }
    #[allow(dead_code)]
    pub fn not_implemented(m: impl Into<String>) -> Self {
        Self::wrap(HttpError::new(501, m))
    }
    fn wrap(http: HttpError) -> Self {
        Self {
            http,
            code: None,
            db_code: None,
        }
    }
    pub fn message(&self) -> String {
        self.http
            .message
            .as_str()
            .unwrap_or("Internal server error")
            .to_string()
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status =
            StatusCode::from_u16(self.http.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into());
        let mut body = self.http.body("/", &ts);
        if let (Some(code), Some(obj)) = (self.code, body.as_object_mut()) {
            obj.insert("code".into(), Value::String(code));
        }
        (status, Json(body)).into_response()
    }
}
pub type HandlerResult = Result<Json<Value>, ApiError>;

/// class-validator @IsInt @Min(-999999) @Max(999999) (adjust DTOs).
pub fn int_qty(v: &Option<Value>, field: &str) -> Result<i64, ApiError> {
    let n = v
        .as_ref()
        .and_then(Value::as_i64)
        .ok_or_else(|| ApiError::bad(format!("{field} must be an integer number")))?;
    if !(-999_999..=999_999).contains(&n) {
        return Err(ApiError::bad(format!(
            "{field} must not be greater than 999999"
        )));
    }
    Ok(n)
}
/// @IsNumber @Min(0) unitCost, kept as exact decimal text.
pub fn unit_cost(v: &Option<Value>) -> Result<Option<String>, ApiError> {
    match v {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => {
            let f = n.as_f64().unwrap_or(f64::NAN);
            if !f.is_finite() || f < 0.0 {
                return Err(ApiError::bad("unitCost must not be less than 0"));
            }
            Ok(Some(n.to_string()))
        }
        Some(_) => Err(ApiError::bad(
            "unitCost must be a number conforming to the specified constraints",
        )),
    }
}
pub fn req_string(v: &Option<String>, field: &str) -> Result<String, ApiError> {
    v.clone()
        .ok_or_else(|| ApiError::bad(format!("{field} must be a string")))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PageQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub search: Option<String>,
    pub status: Option<String>,
    pub warehouse_id: Option<String>,
    pub product_id: Option<String>,
    #[serde(rename = "type")]
    pub typ: Option<String>,
    pub category_id: Option<String>,
    pub sort_by: Option<String>,
    pub sort_order: Option<String>,
    pub view: Option<String>,
    pub availability_mode: Option<String>,
    pub q: Option<String>,
    pub limit: Option<String>,
    pub days: Option<String>,
    pub bin_location_id: Option<String>,
    pub variant_id: Option<String>,
    pub reference_type: Option<String>,
    pub reference_id: Option<String>,
}

#[derive(Debug, Default, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AdjustBody {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub combo_id: Option<String>,
    pub quantity: Option<Value>,
    pub reason: Option<String>,
    pub confirm_destructive: Option<bool>,
}
#[derive(Debug, Default, Deserialize)]
pub struct BulkAdjustBody {
    #[serde(default)]
    pub items: Vec<AdjustBody>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferBody {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub source_location: Option<String>,
    pub destination_location: Option<String>,
    pub quantity: Option<Value>,
    pub notes: Option<String>,
    pub source_bin_id: Option<String>,
    pub destination_bin_id: Option<String>,
    pub idempotency_key: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
pub struct RejectBody {
    pub reason: Option<String>,
}
#[derive(Debug, Default, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PhysicalItem {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub warehouse_id: Option<String>,
    pub quantity: Option<Value>,
    pub reason: Option<String>,
    pub bin_location_id: Option<String>,
    pub unit_cost: Option<Value>,
    pub confirm_destructive: Option<bool>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhysicalBulkBody {
    pub warehouse_id: Option<String>,
    pub reason: Option<String>,
    #[serde(default)]
    pub items: Vec<PhysicalItem>,
    pub confirm_destructive: Option<bool>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateReservationBody {
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub warehouse_id: Option<String>,
    pub quantity: Option<Value>,
    pub note: Option<String>,
    pub idempotency_key: Option<String>,
}
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileBody {
    pub confirmed: Option<bool>,
    pub backup_id: Option<String>,
    pub row_ids: Option<Vec<String>>,
    pub dry_run: Option<bool>,
}
