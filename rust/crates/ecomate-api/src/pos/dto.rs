//! POS request DTOs; money as exact decimal strings.

use serde::Deserialize;

/// One sale line.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaleLineDto {
    /// Product/variant id.
    pub item_id: String,
    /// Unit price decimal string.
    pub unit_price: String,
    /// Quantity.
    pub quantity: i64,
    /// Line discount decimal string.
    pub discount: Option<String>,
}

/// One payment leg.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentDto {
    /// Method name.
    pub method: String,
    /// Amount decimal string.
    pub amount: String,
}

/// POS order create body.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PosOrderDto {
    /// Sale lines.
    pub items: Vec<SaleLineDto>,
    /// Order discount decimal string.
    pub discount: Option<String>,
    /// Payments; empty = implicit CASH full total (Node).
    pub payments: Option<Vec<PaymentDto>>,
}
