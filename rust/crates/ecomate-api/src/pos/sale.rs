//! POS sale-create money closure. Ports Node
//! `pos/pos-sale-drizzle.repository.ts` createInTx (packet24-C):
//! session lock+guards, gateway surface asserts, idempotency
//! advisory lock + replay, POS display counter, authoritative
//! pricing, availability gate, discount/payment validation,
//! canonical attribution (+ SourcePlatform seed), order+items,
//! customer telemetry + address-book sync, stock legs via the
//! shared returns stock core, cycle/reservation/combo-snapshot
//! bookkeeping, payments. Named gaps (resilient/log-only or
//! external in Node): offline-Purchase tracking capture (config
//! snapshot is secret-adjacent settings read with no pub(crate)
//! entry; Node skips capture on config failure), post-commit
//! payment-journal + commissions + cache/notify hooks.
use super::dto::{ApiError, PosOrderDto, dec_text};
use super::repo;
use crate::returns::stock_core as core;
use ecomate_domain::orders::normalize_phone;
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use uuid::Uuid;

fn bad(m: impl Into<String>) -> ApiError {
    ApiError::bad(m)
}
fn dec(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap_or(Decimal::ZERO)
}
fn money_str(d: Decimal) -> String {
    d.normalize().to_string()
}
fn persist(d: Decimal) -> String {
    money_str(d.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero))
}
fn js_num(d: Decimal) -> String {
    money_str(d)
}

pub(super) struct SaleOutcome {
    pub order: Value,
    /// Idempotency replay (Node returns the existing order as-is).
    #[allow(dead_code)]
    pub replayed: bool,
}

struct AuthItem {
    product_id: Option<String>,
    variant_id: Option<String>,
    combo_id: Option<String>,
    combo_selection: Option<Value>,
    source_warehouse_id: Option<String>,
    quantity: i64,
    price: Decimal,
    discount: Option<Decimal>,
    discount_type: Option<String>,
    mode: Option<String>,
    manage_stock: Option<bool>,
    managed_available: Option<i64>,
    product_name: Option<String>,
}

impl AuthItem {
    fn selection_variant(&self, product_id: &str) -> Option<String> {
        self.combo_selection
            .as_ref()
            .and_then(|v| v.get(product_id))
            .and_then(Value::as_str)
            .map(str::to_string)
    }
}

/// StockRouterService.resolve(mode,'deduct',im) -> (ms_deduct, pi).
pub(super) fn router_deduct(mode: Option<&str>, im_enabled: bool) -> (bool, bool) {
    match mode {
        None | Some("ALWAYS_IN_STOCK") | Some("ALWAYS_OUT_OF_STOCK") => (false, false),
        Some("INVENTORY_CONTROLLED") => {
            if im_enabled {
                (false, true)
            } else {
                (false, false)
            }
        }
        Some("MANAGED_STOCK") => (true, im_enabled),
        Some(_) => (true, false),
    }
}

/// recalculate twin (exact, no intermediate rounding).
/// Returns (subtotal, total, discount).
pub(super) fn recalculate(
    items: &[(Decimal, i64, Option<Decimal>, Option<&str>)],
    order_discount: Decimal,
    order_discount_type: &str,
) -> Result<(Decimal, Decimal, Decimal), ApiError> {
    let mut subtotal = Decimal::ZERO;
    let mut item_discount_total = Decimal::ZERO;
    for (price, quantity, discount, discount_type) in items {
        let line_total = *price * Decimal::from(*quantity);
        subtotal += line_total;
        if let Some(d) = discount.filter(|d| !d.is_zero()) {
            if *discount_type == Some("percentage") {
                if d < Decimal::ZERO {
                    return Err(bad("Item percentage discount cannot be negative"));
                }
                if d > Decimal::from(100) {
                    return Err(bad("Item percentage discount cannot exceed 100"));
                }
            } else {
                if d < Decimal::ZERO {
                    return Err(bad("Item flat discount cannot be negative"));
                }
                if d > line_total {
                    return Err(bad("Item flat discount cannot exceed line total"));
                }
            }
            item_discount_total += if *discount_type == Some("percentage") {
                line_total * d / Decimal::from(100)
            } else {
                d
            };
        }
    }
    let after_item = subtotal - item_discount_total;
    let order_discount_val = if order_discount.is_zero() {
        Decimal::ZERO
    } else if order_discount_type == "percentage" {
        after_item * order_discount / Decimal::from(100)
    } else {
        order_discount
    };
    let total = subtotal - item_discount_total - order_discount_val;
    Ok((subtotal, total, item_discount_total + order_discount_val))
}

fn validate_discount(
    discount: Option<Decimal>,
    discount_type: Option<&str>,
    subtotal: Decimal,
) -> Result<(), ApiError> {
    let Some(d) = discount.filter(|d| !d.is_zero()) else {
        return Ok(());
    };
    if discount_type == Some("percentage") {
        if d < Decimal::ZERO {
            return Err(bad("Percentage discount cannot be negative"));
        }
        if d > Decimal::from(100) {
            return Err(bad("Percentage discount cannot exceed 100"));
        }
    } else {
        if d < Decimal::ZERO {
            return Err(bad("Flat discount cannot be negative"));
        }
        if d > subtotal {
            return Err(bad("Flat discount cannot exceed subtotal"));
        }
    }
    Ok(())
}

fn validate_payments_exact(payments: Option<&[Decimal]>, total: Decimal) -> Result<(), ApiError> {
    let Some(payments) = payments.filter(|p| !p.is_empty()) else {
        return Ok(());
    };
    let sum: Decimal = payments.iter().sum();
    let rounded_sum = sum.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero);
    let rounded_total = total.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero);
    if rounded_sum > rounded_total {
        return Err(bad(format!(
            "Payment total {} exceeds order total {}",
            money_str(rounded_sum),
            money_str(rounded_total)
        )));
    }
    if rounded_sum < rounded_total {
        return Err(bad(format!(
            "Payment total {} is less than order total {}. Exact payment required for POS orders.",
            money_str(rounded_sum),
            money_str(rounded_total)
        )));
    }
    Ok(())
}

// ------------------------------------------------------------- gateway

