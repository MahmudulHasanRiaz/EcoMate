//! Recognised-cohort order fetch. Node: repo `orders()` +
//! `buildOrderWhere` + `recognisedCohortWhere` + `paymentsCash` +
//! `settlementRows`. One superset projection serves pnl/sales/
//! customers/marketing/fulfillment/products/overview.
//! Fixed nullable binds: $1 tenant, then filter binds in order.
use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgConnection, Row};
use std::collections::HashMap;
use uuid::Uuid;

use super::cohort_filter::{bind_filter, cohort_sql, filter_sql};
use super::dto::{ApiError, FilterQuery};
use super::repo::{dec, dec_opt, epoch_ms, int_opt, text, ts};
pub use super::repo_settlement::{
    CashPayment, CodSettlement, fetch_booked, fetch_cash, fetch_consumptions, load_settlements,
};
use super::return_impact::{ReceivedReturn, ReturnMatchItem};

#[derive(Clone)]
pub struct OrderItem {
    pub id: String,
    pub product_id: Option<String>,
    pub variant_id: Option<String>,
    pub price: Decimal,
    pub quantity: i64,
    pub cost_snapshot: Option<Decimal>,
    pub cost_type: Option<String>,
    pub addon_amount: Decimal,
    pub addon_cost_amount: Decimal,
    pub source_warehouse_id: Option<String>,
    pub category_ids: Vec<String>,
    pub primary_category: Option<(String, String)>,
    pub combo_components: Vec<ComboComponent>,
    pub marketing_cost: Decimal,
}

#[derive(Clone)]
pub struct ComboComponent {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub total_quantity: i64,
    pub category_ids: Vec<String>,
    pub primary_category: Option<(String, String)>,
}

#[derive(Clone)]
pub struct OrderPayment {
    pub amount: Decimal,
    pub status: String,
    pub gateway_code: String,
    pub fee_amount: Option<Decimal>,
    pub applied_credit_amount: Option<Decimal>,
    pub created_at_ms: i64,
}

#[derive(Clone)]
pub struct OrderRefund {
    pub amount: Decimal,
    pub status: String,
    pub processed_at_ms: Option<i64>,
    pub created_at_ms: i64,
}

#[derive(Clone)]
pub struct OrderRow {
    pub id: String,
    pub display_id: String,
    pub total: Decimal,
    pub subtotal: Decimal,
    pub shipping_charge: Decimal,
    pub discount: Decimal,
    pub discount_type: String,
    pub source: Option<String>,
    pub sales_channel: Option<String>,
    pub channel: Option<String>,
    pub sales_channel_type: Option<String>,
    pub marketing_channel: Option<String>,
    pub timeline: Value,
    pub created_at_ms: i64,
    pub payment_option_type: Option<String>,
    pub payment_status: Option<String>,
    pub customer_id: Option<String>,
    pub customer_phone: Option<String>,
    pub guest_phone: Option<String>,
    pub shipping_cost: Option<Decimal>,
    pub shipping_cost_source: Option<String>,
    pub tracking_session_id: Option<String>,
    pub status_name: String,
    pub items: Vec<OrderItem>,
    pub payments: Vec<OrderPayment>,
    pub refunds: Vec<OrderRefund>,
    pub returns: Vec<ReceivedReturn>,
    pub dispatch_delivered_at_ms: Option<i64>,
    pub attribution_slug: Option<String>,
    pub channel_entity: Option<String>,
    pub source_slug: Option<String>,
    pub acquisition_type: Option<String>,
    pub customer_city: Option<String>,
    pub customer_state: Option<String>,
    pub customer_zip: Option<String>,
    pub customer_name: Option<String>,
    pub customer_profile_phone: Option<String>,
}

