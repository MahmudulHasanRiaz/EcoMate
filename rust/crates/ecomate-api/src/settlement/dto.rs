//! Settlement request shapes.

use serde::Deserialize;

/// POST /api/hr/commissions/v2/rules/preview body (subset; Node DTO
/// fields unverified — money as exact strings, never f64).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewRuleDto {
    /// 'fixed' | 'percentage'.
    pub amount_type: String,
    /// Amount/percent exact string.
    pub amount: String,
    /// 'order_total' | 'subtotal'.
    pub value_basis: Option<String>,
    /// Min order gate exact string.
    pub min_order_amount: Option<String>,
    /// Cap exact string.
    pub cap_per_order: Option<String>,
    /// Sample order total exact string.
    pub order_total: String,
    /// Sample subtotal exact string.
    pub order_subtotal: Option<String>,
}