async fn gateway_row(
    conn: &mut PgConnection,
    t: Uuid,
    code: &str,
) -> Result<Option<(String, bool, Option<String>, Option<bool>)>, ApiError> {
    // (name, enabled, accountId, showOnPos)
    let row: Option<(String, bool, Option<String>, Option<bool>)> = sqlx::query_as(
        r#"SELECT name,enabled,"accountId","showOnPos" FROM "PaymentGateway"
           WHERE tenant_id=$1::uuid AND code=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if row.is_some() {
        return Ok(row);
    }
    sqlx::query_as(
        r#"SELECT name,enabled,"accountId","showOnPos" FROM "PaymentGateway"
           WHERE tenant_id=$1::uuid AND lower(code)=lower($2)
           ORDER BY id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)
}

async fn assert_gateway_usable_on_pos(
    conn: &mut PgConnection,
    t: Uuid,
    code: &str,
) -> Result<(), ApiError> {
    let Some((name, enabled, _, show_on_pos)) = gateway_row(conn, t, code).await? else {
        return Ok(()); // unknown legacy codes pass (preserved)
    };
    if !enabled {
        return Err(bad(format!("Payment gateway \"{name}\" is disabled.")));
    }
    if show_on_pos == Some(false) {
        return Err(bad(format!(
            "Payment gateway \"{name}\" is not available on POS."
        )));
    }
    Ok(())
}

async fn resolve_gateway_account_id(
    conn: &mut PgConnection,
    t: Uuid,
    code: &str,
) -> Result<Option<String>, ApiError> {
    let row: Option<(Option<String>,)> = sqlx::query_as(
        r#"SELECT "accountId" FROM "PaymentGateway"
           WHERE tenant_id=$1::uuid AND code=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if let Some((account_id,)) = row {
        return Ok(account_id);
    }
    if code.is_empty() {
        return Ok(None);
    }
    let row: Option<(Option<String>,)> = sqlx::query_as(
        r#"SELECT "accountId" FROM "PaymentGateway"
           WHERE tenant_id=$1::uuid AND lower(code)=lower($2)
           ORDER BY id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(code)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row.and_then(|r| r.0))
}

// ------------------------------------------------------------ validate

async fn validate_items(
    conn: &mut PgConnection,
    t: Uuid,
    dto: &PosOrderDto,
) -> Result<Vec<AuthItem>, ApiError> {
    let items = dto.items.as_deref().unwrap_or(&[]);
    let mut product_ids: Vec<String> = Vec::new();
    let mut variant_ids: Vec<String> = Vec::new();
    let mut combo_ids: Vec<String> = Vec::new();
    for i in items {
        if let Some(p) = &i.product_id
            && i.variant_id.is_none()
            && i.combo_id.is_none()
            && !product_ids.contains(p)
        {
            product_ids.push(p.clone());
        }
        if let Some(v) = &i.variant_id
            && !variant_ids.contains(v)
        {
            variant_ids.push(v.clone());
        }
        if let Some(c) = &i.combo_id
            && i.variant_id.is_none()
            && !combo_ids.contains(c)
        {
            combo_ids.push(c.clone());
        }
    }
    #[allow(clippy::type_complexity)]
    let products: Vec<(
        String,
        bool,
        Option<String>,
        Option<String>,
        String,
        Option<String>,
        Option<bool>,
        i64,
        i64,
    )> = if product_ids.is_empty() {
        Vec::new()
    } else {
        sqlx::query_as(
            r#"SELECT id,"isActive","basePrice"::text,"salePrice"::text,name,
                 "availabilityMode"::text,"manageStock",stock,"reservedStock"
               FROM "Product" WHERE tenant_id=$1::uuid AND id = ANY($2)"#,
        )
        .bind(t)
        .bind(&product_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::db_err)?
    };
    #[allow(clippy::type_complexity)]
    let variants: Vec<(
        String,
        bool,
        Option<String>,
        Option<String>,
        String,
        i64,
        i64,
        Option<bool>,
        Option<String>,
        Option<String>,
        Option<bool>,
    )> = if variant_ids.is_empty() {
        Vec::new()
    } else {
        sqlx::query_as(
            r#"SELECT v.id,v."isActive",v.price::text,v."salePrice"::text,
                 v."productId",v.stock,v."reservedStock",
                 p."isActive",p.name,p."availabilityMode"::text,p."manageStock"
               FROM "ProductVariant" v
               LEFT JOIN "Product" p ON p.id=v."productId" AND p.tenant_id=$1::uuid
               WHERE v.tenant_id=$1::uuid AND v.id = ANY($2)"#,
        )
        .bind(t)
        .bind(&variant_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::db_err)?
    };
    #[allow(clippy::type_complexity)]
    let combos: Vec<(String, bool, Option<String>, Option<String>, String)> =
        if combo_ids.is_empty() {
            Vec::new()
        } else {
            sqlx::query_as(
                r#"SELECT id,"isActive","basePrice"::text,"salePrice"::text,name
                   FROM "Combo" WHERE tenant_id=$1::uuid AND id = ANY($2)"#,
            )
            .bind(t)
            .bind(&combo_ids)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?
        };

    let mut out = Vec::new();
    for item in items {
        if item.product_id.is_none() && item.variant_id.is_none() && item.combo_id.is_none() {
            return Err(bad(
                "Each item must have at least one of productId, variantId, or comboId",
            ));
        }
        let quantity = item.quantity.unwrap_or(0);
        if quantity <= 0 {
            return Err(bad(format!("Invalid quantity {quantity} for item")));
        }
        let client_price = dec(&dec_text(&item.price).unwrap_or_else(|| "0".into()));
        let check_price = |db_price: &str, label: String| -> Result<Decimal, ApiError> {
            let effective = dec(db_price);
            if (client_price - effective).abs() > dec("0.005") {
                return Err(bad(format!(
                    "Price mismatch for {label}: client {} vs DB {}",
                    js_num(client_price),
                    js_num(effective)
                )));
            }
            Ok(effective)
        };
        let mut auth = AuthItem {
            product_id: item.product_id.clone(),
            variant_id: item.variant_id.clone(),
            combo_id: item.combo_id.clone(),
            combo_selection: item.combo_selection.clone(),
            source_warehouse_id: item.source_warehouse_id.clone(),
            quantity,
            price: Decimal::ZERO,
            discount: dec_text(&item.discount).map(|s| dec(&s)),
            discount_type: item.discount_type.clone(),
            mode: None,
            manage_stock: None,
            managed_available: None,
            product_name: None,
        };
        if let Some(variant_id) = &item.variant_id {
            let v = variants
                .iter()
                .find(|v| &v.0 == variant_id)
                .ok_or_else(|| bad(format!("Variant {variant_id} not found")))?;
            if !v.1 {
                return Err(bad(format!("Variant {variant_id} is inactive")));
            }
            if let Some(pid) = &item.product_id
                && pid != &v.4
            {
                return Err(bad(format!(
                    "Variant {variant_id} does not belong to product {pid}"
                )));
            }
            if v.7 != Some(true) {
                return Err(bad(format!(
                    "Product {} for variant {variant_id} is inactive",
                    v.4
                )));
            }
            auth.price = check_price(
                v.3.as_deref().or(v.2.as_deref()).unwrap_or("0"),
                format!("variant {variant_id}"),
            )?;
            auth.product_id = Some(v.4.clone());
            auth.mode = v.9.clone();
            auth.manage_stock = v.10;
            auth.managed_available = Some(v.5 - v.6);
            auth.product_name = v.8.clone();
        } else if let Some(product_id) = &item.product_id {
            let p = products
                .iter()
                .find(|p| &p.0 == product_id)
                .ok_or_else(|| bad(format!("Product {product_id} not found")))?;
            if !p.1 {
                return Err(bad(format!("Product {product_id} is inactive")));
            }
            auth.price = check_price(
                p.3.as_deref().or(p.2.as_deref()).unwrap_or("0"),
                format!("product {product_id}"),
            )?;
            auth.product_id = Some(p.0.clone());
            auth.mode = p.5.clone();
            auth.manage_stock = p.6;
            auth.managed_available = Some(p.7 - p.8);
            auth.product_name = Some(p.4.clone());
        } else {
            let combo_id = item.combo_id.clone().unwrap_or_default();
            let c = combos
                .iter()
                .find(|c| c.0 == combo_id)
                .ok_or_else(|| bad(format!("Combo {combo_id} not found")))?;
            if !c.1 {
                return Err(bad(format!("Combo {combo_id} is inactive")));
            }
            auth.price = check_price(
                c.3.as_deref().or(c.2.as_deref()).unwrap_or("0"),
                format!("combo {combo_id}"),
            )?;
        }
        out.push(auth);
    }
    Ok(out)
}

async fn combo_with_items(
    conn: &mut PgConnection,
    t: Uuid,
    combo_id: &str,
) -> Result<Option<Vec<(String, String, Option<String>, i64)>>, ApiError> {
    let exists: Option<(String,)> =
        sqlx::query_as(r#"SELECT id FROM "Combo" WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#)
            .bind(t)
            .bind(combo_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
    if exists.is_none() {
        return Ok(None);
    }
    let items = sqlx::query_as(
        r#"SELECT id,"productId","variantId",quantity FROM "ComboItem"
           WHERE tenant_id=$1::uuid AND "comboId"=$2 ORDER BY id ASC"#,
    )
    .bind(t)
    .bind(combo_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(Some(items))
}

struct GateLine {
    product_id: String,
    variant_id: Option<String>,
    quantity: i64,
    warehouse_id: String,
    mode: String,
    manage_stock: Option<bool>,
    managed_available: Option<i64>,
    name: String,
}

async fn enforce_availability(
    conn: &mut PgConnection,
    t: Uuid,
    auth_items: &[AuthItem],
    showroom_id: &str,
    im_enabled: bool,
) -> Result<(), ApiError> {
    let mut lines: Vec<GateLine> = Vec::new();
    for item in auth_items {
        let warehouse_id = item
            .source_warehouse_id
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| showroom_id.to_string());
        if let Some(combo_id) = &item.combo_id {
            let Some(combo_items) = combo_with_items(conn, t, combo_id).await? else {
                continue;
            };
            let mut comp_product_ids: Vec<String> = Vec::new();
            let mut comp_variant_ids: Vec<String> = Vec::new();
            for (_, pid, vid, _) in &combo_items {
                if !comp_product_ids.contains(pid) {
                    comp_product_ids.push(pid.clone());
                }
                let v = vid.clone().or_else(|| item.selection_variant(pid));
                if let Some(v) = v
                    && !comp_variant_ids.contains(&v)
                {
                    comp_variant_ids.push(v);
                }
            }
            #[allow(clippy::type_complexity)]
            let comp_products: Vec<(
                String,
                String,
                Option<String>,
                Option<bool>,
                i64,
                i64,
            )> = if comp_product_ids.is_empty() {
                Vec::new()
            } else {
                sqlx::query_as(
                    r#"SELECT id,name,"availabilityMode"::text,"manageStock",
                         stock,"reservedStock" FROM "Product"
                       WHERE tenant_id=$1::uuid AND id = ANY($2)"#,
                )
                .bind(t)
                .bind(&comp_product_ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?
            };
            let comp_variants: Vec<(String, i64, i64)> = if comp_variant_ids.is_empty() {
                Vec::new()
            } else {
                sqlx::query_as(
                    r#"SELECT id,stock,"reservedStock" FROM "ProductVariant"
                       WHERE tenant_id=$1::uuid AND id = ANY($2)"#,
                )
                .bind(t)
                .bind(&comp_variant_ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?
            };
            for (_, pid, vid, qty) in &combo_items {
                let comp_variant = vid.clone().or_else(|| item.selection_variant(pid));
                let Some(cp) = comp_products.iter().find(|p| &p.0 == pid) else {
                    continue;
                };
                let cv = comp_variant
                    .as_ref()
                    .and_then(|v| comp_variants.iter().find(|x| &x.0 == v));
                lines.push(GateLine {
                    product_id: pid.clone(),
                    variant_id: comp_variant,
                    quantity: qty * item.quantity,
                    warehouse_id: warehouse_id.clone(),
                    mode: cp.2.clone().unwrap_or_else(|| "MANAGED_STOCK".into()),
                    manage_stock: cp.3,
                    managed_available: Some(match cv {
                        Some(cv) => cv.1 - cv.2,
                        None => cp.4 - cp.5,
                    }),
                    name: cp.1.clone(),
                });
            }
            continue;
        }
        let Some(product_id) = &item.product_id else {
            continue;
        };
        lines.push(GateLine {
            product_id: product_id.clone(),
            variant_id: item.variant_id.clone(),
            quantity: item.quantity,
            warehouse_id,
            mode: item.mode.clone().unwrap_or_else(|| "MANAGED_STOCK".into()),
            manage_stock: item.manage_stock,
            managed_available: item.managed_available,
            name: item
                .product_name
                .clone()
                .unwrap_or_else(|| product_id.clone()),
        });
    }
    // Aggregate per product/variant/warehouse/mode (insertion order).
    let mut aggregated: Vec<GateLine> = Vec::new();
    for line in lines {
        if let Some(existing) = aggregated.iter_mut().find(|e| {
            e.product_id == line.product_id
                && e.variant_id == line.variant_id
                && e.warehouse_id == line.warehouse_id
                && e.mode == line.mode
        }) {
            existing.quantity += line.quantity;
        } else {
            aggregated.push(line);
        }
    }
    let ic_product_ids: Vec<String> = {
        let mut v: Vec<String> = Vec::new();
        for l in aggregated
            .iter()
            .filter(|l| l.mode == "INVENTORY_CONTROLLED")
        {
            if !v.contains(&l.product_id) {
                v.push(l.product_id.clone());
            }
        }
        v
    };
    let mut physical_available: HashMap<String, i64> = HashMap::new();
    if im_enabled && !ic_product_ids.is_empty() {
        let rows: Vec<(String, Option<String>, String, i64, i64)> = sqlx::query_as(
            r#"SELECT "productId","variantId","warehouseId",quantity,
                 "reservedQuantity" FROM "PhysicalInventory"
               WHERE tenant_id=$1::uuid AND "productId" = ANY($2)"#,
        )
        .bind(t)
        .bind(&ic_product_ids)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        for (pid, vid, wid, quantity, reserved) in rows {
            let available = (quantity - reserved).max(0);
            *physical_available
                .entry(format!(
                    "{pid}|{}|{wid}",
                    vid.as_deref().unwrap_or_default()
                ))
                .or_default() += available;
            *physical_available
                .entry(format!("{pid}|*|{wid}"))
                .or_default() += available;
        }
    }
    for line in &aggregated {
        if line.mode == "ALWAYS_IN_STOCK" {
            continue;
        }
        if line.mode == "ALWAYS_OUT_OF_STOCK" {
            return Err(bad(format!(
                "\"{}\" is out of stock and cannot be sold",
                line.name
            )));
        }
        if line.mode == "INVENTORY_CONTROLLED" {
            if !im_enabled {
                return Err(bad(format!(
                    "\"{}\" is stocked in physical inventory, but Inventory Management is turned off — it cannot be sold at POS until Inventory Management is enabled",
                    line.name
                )));
            }
            let key = match &line.variant_id {
                Some(v) => format!("{}|{v}|{}", line.product_id, line.warehouse_id),
                None => format!("{}|*|{}", line.product_id, line.warehouse_id),
            };
            let available = physical_available.get(&key).copied().unwrap_or(0);
            if line.quantity > available {
                return Err(bad(format!(
                    "Insufficient stock for \"{}\": {available} available at the selling warehouse, {} requested",
                    line.name, line.quantity
                )));
            }
            continue;
        }
        if line.manage_stock == Some(true)
            && let Some(available) = line.managed_available
            && line.quantity > available
        {
            return Err(bad(format!(
                "Insufficient stock for \"{}\": {available} available, {} requested",
                line.name, line.quantity
            )));
        }
    }
    Ok(())
}

// ---------------------------------------------------------- attribution

const SOURCE_PLATFORM_SEEDS: &[(&str, &str, &[&str], i64)] = &[
    (
        "facebook",
        "Facebook",
        &["MARKETING_SOURCE", "MESSAGING", "SOCIAL", "AD_PLATFORM"],
        10,
    ),
    (
        "instagram",
        "Instagram",
        &["MARKETING_SOURCE", "MESSAGING", "SOCIAL", "AD_PLATFORM"],
        20,
    ),
    (
        "whatsapp",
        "WhatsApp",
        &["MARKETING_SOURCE", "MESSAGING"],
        25,
    ),
    (
        "tiktok",
        "TikTok",
        &["MARKETING_SOURCE", "MESSAGING", "SOCIAL", "AD_PLATFORM"],
        30,
    ),
    (
        "telegram",
        "Telegram",
        &["MARKETING_SOURCE", "MESSAGING"],
        35,
    ),
    (
        "threads",
        "Threads",
        &["MARKETING_SOURCE", "MESSAGING", "SOCIAL"],
        40,
    ),
    (
        "google",
        "Google",
        &["MARKETING_SOURCE", "SOCIAL", "AD_PLATFORM"],
        50,
    ),
    (
        "youtube",
        "YouTube",
        &["MARKETING_SOURCE", "SOCIAL", "AD_PLATFORM"],
        55,
    ),
    ("bing", "Bing", &["MARKETING_SOURCE", "AD_PLATFORM"], 60),
    (
        "pinterest",
        "Pinterest",
        &["MARKETING_SOURCE", "SOCIAL", "AD_PLATFORM"],
        65,
    ),
    (
        "linkedin",
        "LinkedIn",
        &["MARKETING_SOURCE", "SOCIAL", "AD_PLATFORM"],
        70,
    ),
    ("x", "X", &["MARKETING_SOURCE", "SOCIAL"], 75),
    (
        "snapchat",
        "Snapchat",
        &["MARKETING_SOURCE", "SOCIAL", "AD_PLATFORM"],
        80,
    ),
    ("reddit", "Reddit", &["MARKETING_SOURCE", "SOCIAL"], 85),
    (
        "chatgpt",
        "ChatGPT",
        &["MARKETING_SOURCE", "AI_ASSISTANT"],
        90,
    ),
    ("other", "Other / Custom", &["MARKETING_SOURCE"], 999),
    ("direct", "Direct", &["MARKETING_SOURCE"], 1000),
];

/// validateSourceForChannel twin (pure).
pub(super) fn validate_source(
    channel: &str,
    source_slug: Option<&str>,
    known: &HashSet<String>,
    capabilities: &HashMap<String, Vec<String>>,
) -> Option<String> {
    let raw = source_slug.unwrap_or_default().trim();
    if raw.is_empty() {
        return None;
    }
    let slug = raw.to_lowercase();
    if !known.contains(&slug) {
        return None;
    }
    if channel == "MESSAGING" {
        let caps = capabilities.get(&slug).cloned().unwrap_or_default();
        if !caps.iter().any(|c| c == "MESSAGING") {
            return None;
        }
    }
    Some(slug)
}

struct Canonical {
    channel: String,
    channel_entity: Option<String>,
    source_slug: Option<String>,
    acquisition_type: Option<String>,
}

async fn resolve_canonical(
    conn: &mut PgConnection,
    t: Uuid,
    dto: &PosOrderDto,
    showroom_name: Option<&str>,
) -> Result<Canonical, ApiError> {
    let channel = dto.channel.clone().unwrap_or_else(|| "POS".into());
    let mut channel_entity = dto
        .channel_entity
        .clone()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if channel_entity.is_none() {
        if channel == "POS" {
            channel_entity = showroom_name
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        } else if channel == "WEBSITE" {
            let row: Option<(String,)> = sqlx::query_as(
                r#"SELECT value FROM "SystemSetting"
                   WHERE tenant_id=$1::uuid AND key='storefront_url' LIMIT 1"#,
            )
            .bind(t)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let candidate = row
                .map(|r| r.0)
                .filter(|s| !s.is_empty())
                .or_else(|| std::env::var("APP_URL").ok())
                .or_else(|| std::env::var("STOREFRONT_URL").ok())
                .unwrap_or_default();
            let raw = candidate.trim();
            if !raw.is_empty() {
                let with_scheme = if raw.contains("://") {
                    raw.to_string()
                } else {
                    format!("https://{raw}")
                };
                channel_entity = with_scheme
                    .split("://")
                    .nth(1)
                    .and_then(|rest| rest.split('/').next())
                    .and_then(|host| host.split(':').next())
                    .map(str::to_string)
                    .filter(|s| !s.is_empty());
            }
        }
    }
    // slugSet BEFORE ensureDefaults seed — preserved quirk.
    let slug_rows: Vec<(String, bool)> =
        sqlx::query_as(r#"SELECT slug,enabled FROM "SourcePlatform""#)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
    let known: HashSet<String> = slug_rows
        .iter()
        .filter(|r| r.1)
        .map(|r| r.0.clone())
        .collect();
    for (slug, display_name, capabilities, sort_order) in SOURCE_PLATFORM_SEEDS {
        sqlx::query(
            r#"INSERT INTO "SourcePlatform"
                 (slug,"displayName",capabilities,"sortOrder",enabled,
                  "createdAt","updatedAt")
               VALUES ($1,$2,$3,$4,true,(now() AT TIME ZONE 'UTC'),
                       (now() AT TIME ZONE 'UTC'))
               ON CONFLICT (slug) DO NOTHING"#,
        )
        .bind(slug)
        .bind(display_name)
        .bind(capabilities.to_vec())
        .bind(sort_order)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    let platform_rows: Vec<(String, Vec<String>)> = sqlx::query_as(
        r#"SELECT slug,capabilities FROM "SourcePlatform"
           WHERE enabled=true ORDER BY "sortOrder" ASC, "displayName" ASC"#,
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let capabilities: HashMap<String, Vec<String>> = platform_rows.into_iter().collect();
    Ok(Canonical {
        source_slug: validate_source(&channel, dto.source_slug.as_deref(), &known, &capabilities),
        channel,
        channel_entity,
        acquisition_type: dto.acquisition_type.clone(),
    })
}

/// resolveChannels for POS inputs (salesChannel dto||POS, source POS,
/// platform POS, type SHOWROOM): (salesChannelType, marketingChannel).
pub(super) fn legacy_channels(sales_channel: &str) -> (&'static str, Option<&'static str>) {
    let channel = sales_channel.trim().to_uppercase().replace([' ', '-'], "_");
    match channel.as_str() {
        "WEBSITE" => ("ONLINE", None),
        "POS" | "WALK_IN" | "CALL" | "OFFLINE" => ("OFFLINE", None),
        "OTHER" => ("OFFLINE", Some("OTHER")),
        "FACEBOOK" => ("OFFLINE", Some("FACEBOOK")),
        "MESSENGER" => ("OFFLINE", Some("MESSENGER")),
        "INSTAGRAM" => ("OFFLINE", Some("INSTAGRAM")),
        "TIKTOK" => ("OFFLINE", Some("TIKTOK")),
        "WHATSAPP" => ("OFFLINE", Some("WHATSAPP")),
        "THREADS" => ("OFFLINE", Some("THREADS")),
        _ if channel.ends_with("_CHAT") && channel.len() > 5 => {
            let base = channel.trim_end_matches("_CHAT");
            let marketing = match base {
                "FACEBOOK" => "FACEBOOK",
                "INSTAGRAM" => "INSTAGRAM_INBOX",
                "TIKTOK" => "TIKTOK_INBOX",
                "MESSENGER" => "MESSENGER",
                "WHATSAPP" => "WHATSAPP",
                "THREADS" => "THREADS",
                _ => "OTHER",
            };
            ("OFFLINE", Some(marketing))
        }
        // Unknown/empty derives from source=POS.
        _ => ("OFFLINE", None),
    }
}

// -------------------------------------------------------- address sync

#[derive(Default, Clone)]
struct AddressInput {
    full_name: String,
    phone: String,
    address_line: String,
    area: String,
    thana: String,
    district: String,
    division: String,
    postal_code: String,
    country: String,
}

fn pick(blob: &Value, keys: &[&str]) -> String {
    for k in keys {
        if let Some(s) = blob.get(k).and_then(Value::as_str)
            && !s.trim().is_empty()
        {
            return s.trim().to_string();
        }
    }
    String::new()
}

fn read_address_blob(blob: Option<&Value>) -> Option<AddressInput> {
    let blob = blob.filter(|b| b.is_object())?;
    let address_line = pick(
        blob,
        &[
            "addressLine",
            "address",
            "address_line",
            "street",
            "line",
            "house",
        ],
    );
    if address_line.is_empty() {
        return None;
    }
    Some(AddressInput {
        full_name: pick(blob, &["fullName", "full_name", "name", "customerName"]),
        phone: pick(blob, &["phone", "phoneNumber", "phone_number", "contact"]),
        address_line,
        area: pick(blob, &["area", "areaName"]),
        thana: pick(blob, &["thana", "upazila", "zone"]),
        district: pick(blob, &["district", "city"]),
        division: pick(blob, &["division", "state", "province"]),
        postal_code: pick(
            blob,
            &[
                "postalCode",
                "postCode",
                "post_code",
                "zip",
                "zipCode",
                "postal",
            ],
        ),
        country: blob
            .get("country")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Bangladesh")
            .to_string(),
    })
}

fn normalize_part(value: &str) -> String {
    let folded: String = value
        .chars()
        .map(|c| match c {
            '০'..='৯' => char::from_digit(c as u32 - '০' as u32, 10).unwrap_or(c),
            _ => c,
        })
        .collect();
    let mut v = folded.to_lowercase();
    v = v.trim().to_string();
    if v.is_empty() {
        return String::new();
    }
    v = v.replace('&', " and ");
    for (phrase, replacement) in [
        ("post code", "postcode"),
        ("postal code", "postcode"),
        ("zip code", "postcode"),
        ("house hold", "house"),
        ("flat no", "house"),
        ("apartment no", "house"),
    ] {
        // \bphrase\b with flexible inner whitespace approximated by
        // single-space form after whitespace collapse below; Node
        // runs phrases before punctuation strip, so do a token scan.
        v = collapse_phrase(&v, phrase, replacement);
    }
    let cleaned: String = v
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c.is_whitespace() {
                c
            } else {
                ' '
            }
        })
        .collect();
    cleaned
        .split_whitespace()
        .map(|tok| match tok {
            "rd" | "road" => "road",
            "str" | "street" => "street",
            "ave" | "avenue" => "avenue",
            "blvd" | "boulevard" => "boulevard",
            "upazila" | "upazila_new" | "thana" => "thana",
            "ps" | "postcode" | "post" | "postal" | "zip" | "zipcode" => "postcode",
            "house" | "flat" | "apartment" | "apt" | "bhawan" => "house",
            other => other,
        })
        .filter(|tok| !matches!(*tok, "the" | "of" | "at"))
        .collect::<Vec<_>>()
        .join(" ")
}

fn collapse_phrase(v: &str, phrase: &str, replacement: &str) -> String {
    let words: Vec<&str> = phrase.split(' ').collect();
    let tokens: Vec<&str> = v.split_whitespace().collect();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        if i + words.len() <= tokens.len() && tokens[i..i + words.len()] == words[..] {
            out.push(replacement.to_string());
            i += words.len();
        } else {
            out.push(tokens[i].to_string());
            i += 1;
        }
    }
    out.join(" ")
}

fn address_fingerprint(addr: &AddressInput) -> String {
    let country = normalize_part(&addr.country);
    let canonical = [
        normalize_part(&addr.full_name),
        normalize_part(&addr.phone),
        normalize_part(&addr.address_line),
        normalize_part(&addr.area),
        normalize_part(&addr.thana),
        normalize_part(&addr.district),
        normalize_part(&addr.postal_code),
        if country.is_empty() {
            "bangladesh".to_string()
        } else {
            country
        },
    ]
    .join("|");
    let digest = Sha256::digest(canonical.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

async fn sync_addresses(
    conn: &mut PgConnection,
    t: Uuid,
    customer_id: &str,
    shipping: Option<&Value>,
    billing: Option<&Value>,
    order_id: &str,
) -> Result<(), ApiError> {
    let shipping_addr = read_address_blob(shipping);
    let billing_addr = read_address_blob(billing);
    let mut candidates: Vec<(&str, AddressInput)> = Vec::new();
    if let Some(s) = &shipping_addr {
        candidates.push(("SHIPPING", s.clone()));
    }
    if let Some(b) = billing_addr {
        candidates.push(("BILLING", b));
    } else if let Some(s) = shipping_addr {
        candidates.push(("BILLING", s));
    }
    if candidates.is_empty() {
        return Ok(());
    }
    let profile: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "CustomerProfile"
           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(customer_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if profile.is_none() {
        return Err(bad("Foreign key constraint failed"));
    }
    for (role, addr) in &candidates {
        let hash = address_fingerprint(addr);
        sqlx::query(r#"SELECT pg_advisory_xact_lock(hashtextextended($1,0))"#)
            .bind(format!("customer-address-sync:{t}:{customer_id}:{role}"))
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
        let existing: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "CustomerAddress"
               WHERE tenant_id=$1::uuid AND "customerProfileId"=$2
                 AND type=$3::"CustomerAddressType" AND "normalizedHash"=$4
               LIMIT 1"#,
        )
        .bind(t)
        .bind(customer_id)
        .bind(role)
        .bind(&hash)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if existing.is_some() {
            continue;
        }
        let count: (i64,) = sqlx::query_as(
            r#"SELECT count(*)::bigint FROM "CustomerAddress"
               WHERE tenant_id=$1::uuid AND "customerProfileId"=$2
                 AND type=$3::"CustomerAddressType""#,
        )
        .bind(t)
        .bind(customer_id)
        .bind(role)
        .fetch_one(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let opt = |s: &String| {
            if s.is_empty() { None } else { Some(s.clone()) }
        };
        sqlx::query(
            r#"INSERT INTO "CustomerAddress"
                 (tenant_id,id,"customerProfileId",type,"normalizedHash",
                  "isDefault","fullName",phone,"addressLine",area,thana,
                  district,division,"postalCode",country,"sourceOrderId",
                  "createdAt","updatedAt")
               VALUES ($1::uuid,$2,$3,$4::"CustomerAddressType",$5,$6,$7,$8,
                       $9,$10,$11,$12,$13,$14,$15,$16,
                       (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))
               ON CONFLICT ("customerProfileId",type,"normalizedHash")
               DO NOTHING"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(customer_id)
        .bind(role)
        .bind(&hash)
        .bind(count.0 == 0)
        .bind(&addr.full_name)
        .bind(&addr.phone)
        .bind(&addr.address_line)
        .bind(opt(&addr.area))
        .bind(opt(&addr.thana))
        .bind(opt(&addr.district))
        .bind(opt(&addr.division))
        .bind(opt(&addr.postal_code))
        .bind(if addr.country.is_empty() {
            "Bangladesh".to_string()
        } else {
            addr.country.clone()
        })
        .bind(order_id)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    Ok(())
}

// -------------------------------------------------------------- stock

struct DeductCtx<'a> {
    order_id: &'a str,
    display_id: &'a str,
    cashier_id: &'a str,
    showroom_id: &'a str,
    im_enabled: bool,
}

async fn product_mode(
    conn: &mut PgConnection,
    t: Uuid,
    product_id: &str,
) -> Result<Option<(Option<String>, Option<bool>)>, ApiError> {
    sqlx::query_as(
        r#"SELECT "availabilityMode"::text,"manageStock" FROM "Product"
           WHERE tenant_id=$1::uuid AND id=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(product_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)
}

async fn deduct_stock(
    conn: &mut PgConnection,
    t: Uuid,
    auth_items: &[AuthItem],
    created_item_ids: &[String],
    ctx: &DeductCtx<'_>,
) -> Result<(), ApiError> {
    let mut stock_cycle_id: Option<String> = None;
    for (idx, item) in auth_items.iter().enumerate() {
        let created_item_id = &created_item_ids[idx];
        let line_warehouse = item
            .source_warehouse_id
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| ctx.showroom_id.to_string());
        if let Some(combo_id) = &item.combo_id {
            let Some(combo_items) = combo_with_items(conn, t, combo_id).await? else {
                continue;
            };
            for (ci_id, ci_product, ci_variant, ci_qty) in &combo_items {
                let comp = product_mode(conn, t, ci_product).await?;
                let comp_variant = ci_variant
                    .clone()
                    .or_else(|| item.selection_variant(ci_product));
                let comp_qty = ci_qty * item.quantity;
                let (ms, pi) =
                    router_deduct(comp.as_ref().and_then(|c| c.0.as_deref()), ctx.im_enabled);
                let physical_deducted = ctx.im_enabled && pi;
                let managed_deducted = ms && comp.as_ref().is_some_and(|c| c.1 == Some(true));
                if physical_deducted {
                    core::operate_physical(
                        conn,
                        t,
                        "add",
                        &core::PhysicalOp {
                            product_id: ci_product,
                            variant_id: comp_variant.as_deref(),
                            warehouse_id: &line_warehouse,
                            qty: -comp_qty,
                            reference: ctx.display_id,
                            performed_by: Some(ctx.cashier_id),
                            ledger_type: Some("POS_SALE"),
                            consumes_reservation: None,
                        },
                    )
                    .await
                    .map_err(ApiError)?;
                }
                if managed_deducted {
                    for op in ["reserve", "deduct"] {
                        core::operate_managed(
                            conn,
                            t,
                            op,
                            &core::ManagedOp {
                                product_id: ci_product,
                                variant_id: comp_variant.as_deref(),
                                qty: comp_qty,
                                reference: ctx.display_id,
                                performed_by: Some(ctx.cashier_id),
                                ledger_type: None,
                                reference_type: None,
                                reference_id: None,
                            },
                        )
                        .await
                        .map_err(ApiError)?;
                    }
                }
                if physical_deducted || managed_deducted {
                    let snapshot_id = Uuid::new_v4().to_string();
                    sqlx::query(
                        r#"INSERT INTO "OrderItemComboComponent"
                             (tenant_id,id,"orderItemId","comboItemId",
                              "productId","variantId","unitQuantity",
                              "totalQuantity","managedStockReserved",
                              "managedStockDeducted","createdAt","updatedAt")
                           VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$9,
                                   (now() AT TIME ZONE 'UTC'),
                                   (now() AT TIME ZONE 'UTC'))"#,
                    )
                    .bind(t)
                    .bind(&snapshot_id)
                    .bind(created_item_id)
                    .bind(ci_id)
                    .bind(ci_product)
                    .bind(&comp_variant)
                    .bind(ci_qty)
                    .bind(comp_qty)
                    .bind(managed_deducted)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::db_err)?;
                    if physical_deducted {
                        record_physical_consumption(
                            conn,
                            t,
                            ctx,
                            &mut stock_cycle_id,
                            None,
                            Some(&snapshot_id),
                            ci_product,
                            comp_variant.as_deref(),
                            comp_qty,
                            &line_warehouse,
                        )
                        .await?;
                    }
                }
            }
            continue;
        }
        let product = match &item.product_id {
            Some(pid) => product_mode(conn, t, pid).await?,
            None => None,
        };
        let (ms, pi) = router_deduct(
            product.as_ref().and_then(|p| p.0.as_deref()),
            ctx.im_enabled,
        );
        let physical_deducted = ctx.im_enabled && pi;
        let managed_deducted = ms && product.as_ref().is_some_and(|p| p.1 == Some(true));
        if physical_deducted && let Some(pid) = &item.product_id {
            core::operate_physical(
                conn,
                t,
                "add",
                &core::PhysicalOp {
                    product_id: pid,
                    variant_id: item.variant_id.as_deref(),
                    warehouse_id: &line_warehouse,
                    qty: -item.quantity,
                    reference: ctx.display_id,
                    performed_by: Some(ctx.cashier_id),
                    ledger_type: Some("POS_SALE"),
                    consumes_reservation: None,
                },
            )
            .await
            .map_err(ApiError)?;
        }
        if managed_deducted && let Some(pid) = &item.product_id {
            for op in ["reserve", "deduct"] {
                core::operate_managed(
                    conn,
                    t,
                    op,
                    &core::ManagedOp {
                        product_id: pid,
                        variant_id: item.variant_id.as_deref(),
                        qty: item.quantity,
                        reference: ctx.display_id,
                        performed_by: Some(ctx.cashier_id),
                        ledger_type: None,
                        reference_type: None,
                        reference_id: None,
                    },
                )
                .await
                .map_err(ApiError)?;
            }
            sqlx::query(
                r#"UPDATE "OrderItem" SET "managedStockReserved"=true,
                     "managedStockDeducted"=true
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(created_item_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
        }
        if physical_deducted && let Some(pid) = &item.product_id {
            record_physical_consumption(
                conn,
                t,
                ctx,
                &mut stock_cycle_id,
                Some(created_item_id),
                None,
                pid,
                item.variant_id.as_deref(),
                item.quantity,
                &line_warehouse,
            )
            .await?;
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn record_physical_consumption(
    conn: &mut PgConnection,
    t: Uuid,
    ctx: &DeductCtx<'_>,
    stock_cycle_id: &mut Option<String>,
    order_item_id: Option<&str>,
    component_id: Option<&str>,
    product_id: &str,
    variant_id: Option<&str>,
    quantity: i64,
    warehouse_id: &str,
) -> Result<(), ApiError> {
    let cycle_id = match stock_cycle_id {
        Some(id) => id.clone(),
        None => {
            let id = Uuid::new_v4().to_string();
            sqlx::query(
                r#"INSERT INTO "OrderStockCycle"
                     (tenant_id,id,"orderId",status,"createdAt","updatedAt")
                   VALUES ($1::uuid,$2,$3,'ACTIVE',
                           (now() AT TIME ZONE 'UTC'),
                           (now() AT TIME ZONE 'UTC'))"#,
            )
            .bind(t)
            .bind(&id)
            .bind(ctx.order_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            *stock_cycle_id = Some(id.clone());
            id
        }
    };
    let pi: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "PhysicalInventory"
           WHERE tenant_id=$1::uuid AND "productId"=$2
             AND "variantId" IS NOT DISTINCT FROM $3
             AND "warehouseId"=$4 AND "binLocationId" IS NULL
           ORDER BY id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(product_id)
    .bind(variant_id)
    .bind(warehouse_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let Some((pi_id,)) = pi else {
        return Ok(());
    };
    let reservation_id = Uuid::new_v4().to_string();
    if let Some(component_id) = component_id {
        sqlx::query(
            r#"INSERT INTO "ComboComponentPhysicalReservation"
                 (tenant_id,id,"componentId","orderId","cycleId","productId",
                  "variantId","warehouseId",quantity,status,
                  "createdAt","updatedAt")
               VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,'CONSUMED',
                       (now() AT TIME ZONE 'UTC'),
                       (now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(&reservation_id)
        .bind(component_id)
        .bind(ctx.order_id)
        .bind(&cycle_id)
        .bind(product_id)
        .bind(variant_id)
        .bind(warehouse_id)
        .bind(quantity)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        sqlx::query(
            r#"INSERT INTO "ComboComponentPhysicalReservationAllocation"
                 (tenant_id,id,"reservationId","physicalInventoryId",quantity)
               VALUES ($1::uuid,$2,$3,$4,$5)"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(&reservation_id)
        .bind(&pi_id)
        .bind(quantity)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    } else {
        sqlx::query(
            r#"INSERT INTO "PhysicalReservation"
                 (tenant_id,id,"orderId","orderItemId","cycleId","productId",
                  "variantId","warehouseId",quantity,status,
                  "createdAt","updatedAt")
               VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,'CONSUMED',
                       (now() AT TIME ZONE 'UTC'),
                       (now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(&reservation_id)
        .bind(ctx.order_id)
        .bind(order_item_id)
        .bind(&cycle_id)
        .bind(product_id)
        .bind(variant_id)
        .bind(warehouse_id)
        .bind(quantity)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        sqlx::query(
            r#"INSERT INTO "PhysicalReservationAllocation"
                 (tenant_id,id,"reservationId","physicalInventoryId",quantity)
               VALUES ($1::uuid,$2,$3,$4,$5)"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(&reservation_id)
        .bind(&pi_id)
        .bind(quantity)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    Ok(())
}

// ------------------------------------------------------------- response

const ORDER_DECIMALS: &[&str] = &[
    "subtotal",
    "shippingCharge",
    "discount",
    "autoDiscount",
    "total",
    "partialAmount",
    "shippingCost",
    "exchangedCreditAmount",
    "settlementDelta",
];
const ITEM_DECIMALS: &[&str] = &["price", "costSnapshot", "addonAmount", "addonCostAmount"];
const PAYMENT_DECIMALS: &[&str] = &["amount", "feeAmount", "appliedCreditAmount"];

fn decimal_fields_sql(alias: &str, fields: &[&str]) -> String {
    fields
        .iter()
        .map(|f| format!("'{f}',{alias}.\"{f}\"::text"))
        .collect::<Vec<_>>()
        .join(",")
}

async fn order_with_includes(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    created_item_ids: Option<&[String]>,
) -> Result<Value, ApiError> {
    let sql = format!(
        r#"SELECT ({} || jsonb_build_object({})) AS j FROM "Order" o
           WHERE o.tenant_id=$1::uuid AND o.id=$2"#,
        repo::jrow("o"),
        decimal_fields_sql("o", ORDER_DECIMALS)
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(t)
        .bind(order_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    let mut order = row.map(|r| r.0).ok_or_else(|| bad("POS order not found"))?;
    let item_sql = format!(
        r#"SELECT ({} || jsonb_build_object({})) AS j FROM "OrderItem" oi
           WHERE oi.tenant_id=$1::uuid AND oi."orderId"=$2
           ORDER BY oi."createdAt" ASC, oi.id ASC"#,
        repo::jrow("oi"),
        decimal_fields_sql("oi", ITEM_DECIMALS)
    );
    let item_rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(item_sql.as_str()))
        .bind(t)
        .bind(order_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    let mut items: Vec<Value> = item_rows.into_iter().map(|r| r.0).collect();
    if let Some(ids) = created_item_ids {
        // Node returns items in creation order (re-read by id map).
        items.sort_by_key(|i| {
            ids.iter()
                .position(|id| Some(id.as_str()) == i.get("id").and_then(Value::as_str))
                .unwrap_or(usize::MAX)
        });
    }
    let payment_sql = format!(
        r#"SELECT ({} || jsonb_build_object({})) AS j FROM "Payment" p
           WHERE p.tenant_id=$1::uuid AND p."orderId"=$2
           ORDER BY p."createdAt" ASC, p.id ASC"#,
        repo::jrow("p"),
        decimal_fields_sql("p", PAYMENT_DECIMALS)
    );
    let payment_rows: Vec<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(payment_sql.as_str()))
        .bind(t)
        .bind(order_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    let customer_id = order
        .get("customerId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let customer = match &customer_id {
        Some(cid) => {
            let sql = format!(
                r#"SELECT {} AS j FROM "CustomerProfile" c
                   WHERE c.tenant_id=$1::uuid AND c.id=$2 LIMIT 1"#,
                repo::jrow("c")
            );
            let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
                .bind(t)
                .bind(cid)
                .fetch_optional(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            row.map(|r| r.0).unwrap_or(Value::Null)
        }
        None => Value::Null,
    };
    order["items"] = json!(items);
    order["payments"] = json!(payment_rows.into_iter().map(|r| r.0).collect::<Vec<_>>());
    order["customer"] = customer;
    Ok(order)
}

// --------------------------------------------------------------- create

pub(super) async fn create_sale(
    conn: &mut PgConnection,
    t: Uuid,
    dto: &PosOrderDto,
    session_id: &str,
    cashier_id: &str,
    idempotency_key: Option<&str>,
    can_full_discount: bool,
) -> Result<SaleOutcome, ApiError> {
    // Session lock + guards.
    let session: Option<(String, String, String, Option<String>, bool)> = sqlx::query_as(
        r#"SELECT s."showroomId",s."cashierId",s.status::text,w.name,
                  s."openedAt" < now() - interval '16 hours' AS stale
           FROM "PosSession" s
           LEFT JOIN "Warehouse" w ON w.id=s."showroomId" AND w.tenant_id=$1::uuid
           WHERE s.tenant_id=$1::uuid AND s.id=$2 LIMIT 1 FOR UPDATE OF s"#,
    )
    .bind(t)
    .bind(session_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let (showroom_id, session_cashier, status, showroom_name, stale) =
        session.ok_or_else(|| bad("POS session not found"))?;
    if status != "open" {
        return Err(bad("POS session is not active"));
    }
    if stale {
        return Err(bad(
            "POS session is stale — close the previous session and open a new one",
        ));
    }
    if session_cashier != cashier_id {
        return Err(bad("Session does not belong to this cashier"));
    }

    // Gateway surface asserts before any write.
    let methods: Vec<String> = match dto.payments.as_ref().filter(|p| !p.is_empty()) {
        Some(payments) => payments
            .iter()
            .map(|p| p.method.clone().unwrap_or_default())
            .collect(),
        None => vec!["CASH".to_string()],
    };
    for method in &methods {
        assert_gateway_usable_on_pos(conn, t, method).await?;
    }

    // Idempotency advisory lock + replay.
    if let Some(key) = idempotency_key.filter(|k| !k.is_empty()) {
        sqlx::query(r#"SELECT pg_advisory_xact_lock(hashtextextended($1,0))"#)
            .bind(format!("pos-sale-idem:{t}:{key}"))
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
        let existing: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "Order"
               WHERE tenant_id=$1::uuid AND "idempotencyKey"=$2
                 AND "trashedAt" IS NULL LIMIT 1"#,
        )
        .bind(t)
        .bind(key)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if let Some((existing_id,)) = existing {
            let order = order_with_includes(conn, t, &existing_id, None).await?;
            return Ok(SaleOutcome {
                order,
                replayed: true,
            });
        }
    }

    // Display counter (Dhaka YYMMDD, POS family).
    let now_secs = time::OffsetDateTime::now_utc().unix_timestamp();
    let date_str = ecomate_domain::orders::dhaka_date_str(now_secs);
    let prefix = format!("POS-{date_str}-");
    let seq = ecomate_db::mint::mint_order_counter(
        conn,
        t,
        &date_str,
        "POS",
        &[ecomate_db::mint::MintTarget::new(
            "Order",
            "displayId",
            prefix.clone(),
        )],
        Some(&prefix),
    )
    .await
    .map_err(repo::db_err)?;
    let display_id = format!("{prefix}{seq:04}");

    let auth_items = validate_items(conn, t, dto).await?;
    let im_enabled = core::inventory_management_enabled(conn, t)
        .await
        .map_err(ApiError)?;
    enforce_availability(conn, t, &auth_items, &showroom_id, im_enabled).await?;

    let auth_subtotal: Decimal = auth_items
        .iter()
        .map(|i| i.price * Decimal::from(i.quantity))
        .sum();
    let order_discount = dec_text(&dto.discount).map(|s| dec(&s));
    validate_discount(order_discount, dto.discount_type.as_deref(), auth_subtotal)?;
    if dto.discount_type.as_deref().unwrap_or("flat") == "flat"
        && let Some(d) = order_discount
        && auth_subtotal > Decimal::ZERO
        && d >= auth_subtotal
        && !can_full_discount
    {
        return Err(ApiError::forbidden(
            "A full discount needs an admin or the Apply Discounts permission",
        ));
    }
    let recalc_items: Vec<(Decimal, i64, Option<Decimal>, Option<&str>)> = auth_items
        .iter()
        .map(|i| (i.price, i.quantity, i.discount, i.discount_type.as_deref()))
        .collect();
    let (subtotal, total, discount) = recalculate(
        &recalc_items,
        order_discount.unwrap_or(Decimal::ZERO),
        dto.discount_type.as_deref().unwrap_or("flat"),
    )?;
    let payment_amounts: Option<Vec<Decimal>> = dto.payments.as_ref().map(|payments| {
        payments
            .iter()
            .map(|p| dec(&dec_text(&p.amount).unwrap_or_else(|| "0".into())))
            .collect()
    });
    validate_payments_exact(payment_amounts.as_deref(), total)?;

    let delivery_method = dto
        .delivery_method
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Counter Sale".into());
    let instant = matches!(delivery_method.as_str(), "Counter Sale" | "Takeaway");
    let status_name = if instant { "delivered" } else { "confirmed" };
    let status_row: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "OrderStatus"
           WHERE tenant_id=$1::uuid AND lower(name)=$2 ORDER BY id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(status_name)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let status_id = status_row
        .map(|r| r.0)
        .ok_or_else(|| {
            bad(format!(
                "Status \"{status_name}\" not found. Please create an order status named \"{}\" in settings.",
                if instant { "Delivered" } else { "Confirmed" }
            ))
        })?;

    let canonical = resolve_canonical(conn, t, dto, showroom_name.as_deref()).await?;
    let sales_channel = dto
        .sales_channel
        .clone()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "POS".into());
    let (sales_channel_type, marketing_channel) = legacy_channels(&sales_channel);
    let order_id = Uuid::new_v4().to_string();
    let at = core::now_iso();
    let timeline = json!([
        {"type": "created", "by": cashier_id, "at": at},
        {"type": "payment", "status": "PAID", "at": at}
    ]);
    let guest_first = dto
        .guest_name
        .as_deref()
        .and_then(|n| n.split(' ').next())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let guest_last = dto.guest_name.as_deref().and_then(|n| {
        let rest: Vec<&str> = n.split(' ').skip(1).collect();
        let joined = rest.join(" ");
        if joined.is_empty() {
            None
        } else {
            Some(joined)
        }
    });
    let shipping_address = dto
        .shipping_address
        .clone()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));
    let billing_address = dto
        .billing_address
        .clone()
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));
    // Valid BD mobile (Bangla digits incl.) stores canonical +880 form;
    // anything else keeps the cashier-typed value, as before.
    let guest_phone: Option<String> = dto
        .guest_phone
        .as_deref()
        .map(|p| normalize_phone(p).unwrap_or_else(|| p.to_string()));
    sqlx::query(
        r#"INSERT INTO "Order"
             (tenant_id,id,"displayId","idempotencyKey","statusId",subtotal,
              "shippingCharge",discount,"discountType",total,source,
              "salesChannel","sourcePlatform","sourceType","sourceEntity",
              "salesChannelType","showroomId","marketingChannel",
              "posSessionId","customerId","guestName","guestPhone",
              "customerEmail","customerPhone","customerFirstName",
              "customerLastName",channel,"channelEntity","sourceSlug",
              "acquisitionType","channelMappedAt","shippingAddress",
              "billingAddress","customerNotes","paymentStatus",timeline,
              "createdAt","updatedAt")
           VALUES ($1::uuid,$2,$3,$4,$5,$6::numeric,0,$7::numeric,'flat',
                   $8::numeric,'POS'::"OrderSource",$9::"SalesChannel",'POS',
                   'SHOWROOM',$10,$11::"SalesChannelType",$12,
                   $13::"MarketingChannel",$14,$15,$16,$17,NULL,$18,$19,$20,
                   $21::"SalesChannelV2",$22,$23,$24::"AcquisitionType",
                   (now() AT TIME ZONE 'UTC'),$25::jsonb,$26::jsonb,$27,
                   'PAID'::"PaymentStatus",$28::jsonb,
                   (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC'))"#,
    )
    .bind(t)
    .bind(&order_id)
    .bind(&display_id)
    .bind(idempotency_key.filter(|k| !k.is_empty()))
    .bind(&status_id)
    .bind(persist(subtotal))
    .bind(persist(discount))
    .bind(persist(total))
    .bind(&sales_channel)
    .bind(&showroom_name)
    .bind(sales_channel_type)
    .bind(&showroom_id)
    .bind(marketing_channel)
    .bind(session_id)
    .bind(&dto.customer_id)
    .bind(&dto.guest_name)
    .bind(&guest_phone)
    .bind(guest_phone.clone().filter(|s| !s.is_empty()))
    .bind(&guest_first)
    .bind(&guest_last)
    .bind(&canonical.channel)
    .bind(&canonical.channel_entity)
    .bind(&canonical.source_slug)
    .bind(&canonical.acquisition_type)
    .bind(shipping_address.to_string())
    .bind(billing_address.to_string())
    .bind(&dto.notes)
    .bind(timeline.to_string())
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;

    // Customer telemetry + address-book sync.
    if let Some(customer_id) = dto.customer_id.as_deref().filter(|s| !s.is_empty()) {
        sqlx::query(
            r#"UPDATE "CustomerProfile" c
               SET "lastOrderAt"=(now() AT TIME ZONE 'UTC'),
                   "lastOrderIp"=NULL,"updatedAt"=(now() AT TIME ZONE 'UTC')
               WHERE c.tenant_id=$1::uuid AND c.id=$2
                 AND (c."lastOrderAt" IS NULL
                      OR c."lastOrderAt" < (now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(customer_id)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        sync_addresses(
            conn,
            t,
            customer_id,
            dto.shipping_address.as_ref(),
            dto.billing_address.as_ref(),
            &order_id,
        )
        .await?;
    }

    // Items.
    let mut created_item_ids: Vec<String> = Vec::new();
    for item in &auth_items {
        let item_id = Uuid::new_v4().to_string();
        sqlx::query(
            r#"INSERT INTO "OrderItem"
                 (tenant_id,id,"orderId","productId","variantId","comboId",
                  "comboSelection","sourceWarehouseId",quantity,price,
                  "createdAt")
               VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10::numeric,
                       (now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(&item_id)
        .bind(&order_id)
        .bind(&item.product_id)
        .bind(&item.variant_id)
        .bind(&item.combo_id)
        .bind(item.combo_selection.as_ref().map(|v| v.to_string()))
        .bind(item.source_warehouse_id.clone().filter(|s| !s.is_empty()))
        .bind(item.quantity)
        .bind(persist(item.price))
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        created_item_ids.push(item_id);
    }

    deduct_stock(
        conn,
        t,
        &auth_items,
        &created_item_ids,
        &DeductCtx {
            order_id: &order_id,
            display_id: &display_id,
            cashier_id,
            showroom_id: &showroom_id,
            im_enabled,
        },
    )
    .await?;

    // Payments.
    let payment_legs: Vec<(String, Decimal)> = match dto.payments.as_ref().filter(|p| !p.is_empty())
    {
        Some(payments) => payments
            .iter()
            .map(|p| {
                (
                    p.method.clone().unwrap_or_default(),
                    dec(&dec_text(&p.amount).unwrap_or_else(|| "0".into())),
                )
            })
            .collect(),
        None => vec![("CASH".to_string(), total)],
    };
    for (method, amount) in &payment_legs {
        let account_id = resolve_gateway_account_id(conn, t, method).await?;
        sqlx::query(
            r#"INSERT INTO "Payment"
                 (tenant_id,id,"orderId","gatewayCode","accountId",amount,
                  status,"verifiedBy","verifiedAt","recordedAt","createdAt")
               VALUES ($1::uuid,$2,$3,$4,$5,$6::numeric,
                       'PAID'::"PaymentStatus",$7,
                       (now() AT TIME ZONE 'UTC'),
                       (now() AT TIME ZONE 'UTC'),
                       (now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(t)
        .bind(Uuid::new_v4().to_string())
        .bind(&order_id)
        .bind(method)
        .bind(&account_id)
        .bind(persist(*amount))
        .bind(cashier_id)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }

    // Named gaps: offline-Purchase tracking capture, post-commit
    // journal/commissions/cache/notify (see module doc).
    tracing::warn!(
        order_id = %order_id,
        "pos sale created; tracking/journal/commission post-commit legs not ported"
    );

    let order = order_with_includes(conn, t, &order_id, Some(&created_item_ids)).await?;
    Ok(SaleOutcome {
        order,
        replayed: false,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn router_deduct_matrix() {
        assert_eq!(router_deduct(None, true), (false, false));
        assert_eq!(router_deduct(Some("ALWAYS_IN_STOCK"), true), (false, false));
        assert_eq!(
            router_deduct(Some("ALWAYS_OUT_OF_STOCK"), true),
            (false, false)
        );
        assert_eq!(
            router_deduct(Some("INVENTORY_CONTROLLED"), true),
            (false, true)
        );
        assert_eq!(
            router_deduct(Some("INVENTORY_CONTROLLED"), false),
            (false, false)
        );
        assert_eq!(router_deduct(Some("MANAGED_STOCK"), true), (true, true));
        assert_eq!(router_deduct(Some("MANAGED_STOCK"), false), (true, false));
    }

    #[test]
    fn recalculate_exact() {
        let items = vec![
            (dec("100"), 2, Some(dec("10")), Some("percentage")),
            (dec("50"), 1, None, None),
        ];
        let (subtotal, total, discount) = recalculate(&items, dec("5"), "flat").unwrap();
        assert_eq!(money_str(subtotal), "250");
        assert_eq!(money_str(discount), "25");
        assert_eq!(money_str(total), "225");
        // Percentage order discount applies after item discounts.
        let (_, total, _) = recalculate(&items, dec("10"), "percentage").unwrap();
        assert_eq!(money_str(total), "207");
        assert!(recalculate(&items, dec("0"), "flat").is_ok());
        let bad_items = vec![(dec("10"), 1, Some(dec("11")), Some("flat"))];
        assert!(recalculate(&bad_items, dec("0"), "flat").is_err());
    }

    #[test]
    fn payments_exact_gate() {
        assert!(validate_payments_exact(None, dec("100")).is_ok());
        assert!(validate_payments_exact(Some(&[dec("60"), dec("40")]), dec("100")).is_ok());
        assert!(validate_payments_exact(Some(&[dec("99")]), dec("100")).is_err());
        assert!(validate_payments_exact(Some(&[dec("101")]), dec("100")).is_err());
    }

    #[test]
    fn source_validation() {
        let known: HashSet<String> = ["facebook".into(), "google".into()].into();
        let mut caps: HashMap<String, Vec<String>> = HashMap::new();
        caps.insert("facebook".into(), vec!["MESSAGING".into()]);
        caps.insert("google".into(), vec!["SOCIAL".into()]);
        assert_eq!(
            validate_source("POS", Some("Facebook"), &known, &caps).as_deref(),
            Some("facebook")
        );
        assert_eq!(validate_source("POS", Some("unknown"), &known, &caps), None);
        assert_eq!(
            validate_source("MESSAGING", Some("google"), &known, &caps),
            None
        );
        assert_eq!(
            validate_source("MESSAGING", Some("facebook"), &known, &caps).as_deref(),
            Some("facebook")
        );
        assert_eq!(validate_source("POS", None, &known, &caps), None);
    }

    #[test]
    fn fingerprint_aliases_match() {
        let a = AddressInput {
            full_name: "A Rahman".into(),
            phone: "01712345678".into(),
            address_line: "House 5, Rd 7".into(),
            district: "Dhaka".into(),
            postal_code: "1212".into(),
            country: "Bangladesh".into(),
            ..Default::default()
        };
        let b = AddressInput {
            address_line: "Flat 5 Road 7".into(),
            ..a.clone()
        };
        assert_eq!(address_fingerprint(&a), address_fingerprint(&b));
        let c = AddressInput {
            address_line: "House 6, Rd 7".into(),
            ..a.clone()
        };
        assert_ne!(address_fingerprint(&a), address_fingerprint(&c));
    }

    #[test]
    fn legacy_channel_matrix() {
        assert_eq!(legacy_channels("POS"), ("OFFLINE", None));
        assert_eq!(legacy_channels("WEBSITE"), ("ONLINE", None));
        assert_eq!(legacy_channels("INSTAGRAM"), ("OFFLINE", Some("INSTAGRAM")));
        assert_eq!(
            legacy_channels("INSTAGRAM_CHAT"),
            ("OFFLINE", Some("INSTAGRAM_INBOX"))
        );
    }
}
