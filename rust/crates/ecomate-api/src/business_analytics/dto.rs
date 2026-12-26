//! Business-analytics DTOs: `analytics-filter.dto.ts` + per-endpoint
//! query DTOs (expenses/sales/customers/marketing/inventory/products).
//! Validation mirrors class-validator messages where Node pins them;
//! enum fields whose value sets live in `database/shared-types`
//! (salesChannel) are accepted as strings and bound as text — an
//! unknown value matches no rows instead of Node's 400 (documented
//! divergence in ANALYTICS-COVERAGE.md).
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
    fn from(e: DbError) -> Self {
        // Never swallow: a bare http 500 with no DB error in the log
        // hid the inventory/value root cause (2026-12-26).
        tracing::error!(error = %e, "business-analytics db error");
        Self(HttpError::internal())
    }
}
impl From<sqlx::Error> for ApiError {
    fn from(e: sqlx::Error) -> Self {
        tracing::error!(error = %e, "business-analytics query failed");
        Self(HttpError::internal())
    }
}
impl ApiError {
    pub fn bad(m: impl Into<String>) -> Self {
        Self(HttpError::bad_request(m))
    }
    #[allow(dead_code)]
    /// Honest 501 for a named unported leg (never a fake aggregate).
    pub fn not_ported(gap: &str) -> Self {
        Self(HttpError::new(
            501,
            format!("not yet ported (wave 15 business-analytics: {gap})"),
        ))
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

/// The single shared filter (`AnalyticsFilterDto`) plus every
/// per-endpoint extension field; each handler validates its subset.
#[derive(Debug, Default, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FilterQuery {
    pub preset: Option<String>,
    pub start_date: Option<String>,
    pub end_date: Option<String>,
    pub granularity: Option<String>,
    pub source: Option<String>,
    pub sales_channel: Option<String>,
    pub channel: Option<String>,
    pub channel_entity: Option<String>,
    pub source_slug: Option<String>,
    pub acquisition_type: Option<String>,
    pub marketing_source: Option<String>,
    pub sales_channel_type: Option<String>,
    pub store_id: Option<String>,
    pub showroom_id: Option<String>,
    pub marketing_channel: Option<String>,
    pub payment_method: Option<String>,
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub category_id: Option<String>,
    pub location: Option<String>,
    pub customer_segment: Option<String>,
    pub warehouse_id: Option<String>,
    pub delivery_outcome: Option<String>,
    pub collection_status: Option<String>,
    // Per-endpoint extensions.
    pub expense_category_id: Option<String>,
    pub expense_kind: Option<String>,
    pub search: Option<String>,
    pub sort: Option<String>,
    pub dir: Option<String>,
    pub page: Option<String>,
    pub page_size: Option<String>,
    pub segment: Option<String>,
}

fn is_in(v: &Option<String>, allowed: &[&str], field: &str) -> Result<(), ApiError> {
    if let Some(v) = v
        && !allowed.contains(&v.as_str())
    {
        return Err(ApiError::bad(format!(
            "{field} must be one of the following values: {}",
            allowed.join(", ")
        )));
    }
    Ok(())
}

/// Node `AnalyticsFilterDto` validation (class-validator).
pub fn validate(q: &FilterQuery) -> Result<(), ApiError> {
    is_in(
        &q.preset,
        &[
            "today",
            "yesterday",
            "last_7_days",
            "last_30_days",
            "this_month",
            "this_quarter",
            "this_year",
            "custom",
        ],
        "preset",
    )?;
    for (v, n) in [(&q.start_date, "startDate"), (&q.end_date, "endDate")] {
        if let Some(d) = v {
            let ok = d.len() == 10
                && d.as_bytes()[4] == b'-'
                && d.as_bytes()[7] == b'-'
                && d.chars().filter(|c| *c != '-').all(|c| c.is_ascii_digit());
            if !ok {
                return Err(ApiError::bad(format!("{n} must be YYYY-MM-DD")));
            }
        }
    }
    is_in(
        &q.granularity,
        &["hour", "day", "week", "month"],
        "granularity",
    )?;
    is_in(&q.source, &["POS", "ECOMMERCE", "MANUAL"], "source")?;
    is_in(
        &q.channel,
        &["WEBSITE", "MESSAGING", "PHONE_CALL", "POS"],
        "channel",
    )?;
    is_in(
        &q.acquisition_type,
        &["PAID", "ORGANIC", "UNKNOWN"],
        "acquisitionType",
    )?;
    is_in(
        &q.sales_channel_type,
        &["ONLINE", "OFFLINE"],
        "salesChannelType",
    )?;
    is_in(
        &q.customer_segment,
        &["new", "returning", "vip"],
        "customerSegment",
    )?;
    is_in(
        &q.delivery_outcome,
        &["delivered", "returned", "in_fulfilment", "cancelled"],
        "deliveryOutcome",
    )?;
    is_in(
        &q.collection_status,
        &["online-collected", "cod-unavailable"],
        "collectionStatus",
    )?;
    Ok(())
}

/// Node `newSalesChannelModelEnabled`: env flag, fail-closed.
/// P8 canonical dimensions apply only when on; off = ignored.
pub fn p8_enabled() -> bool {
    std::env::var("NEW_SALES_CHANNEL_MODEL_ENABLED").as_deref() == Ok("true")
}

/// Kept for call-site symmetry: P8 fields are never an error; the
/// cohort SQL honours them iff `p8_enabled()` (Node flag-off ignores).
pub fn reject_p8(_q: &FilterQuery) -> Result<(), ApiError> {
    Ok(())
}

/// Pagination shared by sales/customers/marketing/expenses DTOs:
/// integer page >= 1 else 1; pageSize integer in 1..=100 else 20.
/// Node `@Type(() => Number)` + `@IsInt/@Min/@Max` 400s — replicated.
pub fn pagination(q: &FilterQuery) -> Result<(i64, i64), ApiError> {
    let parse = |v: &Option<String>, name: &str| -> Result<Option<i64>, ApiError> {
        match v {
            None => Ok(None),
            Some(s) => s
                .parse::<i64>()
                .map(Some)
                .map_err(|_| ApiError::bad(format!("{name} must be an integer number"))),
        }
    };
    let page_raw = parse(&q.page, "page")?;
    let size_raw = parse(&q.page_size, "pageSize")?;
    if let Some(p) = page_raw
        && p < 1
    {
        return Err(ApiError::bad("page must not be less than 1"));
    }
    if let Some(s) = size_raw {
        if s < 1 {
            return Err(ApiError::bad("pageSize must not be less than 1"));
        }
        if s > 100 {
            return Err(ApiError::bad("pageSize must not be greater than 100"));
        }
    }
    Ok((
        page_raw.filter(|p| *p >= 1).unwrap_or(1),
        size_raw.filter(|s| (1..=100).contains(s)).unwrap_or(20),
    ))
}

/// Inventory pagination: floor/clamp, never 400 (`inventoryPagination`).
pub fn inventory_pagination(q: &FilterQuery) -> (i64, i64) {
    let num = |v: &Option<String>| {
        v.as_deref()
            .and_then(|s| s.parse::<f64>().ok())
            .map(|x| x.floor() as i64)
            .filter(|x| *x != 0)
    };
    (
        num(&q.page).unwrap_or(1).max(1),
        num(&q.page_size).unwrap_or(20).clamp(1, 100),
    )
}

impl FilterQuery {
    /// Echo of the filter as Node `meta.filters` (only set fields).
    pub fn to_json(&self) -> Value {
        let pairs: [(&str, &Option<String>); 32] = [
            ("preset", &self.preset),
            ("startDate", &self.start_date),
            ("endDate", &self.end_date),
            ("granularity", &self.granularity),
            ("source", &self.source),
            ("salesChannel", &self.sales_channel),
            ("channel", &self.channel),
            ("channelEntity", &self.channel_entity),
            ("sourceSlug", &self.source_slug),
            ("acquisitionType", &self.acquisition_type),
            ("marketingSource", &self.marketing_source),
            ("salesChannelType", &self.sales_channel_type),
            ("storeId", &self.store_id),
            ("showroomId", &self.showroom_id),
            ("marketingChannel", &self.marketing_channel),
            ("paymentMethod", &self.payment_method),
            ("productId", &self.product_id),
            ("variantId", &self.variant_id),
            ("categoryId", &self.category_id),
            ("location", &self.location),
            ("customerSegment", &self.customer_segment),
            ("warehouseId", &self.warehouse_id),
            ("deliveryOutcome", &self.delivery_outcome),
            ("collectionStatus", &self.collection_status),
            ("expenseCategoryId", &self.expense_category_id),
            ("expenseKind", &self.expense_kind),
            ("search", &self.search),
            ("sort", &self.sort),
            ("dir", &self.dir),
            ("segment", &self.segment),
            ("page", &self.page),
            ("pageSize", &self.page_size),
        ];
        let mut map = serde_json::Map::new();
        for (k, v) in pairs {
            if let Some(v) = v {
                if (k == "page" || k == "pageSize")
                    && let Ok(n) = v.parse::<i64>()
                {
                    map.insert(k.into(), Value::from(n));
                    continue;
                }
                map.insert(k.into(), Value::String(v.clone()));
            }
        }
        Value::Object(map)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    #[test]
    fn validate_enums_and_dates() {
        assert!(validate(&FilterQuery::default()).is_ok());
        assert!(
            validate(&FilterQuery {
                preset: Some("x".into()),
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            validate(&FilterQuery {
                start_date: Some("2026/01/01".into()),
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            validate(&FilterQuery {
                customer_segment: Some("vip".into()),
                ..Default::default()
            })
            .is_ok()
        );
    }
    #[test]
    fn pagination_clamps_and_400s() {
        assert_eq!(pagination(&FilterQuery::default()).unwrap(), (1, 20));
        let q = FilterQuery {
            page: Some("3".into()),
            page_size: Some("50".into()),
            ..Default::default()
        };
        assert_eq!(pagination(&q).unwrap(), (3, 50));
        let bad = FilterQuery {
            page_size: Some("101".into()),
            ..Default::default()
        };
        assert!(pagination(&bad).is_err());
    }
}
