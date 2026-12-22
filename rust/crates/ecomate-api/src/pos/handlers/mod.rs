//! POS handlers: sessions/customers/products/stock/transfer
//! SQL legs; sale-create tx (stock+journal+commission)
//! validate-then-501 honest, never fake PAID order.
use super::dto::*;
use super::repo;
use crate::guard::AuthUser;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::HeaderMap;
use ecomate_db::{DbPool, with_tenant};
use ecomate_domain::pos::{PosPayment, SaleLine, sale_totals, validate_payments_exact};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::str::FromStr;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone)]
pub struct PosState {
    pub db: Arc<DbPool>,
}

fn session_header(headers: &HeaderMap) -> Result<String, ApiError> {
    headers
        .get("x-pos-session-id")
        .and_then(|v| v.to_str().ok())
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .ok_or_else(|| ApiError::bad("POS session required (x-pos-session-id header)"))
}

const SESSION_J: &str = "((to_jsonb(s)-'tenant_id')||jsonb_build_object('tenantId',s.tenant_id::text,\
'openingBalance',s.\"openingBalance\"::text,'closingBalance',s.\"closingBalance\"::text,\
'expectedBalance',s.\"expectedBalance\"::text,'status',s.status::text))";

mod sessions_customers;
pub use sessions_customers::*;
mod products_stock;
pub use products_stock::*;
mod orders;
pub use orders::*;
