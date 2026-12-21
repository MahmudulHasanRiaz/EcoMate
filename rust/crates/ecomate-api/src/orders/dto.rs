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

/// POST /api/orders item (Node OrderItemDto). Money as JSON number;
/// converted via its string form (Node String(n) exactness pin).
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateOrderItemDto {
    /// Product id.
    pub product_id: Option<String>,
    /// Variant id.
    pub variant_id: Option<String>,
    /// Combo id.
    pub combo_id: Option<String>,
    /// Combo variant selection productId -> variantId.
    pub combo_selection: Option<std::collections::HashMap<String, String>>,
    /// Customization selection (resolution leg remaining).
    pub customization: Option<serde_json::Value>,
    /// Quantity 1..=9999.
    pub quantity: i64,
    /// Client price (server re-resolves for catalog items).
    pub price: serde_json::Number,
    /// Manual product-less line (staff only).
    pub is_manual: Option<bool>,
    /// Manual line name.
    pub manual_name: Option<String>,
    /// Manual line cost.
    pub cost: Option<serde_json::Number>,
}

/// POST /api/orders body (Node CreateOrderDto, native path fields).
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateOrderDto {
    /// Customer profile id (ignored for guests, forced for customers).
    pub customer_id: Option<String>,
    /// 1..=100 items.
    pub items: Vec<CreateOrderItemDto>,
    /// Staff shipping override.
    pub shipping_charge: Option<serde_json::Number>,
    /// Shipping option id (options mode).
    pub selected_shipping_option_id: Option<String>,
    /// Staff manual discount value.
    pub discount: Option<serde_json::Number>,
    /// 'flat' | 'percentage'.
    pub discount_type: Option<String>,
    /// Shipping address object.
    pub shipping_address: Option<serde_json::Value>,
    /// Billing address object.
    pub billing_address: Option<serde_json::Value>,
    /// Customer notes.
    pub customer_notes: Option<String>,
    /// Office notes.
    pub office_notes: Option<String>,
    /// Guest name.
    pub guest_name: Option<String>,
    /// Guest phone (normalized server-side).
    pub guest_phone: Option<String>,
    /// Secondary phone.
    pub secondary_phone: Option<String>,
    /// Guest email.
    pub guest_email: Option<String>,
    /// Coupon code.
    pub coupon_code: Option<String>,
    /// Courier cost snapshot.
    pub shipping_cost: Option<serde_json::Number>,
    /// 'manual' | 'courier_default'.
    pub shipping_cost_source: Option<String>,
    /// FULL_PAYMENT | PARTIAL_PAYMENT | CASH_ON_DELIVERY.
    pub payment_option_type: Option<String>,
    /// Gateway code.
    pub gateway_code: Option<String>,
    /// Payment account id.
    pub account_id: Option<String>,
    /// Partial advance amount.
    pub partial_amount: Option<serde_json::Number>,
    /// District.
    pub district: Option<String>,
    /// Thana.
    pub thana: Option<String>,
    /// SalesChannel enum text.
    pub sales_channel: Option<String>,
    /// Source platform.
    pub source_platform: Option<String>,
    /// Source type.
    pub source_type: Option<String>,
    /// Source entity.
    pub source_entity: Option<String>,
    /// Showroom warehouse id.
    pub showroom_id: Option<String>,
    /// SalesChannelV2 enum text.
    pub channel: Option<String>,
    /// Channel entity.
    pub channel_entity: Option<String>,
    /// Source slug.
    pub source_slug: Option<String>,
    /// AcquisitionType enum text.
    pub acquisition_type: Option<String>,
    /// Attribution object (snapshot leg remaining).
    pub attribution: Option<serde_json::Value>,
    /// Tracking session token.
    pub tracking_session_id: Option<String>,
}
