//! Request DTOs (query shapes mirror Node controllers).

use serde::Deserialize;

/// Pagination query; Node defaults page 1, perPage 20, cap 100.
#[derive(Debug, Deserialize)]
pub struct PageQuery {
    /// 1-based page.
    pub page: Option<i64>,
    /// Page size, clamped 1..=100. Admin sends `perPage`.
    #[serde(alias = "perPage")]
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

/// GET /api/orders query (Node OrdersController.findAll). All
/// values arrive as strings; Node parseInt/clamp rules apply in
/// `plan()`. Unknown keys are ignored, as in Node.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrdersListQuery {
    pub page: Option<String>,
    pub per_page: Option<String>,
    pub search: Option<String>,
    pub status_id: Option<String>,
    pub payment_status: Option<String>,
    pub courier: Option<String>,
    pub assigned_to_id: Option<String>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub sort: Option<String>,
    pub order: Option<String>,
    pub include_trashed: Option<String>,
    pub trashed_only: Option<String>,
    pub kind: Option<String>,
    #[serde(rename = "type")]
    pub typ: Option<String>,
    pub store_id: Option<String>,
    pub sales_channel_type: Option<String>,
    pub showroom_id: Option<String>,
    pub marketing_channel: Option<String>,
    /// Phase 7 source EcoMate Website filter (flag-gated).
    pub website_id: Option<String>,
}

/// Validated Node findAll plan (orders.service.ts findAll).
#[derive(Debug, Clone, PartialEq)]
pub struct OrdersListPlan {
    pub page: i64,
    pub per_page: i64,
    pub search: Option<String>,
    pub status_id: Option<String>,
    pub payment_status: Option<String>,
    pub courier: Option<String>,
    /// Some(None) = 'unassigned' (assignedToId IS NULL).
    pub assigned_to_id: Option<Option<String>>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub sort_field: &'static str,
    pub sort_asc: bool,
    /// "live" | "all" | "only" (trashedAt predicate).
    pub trashed: &'static str,
    pub kind: Option<String>,
    pub exchange_scope: Option<String>,
    /// Some(None) = storeId 'native' (storeId IS NULL).
    pub store_id: Option<Option<String>>,
    pub sales_channel_type: Option<String>,
    pub showroom_id: Option<String>,
    pub marketing_channel: Option<String>,
    /// NEW_SALES_CHANNEL_MODEL_ENABLED=true (canonical columns).
    pub canonical_channels: bool,
    /// Phase 7: WEBSITE_COMMERCE_ENABLED (row website fields).
    pub website_fields: bool,
    /// Phase 7 source-website filter; None = all/dark.
    pub website_id: Option<uuid::Uuid>,
}

fn parse_int(s: &Option<String>) -> Option<i64> {
    // Node parseInt: leading integer prefix, NaN when absent.
    let s = s.as_deref()?.trim_start();
    let (sign, rest) = match s.strip_prefix('-') {
        Some(r) => (-1i64, r),
        None => (1, s.strip_prefix('+').unwrap_or(s)),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    digits.parse::<i64>().ok().map(|n| sign * n)
}

fn nonempty(s: &Option<String>) -> Option<String> {
    s.clone().filter(|v| !v.is_empty())
}

impl OrdersListQuery {
    /// Node findAll validation/clamps. Err = exact 400 message.
    pub fn plan(&self) -> Result<OrdersListPlan, String> {
        let raw_page = parse_int(&self.page).unwrap_or(0);
        let page = if raw_page > 0 { raw_page } else { 1 };
        let raw_per = parse_int(&self.per_page).unwrap_or(0);
        let per_page = if raw_per > 0 { raw_per.min(1000) } else { 10 };
        let kind =
            nonempty(&self.kind).filter(|k| matches!(k.as_str(), "SALE" | "RETURN" | "EXCHANGE"));
        let mut exchange_scope = None;
        if let Some(t) = &self.typ {
            if kind.as_deref() != Some("EXCHANGE") {
                return Err("The 'type' filter only applies with kind=EXCHANGE.".into());
            }
            if t != "FULL" && t != "PARTIAL" {
                return Err(format!(
                    "Invalid exchange type filter: {t}. Use FULL or PARTIAL."
                ));
            }
            exchange_scope = Some(t.clone());
        }
        let sort_field = match self.sort.as_deref() {
            Some("createdAt") => "createdAt",
            Some("updatedAt") => "updatedAt",
            Some("total") => "total",
            Some("subtotal") => "subtotal",
            Some("displayId") => "displayId",
            Some("id") => "id",
            _ => "createdAt",
        };
        Ok(OrdersListPlan {
            page,
            per_page,
            search: nonempty(&self.search),
            status_id: nonempty(&self.status_id),
            payment_status: nonempty(&self.payment_status),
            courier: nonempty(&self.courier),
            assigned_to_id: match nonempty(&self.assigned_to_id).as_deref() {
                None => None,
                Some("unassigned") => Some(None),
                Some(v) => Some(Some(v.to_string())),
            },
            date_from: nonempty(&self.date_from),
            date_to: nonempty(&self.date_to),
            sort_field,
            sort_asc: self.order.as_deref() == Some("asc"),
            trashed: if self.trashed_only.as_deref() == Some("true") {
                "only"
            } else if self.include_trashed.as_deref() == Some("true") {
                "all"
            } else {
                "live"
            },
            kind,
            exchange_scope,
            store_id: match nonempty(&self.store_id).as_deref() {
                None => None,
                Some("native") => Some(None),
                Some(v) => Some(Some(v.to_string())),
            },
            sales_channel_type: nonempty(&self.sales_channel_type),
            showroom_id: nonempty(&self.showroom_id),
            marketing_channel: nonempty(&self.marketing_channel),
            canonical_channels: std::env::var("NEW_SALES_CHANNEL_MODEL_ENABLED")
                .map(|v| v == "true")
                .unwrap_or(false),
            website_fields: crate::website_commerce::enabled(),
            // Server-side only: a client-supplied websiteId on
            // order CREATE is never read (tag is host-resolved);
            // here it is a staff list filter, validated uuid.
            website_id: crate::website_commerce::parse_website_filter(
                self.website_id.as_deref(),
                crate::website_commerce::enabled(),
            )?,
        })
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
    /// Idempotency key: one per checkout attempt, reused on
    /// retry. Same (tenant, key) returns the first order
    /// instead of creating a duplicate. Absent = legacy.
    /// The `Idempotency-Key` header overrides this field.
    pub idempotency_key: Option<String>,
}
