//! Request DTOs (query shapes mirror Node controllers).

use serde::Deserialize;

/// Pagination query; Node defaults page 1, perPage 20, cap 100.
#[derive(Debug, Deserialize)]
pub struct PageQuery {
    /// 1-based page.
    pub page: Option<i64>,
    /// Page size, clamped 1..=100.
    pub per_page: Option<i64>,
    /// Search term (wired with search parity slice).
    pub search: Option<String>,
}

impl PageQuery {
    /// (limit, offset) with Node clamps.
    pub fn bounds(&self) -> (i64, i64) {
        let page = self.page.unwrap_or(1).max(1);
        let per = self.per_page.unwrap_or(20).clamp(1, 100);
        (per, (page - 1) * per)
    }
}

/// GET /api/coupons/validate query.
#[derive(Debug, Deserialize)]
pub struct CouponValidateQuery {
    /// Coupon code, exact match.
    pub code: String,
    /// Guest phone for per-customer cap key.
    pub phone: Option<String>,
}