impl OrderRow {
    pub fn return_match_items(&self) -> Vec<ReturnMatchItem> {
        self.items
            .iter()
            .map(|i| ReturnMatchItem {
                product_id: i.product_id.clone(),
                variant_id: i.variant_id.clone(),
                price: i.price,
                quantity: i.quantity,
                cost_snapshot: i.cost_snapshot,
                addon_amount: i.addon_amount,
                addon_cost_amount: i.addon_cost_amount,
            })
            .collect()
    }
    pub fn effective_discount(&self) -> Decimal {
        if self.discount_type == "percentage" {
            self.subtotal * (self.discount / Decimal::from(100))
        } else {
            self.discount
        }
    }
    pub fn line_grosses(&self) -> Vec<Decimal> {
        self.items
            .iter()
            .map(|i| i.price * Decimal::from(i.quantity) + i.addon_amount)
            .collect()
    }
}

/// Cohort bound mode (Node recognisedCohortWhere options / none).
#[derive(Clone, Copy, PartialEq)]
pub enum CohortMode {
    /// recognisedCohortWhere default.
    Recognised,
    /// + strip inputs (created in range / open orders).
    RecognisedStrip,
    /// + lifetime (revenueDate <= end).
    RecognisedLifetime,
    /// No date bound (sales fetchContext).
    All,
}

