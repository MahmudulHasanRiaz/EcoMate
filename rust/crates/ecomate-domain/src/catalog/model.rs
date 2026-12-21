//! Catalog value objects (Batch 2 lane A).

use rust_decimal::Decimal;

/// Product availability modes (Node DTO `@IsIn`, exact values).
pub const AVAILABILITY_MODES: [&str; 4] = [
    "ALWAYS_IN_STOCK",
    "ALWAYS_OUT_OF_STOCK",
    "MANAGED_STOCK",
    "INVENTORY_CONTROLLED",
];

/// Sort keys Node allowlists in findAll; anything else is dropped.
pub const ALLOWED_SORTS: [&str; 5] = ["createdAt", "basePrice", "price", "popularity", "name"];

/// Variant price pair for effective-price computation: (price, salePrice).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VariantPrice {
    /// Regular price, if set.
    pub price: Option<Decimal>,
    /// Sale price, if set; wins over `price` (Node `salePrice ?? price`).
    pub sale_price: Option<Decimal>,
}