/// Fetch cohort orders (superset projection + children).
pub async fn fetch_orders(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    q: &FilterQuery,
    mode: CohortMode,
    start_ms: i64,
    end_ms: i64,
) -> Result<Vec<OrderRow>, ApiError> {
    let sql = format!(
        "SELECT o.id, o.\"displayId\" AS \"displayId\", o.total::text AS total, \
         o.subtotal::text AS subtotal, o.\"shippingCharge\"::text AS \"shippingCharge\", \
         o.discount::text AS discount, o.\"discountType\" AS \"discountType\", \
         o.source::text AS source, o.\"salesChannel\"::text AS \"salesChannel\", \
         o.channel::text AS channel, o.\"salesChannelType\"::text AS \"salesChannelType\", \
         o.\"marketingChannel\"::text AS \"marketingChannel\", o.timeline, \
         {} AS \"createdAtMs\", o.\"paymentOptionType\"::text AS \"paymentOptionType\", \
         o.\"paymentStatus\"::text AS \"paymentStatus\", o.\"customerId\" AS \"customerId\", \
         o.\"customerPhone\" AS \"customerPhone\", o.\"guestPhone\" AS \"guestPhone\", \
         o.\"shippingCost\"::text AS \"shippingCost\", \
         o.\"shippingCostSource\" AS \"shippingCostSource\", \
         o.\"trackingSessionId\" AS \"trackingSessionId\", st.name AS \"statusName\", \
         o.\"channelEntity\" AS \"channelEntity\", o.\"sourceSlug\" AS \"sourceSlug\", \
         o.\"acquisitionType\"::text AS \"acquisitionType\", \
         o.\"customerCity\" AS \"customerCity\", o.\"customerState\" AS \"customerState\", \
         o.\"customerZip\" AS \"customerZip\", \
         c.name AS \"custName\", c.phone AS \"custPhone\" \
         FROM \"Order\" o \
         LEFT JOIN \"OrderStatus\" st ON st.id = o.\"statusId\" AND st.tenant_id = $1::uuid \
         LEFT JOIN \"CustomerProfile\" c ON c.id = o.\"customerId\" AND c.tenant_id = $1::uuid \
         WHERE o.tenant_id = $1::uuid AND {} AND {}",
        epoch_ms("o.\"createdAt\""),
        filter_sql(),
        cohort_sql(mode)
    );
    let rows = bind_filter(sqlx::query(AssertSqlSafe(sql)).bind(tenant_id), q)
        .bind(ts(start_ms))
        .bind(ts(end_ms))
        .bind(mode == CohortMode::RecognisedLifetime)
        .bind(mode == CohortMode::RecognisedStrip)
        .fetch_all(&mut *conn)
        .await?;
    let mut orders: Vec<OrderRow> = rows
        .iter()
        .map(|r| OrderRow {
            id: text(r, "id").unwrap_or_default(),
            display_id: text(r, "displayId").unwrap_or_default(),
            total: dec(r, "total"),
            subtotal: dec(r, "subtotal"),
            shipping_charge: dec(r, "shippingCharge"),
            discount: dec(r, "discount"),
            discount_type: text(r, "discountType").unwrap_or_default(),
            source: text(r, "source"),
            sales_channel: text(r, "salesChannel"),
            channel: text(r, "channel"),
            sales_channel_type: text(r, "salesChannelType"),
            marketing_channel: text(r, "marketingChannel"),
            timeline: r
                .try_get::<Option<Value>, _>("timeline")
                .ok()
                .flatten()
                .unwrap_or(Value::Null),
            created_at_ms: int_opt(r, "createdAtMs").unwrap_or(0),
            payment_option_type: text(r, "paymentOptionType"),
            payment_status: text(r, "paymentStatus"),
            customer_id: text(r, "customerId"),
            customer_phone: text(r, "customerPhone"),
            guest_phone: text(r, "guestPhone"),
            shipping_cost: dec_opt(r, "shippingCost"),
            shipping_cost_source: text(r, "shippingCostSource"),
            tracking_session_id: text(r, "trackingSessionId"),
            status_name: text(r, "statusName").unwrap_or_default(),
            items: Vec::new(),
            payments: Vec::new(),
            refunds: Vec::new(),
            returns: Vec::new(),
            dispatch_delivered_at_ms: None,
            attribution_slug: None,
            channel_entity: text(r, "channelEntity"),
            source_slug: text(r, "sourceSlug"),
            acquisition_type: text(r, "acquisitionType"),
            customer_city: text(r, "customerCity"),
            customer_state: text(r, "customerState"),
            customer_zip: text(r, "customerZip"),
            customer_name: text(r, "custName"),
            customer_profile_phone: text(r, "custPhone"),
        })
        .collect();
    if orders.is_empty() {
        return Ok(orders);
    }
    let ids: Vec<String> = orders.iter().map(|o| o.id.clone()).collect();
    let index: HashMap<String, usize> = orders
        .iter()
        .enumerate()
        .map(|(i, o)| (o.id.clone(), i))
        .collect();

    let items = sqlx::query(
        "SELECT oi.\"orderId\" AS \"orderId\", oi.id, oi.\"productId\" AS \"productId\", \
         oi.\"variantId\" AS \"variantId\", oi.price::text AS price, \
         oi.quantity::bigint AS quantity, oi.\"costSnapshot\"::text AS \"costSnapshot\", \
         oi.\"costType\" AS \"costType\", oi.\"isManual\" AS \"isManual\", \
         oi.\"manualName\" AS \"manualName\", oi.\"addonAmount\"::text AS \"addonAmount\", \
         oi.\"addonCostAmount\"::text AS \"addonCostAmount\", \
         oi.\"sourceWarehouseId\" AS \"sourceWarehouseId\" \
         FROM \"OrderItem\" oi WHERE oi.tenant_id = $1::uuid AND oi.\"orderId\" = ANY($2)",
    )
    .bind(tenant_id)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?;
    for r in &items {
        if let Some(i) = text(r, "orderId").and_then(|id| index.get(&id).copied()) {
            orders[i].items.push(OrderItem {
                id: text(r, "id").unwrap_or_default(),
                product_id: text(r, "productId"),
                variant_id: text(r, "variantId"),
                price: dec(r, "price"),
                quantity: int_opt(r, "quantity").unwrap_or(0),
                cost_snapshot: dec_opt(r, "costSnapshot"),
                cost_type: text(r, "costType"),
                addon_amount: dec_opt(r, "addonAmount").unwrap_or_default(),
                addon_cost_amount: dec_opt(r, "addonCostAmount").unwrap_or_default(),
                source_warehouse_id: text(r, "sourceWarehouseId"),
                category_ids: Vec::new(),
                primary_category: None,
                combo_components: Vec::new(),
                marketing_cost: Decimal::ZERO,
            });
        }
    }
    let payments = sqlx::query(AssertSqlSafe(format!(
        "SELECT pay.\"orderId\" AS \"orderId\", pay.amount::text AS amount, \
         pay.status::text AS status, pay.\"gatewayCode\" AS \"gatewayCode\", \
         pay.\"feeAmount\"::text AS \"feeAmount\", \
         pay.\"appliedCreditAmount\"::text AS \"appliedCreditAmount\", \
         {} AS \"createdAtMs\" FROM \"Payment\" pay \
         WHERE pay.tenant_id = $1::uuid AND pay.\"orderId\" = ANY($2)",
        epoch_ms("pay.\"createdAt\"")
    )))
    .bind(tenant_id)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?;
    for r in &payments {
        if let Some(i) = text(r, "orderId").and_then(|id| index.get(&id).copied()) {
            orders[i].payments.push(OrderPayment {
                amount: dec(r, "amount"),
                status: text(r, "status").unwrap_or_default(),
                gateway_code: text(r, "gatewayCode").unwrap_or_default(),
                fee_amount: dec_opt(r, "feeAmount"),
                applied_credit_amount: dec_opt(r, "appliedCreditAmount"),
                created_at_ms: int_opt(r, "createdAtMs").unwrap_or(0),
            });
        }
    }
    let refunds = sqlx::query(AssertSqlSafe(format!(
        "SELECT rf.\"orderId\" AS \"orderId\", rf.amount::text AS amount, rf.status, \
         {} AS \"processedAtMs\", {} AS \"createdAtMs\" FROM \"Refund\" rf \
         WHERE rf.tenant_id = $1::uuid AND rf.\"orderId\" = ANY($2)",
        epoch_ms("rf.\"processedAt\""),
        epoch_ms("rf.\"createdAt\"")
    )))
    .bind(tenant_id)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?;
    for r in &refunds {
        if let Some(i) = text(r, "orderId").and_then(|id| index.get(&id).copied()) {
            orders[i].refunds.push(OrderRefund {
                amount: dec(r, "amount"),
                status: text(r, "status").unwrap_or_default(),
                processed_at_ms: int_opt(r, "processedAtMs"),
                created_at_ms: int_opt(r, "createdAtMs").unwrap_or(0),
            });
        }
    }
    let returns = sqlx::query(AssertSqlSafe(format!(
        "SELECT rt.\"orderId\" AS \"orderId\", rt.id, rt.status::text AS status, \
         {} AS \"receivedAtMs\", {} AS \"stockReconciledAtMs\", rt.items \
         FROM \"Return\" rt WHERE rt.tenant_id = $1::uuid \
         AND rt.\"orderId\" = ANY($2) AND rt.status::text = ANY($3)",
        epoch_ms("rt.\"receivedAt\""),
        epoch_ms("rt.\"stockReconciledAt\"")
    )))
    .bind(tenant_id)
    .bind(&ids)
    .bind(vec!["RECEIVED", "RESTOCKED", "CLOSED"])
    .fetch_all(&mut *conn)
    .await?;
    for r in &returns {
        if let Some(i) = text(r, "orderId").and_then(|id| index.get(&id).copied()) {
            orders[i].returns.push(ReceivedReturn {
                status: text(r, "status").unwrap_or_default(),
                received_at_ms: int_opt(r, "receivedAtMs")
                    .or_else(|| int_opt(r, "stockReconciledAtMs")),
                items: r
                    .try_get::<Option<Value>, _>("items")
                    .ok()
                    .flatten()
                    .unwrap_or(Value::Null),
            });
        }
    }
    let dispatches = sqlx::query(AssertSqlSafe(format!(
        "SELECT d.\"orderId\" AS \"orderId\", {} AS \"deliveredAtMs\" \
         FROM \"Dispatch\" d WHERE d.tenant_id = $1::uuid AND d.\"orderId\" = ANY($2)",
        epoch_ms("d.\"deliveredAt\"")
    )))
    .bind(tenant_id)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?;
    for r in &dispatches {
        if let Some(i) = text(r, "orderId").and_then(|id| index.get(&id).copied())
            && let Some(at) = int_opt(r, "deliveredAtMs")
        {
            let cur = orders[i].dispatch_delivered_at_ms;
            orders[i].dispatch_delivered_at_ms = Some(cur.map_or(at, |c| c.max(at)));
        }
    }
    let attributions = sqlx::query(
        "SELECT oa.\"orderId\" AS \"orderId\", mp.slug::text AS slug \
         FROM \"OrderAttribution\" oa \
         LEFT JOIN \"MarketingCampaign\" mc ON mc.id = oa.\"campaignId\" AND mc.tenant_id = $1::uuid \
         LEFT JOIN \"AdAccount\" aa ON aa.id = mc.\"adAccountId\" AND aa.tenant_id = $1::uuid \
         LEFT JOIN \"MarketingConnection\" conn ON conn.id = aa.\"connectionId\" AND conn.tenant_id = $1::uuid \
         LEFT JOIN \"MarketingPlatform\" mp ON mp.id = conn.\"platformId\" \
         WHERE oa.tenant_id = $1::uuid AND oa.\"orderId\" = ANY($2)",
    )
    .bind(tenant_id)
    .bind(&ids)
    .fetch_all(&mut *conn)
    .await?;
    for r in &attributions {
        if let Some(i) = text(r, "orderId").and_then(|id| index.get(&id).copied()) {
            orders[i].attribution_slug = text(r, "slug");
        }
    }
    // Item extras: category ids (primary + links), combo components,
    // attributed ProductMarketingCost per orderItemId (products P&L).
    let item_ids: Vec<String> = orders
        .iter()
        .flat_map(|o| o.items.iter().map(|i| i.id.clone()))
        .collect();
    if !item_ids.is_empty() {
        let mut cat_by_product: HashMap<String, Vec<String>> = HashMap::new();
        let product_ids: Vec<String> = orders
            .iter()
            .flat_map(|o| o.items.iter().filter_map(|i| i.product_id.clone()))
            .collect();
        if !product_ids.is_empty() {
            let rows = sqlx::query(
                "SELECT pr.id, pr.\"categoryId\" AS \"categoryId\" FROM \"Product\" pr \
                 WHERE pr.tenant_id = $1::uuid AND pr.id = ANY($2)",
            )
            .bind(tenant_id)
            .bind(&product_ids)
            .fetch_all(&mut *conn)
            .await?;
            for r in &rows {
                if let (Some(id), Some(cat)) = (text(r, "id"), text(r, "categoryId")) {
                    cat_by_product.entry(id).or_default().push(cat);
                }
            }
            let links = sqlx::query(
                "SELECT pc.\"productId\" AS \"productId\", pc.\"categoryId\" AS \"categoryId\" \
                 FROM \"ProductCategory\" pc \
                 WHERE pc.tenant_id = $1::uuid AND pc.\"productId\" = ANY($2)",
            )
            .bind(tenant_id)
            .bind(&product_ids)
            .fetch_all(&mut *conn)
            .await?;
            for r in &links {
                if let (Some(id), Some(cat)) = (text(r, "productId"), text(r, "categoryId")) {
                    let list = cat_by_product.entry(id).or_default();
                    if !list.contains(&cat) {
                        list.push(cat);
                    }
                }
            }
        }
        let cc_rows = sqlx::query(
            "SELECT cc.\"orderItemId\" AS \"orderItemId\", cc.\"productId\" AS \"productId\", \
             cc.\"variantId\" AS \"variantId\", cc.\"totalQuantity\"::bigint AS \"totalQuantity\" \
             FROM \"OrderItemComboComponent\" cc \
             WHERE cc.tenant_id = $1::uuid AND cc.\"orderItemId\" = ANY($2)",
        )
        .bind(tenant_id)
        .bind(&item_ids)
        .fetch_all(&mut *conn)
        .await?;
        // combo component product categories (may exceed line products)
        let cc_product_ids: Vec<String> = cc_rows
            .iter()
            .filter_map(|r| text(r, "productId"))
            .filter(|id| !cat_by_product.contains_key(id))
            .collect();
        if !cc_product_ids.is_empty() {
            let rows = sqlx::query(
                "SELECT pr.id, pr.\"categoryId\" AS \"categoryId\" FROM \"Product\" pr \
                 WHERE pr.tenant_id = $1::uuid AND pr.id = ANY($2)",
            )
            .bind(tenant_id)
            .bind(&cc_product_ids)
            .fetch_all(&mut *conn)
            .await?;
            for r in &rows {
                if let (Some(id), Some(cat)) = (text(r, "id"), text(r, "categoryId")) {
                    cat_by_product.entry(id).or_default().push(cat);
                }
            }
            let links = sqlx::query(
                "SELECT pc.\"productId\" AS \"productId\", pc.\"categoryId\" AS \"categoryId\" \
                 FROM \"ProductCategory\" pc \
                 WHERE pc.tenant_id = $1::uuid AND pc.\"productId\" = ANY($2)",
            )
            .bind(tenant_id)
            .bind(&cc_product_ids)
            .fetch_all(&mut *conn)
            .await?;
            for r in &links {
                if let (Some(id), Some(cat)) = (text(r, "productId"), text(r, "categoryId")) {
                    let list = cat_by_product.entry(id).or_default();
                    if !list.contains(&cat) {
                        list.push(cat);
                    }
                }
            }
        }
        let mut combo_by_item: HashMap<String, Vec<ComboComponent>> = HashMap::new();
        for r in &cc_rows {
            if let (Some(item_id), Some(product_id)) =
                (text(r, "orderItemId"), text(r, "productId"))
            {
                combo_by_item
                    .entry(item_id)
                    .or_default()
                    .push(ComboComponent {
                        category_ids: cat_by_product.get(&product_id).cloned().unwrap_or_default(),
                        primary_category: None,
                        product_id,
                        variant_id: text(r, "variantId"),
                        total_quantity: int_opt(r, "totalQuantity").unwrap_or(0),
                    });
            }
        }
        let mc_rows = sqlx::query(
            "SELECT pmc.\"orderItemId\" AS \"orderItemId\", \
             pmc.\"marketingCost\"::text AS \"marketingCost\" \
             FROM \"ProductMarketingCost\" pmc \
             WHERE pmc.tenant_id = $1::uuid AND pmc.\"orderItemId\" = ANY($2)",
        )
        .bind(tenant_id)
        .bind(&item_ids)
        .fetch_all(&mut *conn)
        .await?;
        let mut marketing_by_item: HashMap<String, Decimal> = HashMap::new();
        for r in &mc_rows {
            if let Some(item_id) = text(r, "orderItemId") {
                *marketing_by_item.entry(item_id).or_default() += dec(r, "marketingCost");
            }
        }
        // Category names for primary-category labels (overview).
        let all_cat_ids: Vec<String> = cat_by_product.values().flatten().cloned().collect();
        let mut cat_names: HashMap<String, String> = HashMap::new();
        if !all_cat_ids.is_empty() {
            let rows = sqlx::query(
                "SELECT cat.id, cat.name FROM \"Category\" cat \
                 WHERE cat.tenant_id = $1::uuid AND cat.id = ANY($2)",
            )
            .bind(tenant_id)
            .bind(&all_cat_ids)
            .fetch_all(&mut *conn)
            .await?;
            for r in &rows {
                if let (Some(id), Some(name)) = (text(r, "id"), text(r, "name")) {
                    cat_names.insert(id, name);
                }
            }
        }
        let primary_of = |cats: &[String]| -> Option<(String, String)> {
            cats.first().map(|id| {
                (
                    id.clone(),
                    cat_names.get(id).cloned().unwrap_or_else(|| id.clone()),
                )
            })
        };
        for order in &mut orders {
            for item in &mut order.items {
                if let Some(pid) = &item.product_id {
                    item.category_ids = cat_by_product.get(pid).cloned().unwrap_or_default();
                }
                item.primary_category = primary_of(&item.category_ids);
                item.combo_components = combo_by_item.remove(&item.id).unwrap_or_default();
                for comp in &mut item.combo_components {
                    comp.primary_category = primary_of(&comp.category_ids);
                }
                item.marketing_cost = marketing_by_item.get(&item.id).copied().unwrap_or_default();
            }
        }
    }
    Ok(orders)
}
