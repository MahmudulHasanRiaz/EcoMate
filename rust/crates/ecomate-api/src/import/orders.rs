//! Node OrderImportService.importFromCsv (WooCommerce order CSV):
//! status mapping/creation, batch preload (variant/product/customer
//! lookups), WC- displayId idempotency, customer find-or-create,
//! payment mapping, address snapshots, note timeline, order +
//! items in one transaction per order.
use super::csv::{CsvRow, parse_csv};
use super::customer::{find_or_create_customer, normalize_or_fallback};
use super::dto::{Ctx, Fail, SResult, dec, js_parse_float, js_parse_int};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

const STATUS_MAP: &[(&str, &str)] = &[
    ("completed", "Delivered"),
    ("cancelled", "Cancelled"),
    ("refunded", "Returned"),
    ("processing", "Confirmed"),
    ("in-courier", "Shipping"),
    ("on-hold", "Hold"),
    ("pending", "Pending"),
    ("failed", "Cancelled"),
    ("trash", "Cancelled"),
    ("pending-payment", "Pending"),
];
const BATCH_SIZE: usize = 50;

#[derive(Default)]
struct Summary {
    orders_imported: i64,
    orders_skipped: i64,
    customers_created: i64,
    customers_found: i64,
    errors: i64,
}
impl Summary {
    fn to_json(&self) -> Value {
        json!({
            "ordersImported": self.orders_imported,
            "ordersSkipped": self.orders_skipped,
            "customersCreated": self.customers_created,
            "customersFound": self.customers_found,
            "errors": self.errors,
        })
    }
}

#[derive(Clone)]
struct Item {
    name: String,
    sku: String,
    quantity: i64,
    price: f64,
}

struct OrderRow {
    row_number: i64,
    order_id: String,
    order_number: String,
    order_date: String,
    status: String,
    shipping_total: f64,
    discount_total: f64,
    fee_total: f64,
    order_total: f64,
    order_subtotal: f64,
    payment_method: String,
    payment_method_title: String,
    customer_note: String,
    order_notes: String,
    billing_first_name: String,
    billing_last_name: String,
    billing_email: String,
    billing_phone: String,
    billing_address_1: String,
    billing_address_2: String,
    billing_postcode: String,
    billing_city: String,
    billing_state: String,
    billing_country: String,
    shipping_first_name: String,
    shipping_last_name: String,
    shipping_phone: String,
    shipping_address_1: String,
    shipping_address_2: String,
    shipping_postcode: String,
    shipping_city: String,
    shipping_state: String,
    shipping_country: String,
    items: Vec<Item>,
}

/// Node parseFloat (orders): strip [^0-9.-], NaN -> 0.
fn parse_float(val: Option<&str>) -> f64 {
    let Some(val) = val.filter(|v| !v.trim().is_empty()) else {
        return 0.0;
    };
    let cleaned: String = val
        .trim()
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '.' || *c == '-')
        .collect();
    js_parse_float(&cleaned).unwrap_or(0.0)
}

/// Node parseInt (orders): strip [^0-9-], NaN -> default.
fn parse_int(val: Option<&str>, default: i64) -> i64 {
    let Some(val) = val.filter(|v| !v.trim().is_empty()) else {
        return default;
    };
    let cleaned: String = val
        .trim()
        .chars()
        .filter(|c| c.is_ascii_digit() || *c == '-')
        .collect();
    js_parse_int(&cleaned).unwrap_or(default)
}

fn field(data: &CsvRow, key: &str) -> String {
    data.get(key).unwrap_or_default().trim().to_string()
}

fn parse_line_item_field(raw: &str) -> Option<Item> {
    let mut map: HashMap<String, String> = HashMap::new();
    for part in raw.split('|') {
        if let Some(idx) = part.find(':') {
            map.entry(part[..idx].to_string())
                .or_insert_with(|| part[idx + 1..].to_string());
        }
    }
    let name = map.get("name").cloned().unwrap_or_default();
    if name.is_empty() {
        return None;
    }
    // Raw JS parseInt/parseFloat here (no cleaning), || fallback.
    let quantity = js_parse_int(map.get("quantity").map(String::as_str).unwrap_or("1"))
        .filter(|q| *q != 0)
        .unwrap_or(1);
    let total = js_parse_float(map.get("total").map(String::as_str).unwrap_or("0"))
        .filter(|v| *v != 0.0)
        .unwrap_or(0.0);
    Some(Item {
        name,
        sku: map.get("sku").cloned().unwrap_or_default(),
        quantity,
        price: total / quantity.max(1) as f64,
    })
}

fn parse_line_items(data: &CsvRow) -> Vec<Item> {
    let mut items = Vec::new();
    for i in 1..=20 {
        if let Some(raw) = data
            .get(&format!("line_item_{i}"))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && let Some(parsed) = parse_line_item_field(raw)
        {
            items.push(parsed);
            continue;
        }
        let name = field(data, &format!("Product Item {i} Name"));
        if name.is_empty() {
            break;
        }
        let qty = parse_int(data.get(&format!("Product Item {i} Quantity")), 1);
        let total = parse_float(data.get(&format!("Product Item {i} Total")));
        items.push(Item {
            name,
            sku: field(data, &format!("Product Item {i} SKU")),
            quantity: qty,
            price: total / qty.max(1) as f64,
        });
    }
    items
}

fn parse_row(data: &CsvRow, row_number: i64) -> OrderRow {
    let order_id = field(data, "order_id");
    OrderRow {
        row_number,
        order_number: {
            let n = field(data, "order_number");
            if n.is_empty() { order_id.clone() } else { n }
        },
        order_id,
        order_date: field(data, "order_date"),
        status: {
            let s = field(data, "status");
            if s.is_empty() {
                "pending".to_string()
            } else {
                s.to_lowercase()
            }
        },
        shipping_total: parse_float(data.get("shipping_total")),
        discount_total: parse_float(data.get("discount_total")),
        fee_total: parse_float(data.get("fee_total")),
        order_total: parse_float(data.get("order_total")),
        order_subtotal: parse_float(data.get("order_subtotal")),
        payment_method: field(data, "payment_method"),
        payment_method_title: field(data, "payment_method_title"),
        customer_note: {
            let n = field(data, "customer_note");
            if n.is_empty() {
                field(data, "customerNote")
            } else {
                n
            }
        },
        order_notes: field(data, "order_notes"),
        billing_first_name: field(data, "billing_first_name"),
        billing_last_name: field(data, "billing_last_name"),
        billing_email: field(data, "billing_email"),
        billing_phone: field(data, "billing_phone"),
        billing_address_1: field(data, "billing_address_1"),
        billing_address_2: field(data, "billing_address_2"),
        billing_postcode: field(data, "billing_postcode"),
        billing_city: field(data, "billing_city"),
        billing_state: field(data, "billing_state"),
        billing_country: field(data, "billing_country"),
        shipping_first_name: field(data, "shipping_first_name"),
        shipping_last_name: field(data, "shipping_last_name"),
        shipping_phone: field(data, "shipping_phone"),
        shipping_address_1: field(data, "shipping_address_1"),
        shipping_address_2: field(data, "shipping_address_2"),
        shipping_postcode: field(data, "shipping_postcode"),
        shipping_city: field(data, "shipping_city"),
        shipping_state: field(data, "shipping_state"),
        shipping_country: field(data, "shipping_country"),
        items: parse_line_items(data),
    }
}

/// JS `new Date(s)` for Woo export shapes: ISO/RFC3339, naive
/// `YYYY-MM-DD[ T]HH:mm[:ss]` (treated as UTC, Node container TZ),
/// date-only. Invalid -> None (caller falls back to now).
fn parse_js_date(s: &str) -> Option<time::OffsetDateTime> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(dt) = time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339) {
        return Some(dt);
    }
    for fmt in [
        "[year]-[month]-[day] [hour]:[minute]:[second]",
        "[year]-[month]-[day]T[hour]:[minute]:[second]",
        "[year]-[month]-[day] [hour]:[minute]",
        "[year]-[month]-[day]",
    ] {
        if let Ok(f) = time::format_description::parse_borrowed::<2>(fmt) {
            if fmt.contains("[hour]") {
                if let Ok(dt) = time::PrimitiveDateTime::parse(s, &f) {
                    return Some(dt.assume_utc());
                }
            } else if let Ok(d) = time::Date::parse(s, &f) {
                return Some(d.midnight().assume_utc());
            }
        }
    }
    None
}

fn iso_millis(dt: time::OffsetDateTime) -> String {
    let fmt = time::format_description::parse_borrowed::<2>(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z",
    );
    match fmt {
        Ok(f) => dt
            .to_offset(time::UtcOffset::UTC)
            .format(&f)
            .unwrap_or_default(),
        Err(_) => String::new(),
    }
}

fn parse_order_notes(raw: &str) -> Vec<Value> {
    if raw.trim().is_empty() {
        return Vec::new();
    }
    let mut notes = Vec::new();
    for block in raw.split("||") {
        if block.trim().is_empty() {
            continue;
        }
        let mut map: HashMap<String, String> = HashMap::new();
        for part in block.split('|') {
            if let Some(idx) = part.find(':') {
                map.insert(
                    part[..idx].trim().to_string(),
                    part[idx + 1..].trim().to_string(),
                );
            }
        }
        let content = map.get("content").cloned().unwrap_or_default();
        if content.is_empty() {
            continue;
        }
        let added_by = map
            .get("added_by")
            .cloned()
            .unwrap_or_else(|| "system".to_string());
        let timestamp = map
            .get("date")
            .and_then(|d| parse_js_date(d))
            .map(iso_millis)
            .unwrap_or_else(|| iso_millis(time::OffsetDateTime::now_utc()));
        notes.push(json!({
            "status": "Note",
            "timestamp": timestamp,
            "note": content,
            "type": if added_by == "system" { "system" } else { "staff" },
            "user": added_by,
        }));
    }
    notes
}

fn status_color(name: &str) -> &'static str {
    match name {
        "Pending" => "#F59E0B",
        "Hold" => "#F97316",
        "Confirmed" => "#3B82F6",
        "Packed" => "#059669",
        "Packing Hold" => "#D97706",
        "Shipping" => "#06B6D4",
        "Delivered" => "#16A34A",
        "Partial" => "#8B5CF6",
        "Return Pending" => "#EC4899",
        "Returned" => "#F43F5E",
        "Damaged" => "#991B1B",
        "Cancelled" => "#DC2626",
        _ => "#6B7280",
    }
}

async fn ensure_statuses(ctx: &Ctx) -> SResult<HashMap<String, String>> {
    let t = ctx.tenant;
    let existing: Vec<(String, String)> = ctx
        .run(|conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, name FROM "OrderStatus" WHERE tenant_id=$1::uuid"#,
                )
                .bind(t)
                .fetch_all(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    let mut name_to_id: HashMap<String, String> =
        existing.into_iter().map(|(id, name)| (name, id)).collect();
    for (_, local) in STATUS_MAP {
        if !name_to_id.contains_key(*local) {
            let (name, color) = (local.to_string(), status_color(local).to_string());
            let id: String = ctx
                .run(|conn| {
                    Box::pin(async move {
                        let r = sqlx::query_scalar(
                            r#"INSERT INTO "OrderStatus"
                                 (id, tenant_id, name, color, "sortOrder",
                                  "nextStatuses", "createdAt")
                               VALUES (gen_random_uuid()::text,$1::uuid,$2,$3,0,
                                 '[]'::jsonb,now())
                               RETURNING id"#,
                        )
                        .bind(t)
                        .bind(&name)
                        .bind(&color)
                        .fetch_one(&mut *conn)
                        .await?;
                        Ok(r)
                    })
                })
                .await?;
            name_to_id.insert(local.to_string(), id);
        }
    }
    let mut result: HashMap<String, String> = HashMap::new();
    for (wc, local) in STATUS_MAP {
        if let Some(id) = name_to_id.get(*local) {
            result.insert(wc.to_string(), id.clone());
        }
    }
    for name in ["Pending", "Delivered", "Cancelled"] {
        if let Some(id) = name_to_id.get(name) {
            result.insert(name.to_string(), id.clone());
        }
    }
    Ok(result)
}

struct BatchMaps {
    variant_sku: HashMap<String, (String, String)>,
    product_sku: HashMap<String, String>,
    product_name: HashMap<String, String>,
    customer_phone: HashMap<String, String>,
}

async fn preload_batch(ctx: &Ctx, batch: &[OrderRow]) -> SResult<BatchMaps> {
    let mut skus: HashSet<String> = HashSet::new();
    let mut names: HashSet<String> = HashSet::new();
    for row in batch {
        for item in &row.items {
            if !item.sku.is_empty() {
                skus.insert(item.sku.trim().to_lowercase());
            }
            if !item.name.is_empty() {
                names.insert(item.name.trim().to_lowercase());
            }
        }
    }
    let mut phones: HashSet<String> = HashSet::new();
    for row in batch {
        if !row.billing_phone.is_empty() {
            if let Some(n) = normalize_or_fallback(&row.billing_phone) {
                phones.insert(n);
            }
            phones.insert(row.billing_phone.trim().to_string());
        }
    }
    let t = ctx.tenant;
    let sku_list: Vec<String> = skus.into_iter().collect();
    let name_list: Vec<String> = names.into_iter().collect();
    let phone_list: Vec<String> = phones.into_iter().collect();

    let products: Vec<(String, String, Option<String>)> =
        if sku_list.is_empty() && name_list.is_empty() {
            Vec::new()
        } else {
            ctx.run(|conn| {
                let (skus, names) = (sku_list.clone(), name_list.clone());
                Box::pin(async move {
                    let r = sqlx::query_as(
                        r#"SELECT id, name, sku FROM "Product"
                           WHERE tenant_id=$1::uuid
                             AND (lower(sku) = ANY($2)
                                  OR lower(name) = ANY($3))"#,
                    )
                    .bind(t)
                    .bind(&skus)
                    .bind(&names)
                    .fetch_all(&mut *conn)
                    .await?;
                    Ok(r)
                })
            })
            .await?
        };
    let variants: Vec<(String, String, Option<String>)> = if sku_list.is_empty() {
        Vec::new()
    } else {
        ctx.run(|conn| {
            let skus = sku_list.clone();
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id, "productId", sku FROM "ProductVariant"
                       WHERE tenant_id=$1::uuid AND lower(sku) = ANY($2)"#,
                )
                .bind(t)
                .bind(&skus)
                .fetch_all(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?
    };
    let customers: Vec<(String, Option<String>)> = if phone_list.is_empty() {
        Vec::new()
    } else {
        ctx.run(|conn| {
            let phones = phone_list.clone();
            Box::pin(async move {
                // Node: userProfile role='customer' by phoneNumber;
                // tenant User carries no role column.
                let r = sqlx::query_as(
                    r#"SELECT id, "phoneNumber" FROM "User"
                       WHERE tenant_id=$1::uuid AND "phoneNumber" = ANY($2)"#,
                )
                .bind(t)
                .bind(&phones)
                .fetch_all(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?
    };

    let mut maps = BatchMaps {
        variant_sku: HashMap::new(),
        product_sku: HashMap::new(),
        product_name: HashMap::new(),
        customer_phone: HashMap::new(),
    };
    for (id, product_id, sku) in variants {
        if let Some(sku) = sku {
            maps.variant_sku
                .insert(sku.trim().to_lowercase(), (id, product_id));
        }
    }
    for (id, name, sku) in products {
        if let Some(sku) = sku {
            maps.product_sku
                .insert(sku.trim().to_lowercase(), id.clone());
        }
        maps.product_name.insert(name.trim().to_lowercase(), id);
    }
    for (id, phone) in customers {
        if let Some(phone) = phone {
            maps.customer_phone.insert(phone, id);
        }
    }
    Ok(maps)
}

pub(super) async fn import_from_csv(
    ctx: &Ctx,
    csv_content: &str,
    on_progress: &(dyn Fn(i64) + Send + Sync),
) -> SResult<(Value, Value)> {
    let parsed = parse_csv(csv_content);
    if let Some(e) = parsed.critical_error() {
        return Err(Fail(format!("CSV parse error: {}", e.message)));
    }
    for e in parsed
        .errors
        .iter()
        .filter(|e| e.code == "TooFewFields" || e.code == "TooManyFields")
    {
        tracing::warn!(row = ?e.row, "CSV non-critical warning: {}", e.message);
    }
    let mut summary = Summary::default();
    let mut errors: Vec<Value> = Vec::new();
    let raw_rows: Vec<CsvRow> = parsed
        .rows
        .into_iter()
        .filter(|r| {
            r.get("order_id")
                .map(str::trim)
                .is_some_and(|s| !s.is_empty())
        })
        .collect();
    let rows: Vec<OrderRow> = raw_rows
        .iter()
        .enumerate()
        .map(|(i, r)| parse_row(r, i as i64 + 2))
        .collect();

    let status_cache = ensure_statuses(ctx).await?;
    let mut processed = 0i64;
    for batch in rows.chunks(BATCH_SIZE) {
        let mut maps = preload_batch(ctx, batch).await?;
        for row in batch {
            if let Err(e) = process_order(ctx, row, &status_cache, &mut maps, &mut summary).await {
                errors.push(json!({
                    "rowNumber": row.row_number,
                    "orderId": row.order_id,
                    "errorType": "IMPORT_FAILED",
                    "message": e.0,
                }));
                summary.errors += 1;
            }
        }
        processed += batch.len() as i64;
        on_progress(processed);
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    Ok((summary.to_json(), json!(errors)))
}

async fn process_order(
    ctx: &Ctx,
    row: &OrderRow,
    status_cache: &HashMap<String, String>,
    maps: &mut BatchMaps,
    summary: &mut Summary,
) -> SResult<()> {
    let t = ctx.tenant;
    let display_id = format!(
        "WC-{}",
        if row.order_number.is_empty() {
            &row.order_id
        } else {
            &row.order_number
        }
    );
    let existing: Option<(String,)> = ctx
        .run(|conn| {
            let did = display_id.clone();
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT id FROM "Order"
                       WHERE tenant_id=$1::uuid AND "displayId"=$2 LIMIT 1"#,
                )
                .bind(t)
                .bind(&did)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(r)
            })
        })
        .await?;
    if existing.is_some() {
        summary.orders_skipped += 1;
        return Ok(());
    }
    let status_id = status_cache
        .get(&row.status.to_lowercase())
        .or_else(|| status_cache.get("Pending"))
        .cloned()
        .ok_or_else(|| Fail::from("Pending order status missing"))?;

    let customer_name = {
        let joined = [
            row.billing_first_name.as_str(),
            row.billing_last_name.as_str(),
        ]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
        let joined = joined.trim().to_string();
        if !joined.is_empty() {
            joined
        } else if !row.billing_first_name.is_empty() {
            row.billing_first_name.clone()
        } else {
            "Unknown".to_string()
        }
    };

    let mut customer_id: Option<String> = None;
    if !row.billing_phone.is_empty()
        && let Some(normalized) = normalize_or_fallback(&row.billing_phone)
    {
        if let Some(found) = maps.customer_phone.get(&normalized) {
            customer_id = Some(found.clone());
            summary.customers_found += 1;
        } else {
            let id = find_or_create_customer(ctx, &row.billing_phone, &customer_name).await?;
            maps.customer_phone.insert(normalized, id.clone());
            customer_id = Some(id);
            summary.customers_created += 1;
        }
    }

    let title_lower = row.payment_method_title.to_lowercase();
    let is_cod = row.payment_method == "cod"
        || title_lower.contains("cash on delivery")
        || title_lower.contains("cod");
    let (payment_option, mut payment_status) = if is_cod {
        (
            "CASH_ON_DELIVERY",
            if row.status == "completed" {
                "PAID"
            } else {
                "UNPAID"
            },
        )
    } else {
        (
            "FULL_PAYMENT",
            if row.status == "completed" {
                "PAID"
            } else {
                "PAYMENT_PENDING"
            },
        )
    };
    if row.status == "cancelled" {
        payment_status = "CANCELLED";
    }

    let mut shipping = serde_json::Map::new();
    for (key, value) in [
        ("address1", &row.shipping_address_1),
        ("address2", &row.shipping_address_2),
        ("city", &row.shipping_city),
        ("state", &row.shipping_state),
        ("postcode", &row.shipping_postcode),
        ("country", &row.shipping_country),
        ("firstName", &row.shipping_first_name),
        ("lastName", &row.shipping_last_name),
        ("phone", &row.shipping_phone),
    ] {
        if !value.is_empty() {
            shipping.insert(key.to_string(), json!(value));
        }
    }
    let mut billing = serde_json::Map::new();
    for (key, value) in [
        ("address1", &row.billing_address_1),
        ("address2", &row.billing_address_2),
        ("city", &row.billing_city),
        ("state", &row.billing_state),
        ("postcode", &row.billing_postcode),
        ("country", &row.billing_country),
    ] {
        if !value.is_empty() {
            billing.insert(key.to_string(), json!(value));
        }
    }

    let order_date = parse_js_date(&row.order_date).unwrap_or_else(time::OffsetDateTime::now_utc);
    let mut timeline = vec![json!({
        "status": row.status.to_uppercase(),
        "timestamp": iso_millis(order_date),
        "note": format!("Imported from WooCommerce (Order #{})", row.order_id),
        "type": "import",
    })];
    timeline.extend(parse_order_notes(&row.order_notes));
    timeline.sort_by(|a, b| {
        a["timestamp"]
            .as_str()
            .unwrap_or_default()
            .cmp(b["timestamp"].as_str().unwrap_or_default())
    });

    let mut discount_total = row.discount_total.abs();
    if row.fee_total < 0.0 {
        discount_total += row.fee_total.abs();
    }

    let shipping_address = json!({"shipping": shipping, "billing": billing});
    let opt = |s: &String| -> Option<String> { if s.is_empty() { None } else { Some(s.clone()) } };
    let guest_name = if customer_id.is_none() {
        Some(customer_name.clone())
    } else {
        None
    };
    let guest_phone = if customer_id.is_none() {
        opt(&row.billing_phone)
    } else {
        None
    };
    let first_name = if !row.shipping_first_name.is_empty() {
        Some(row.shipping_first_name.clone())
    } else {
        customer_name
            .split(' ')
            .next()
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let last_name = if !row.shipping_last_name.is_empty() {
        Some(row.shipping_last_name.clone())
    } else {
        let rest = customer_name
            .split(' ')
            .skip(1)
            .collect::<Vec<_>>()
            .join(" ");
        if rest.is_empty() { None } else { Some(rest) }
    };
    let country = if row.shipping_country.is_empty() {
        "BD".to_string()
    } else {
        row.shipping_country.clone()
    };
    let items: Vec<(Option<String>, Option<String>, i64, f64)> = row
        .items
        .iter()
        .map(|item| {
            let sku_lower = item.sku.trim().to_lowercase();
            let name_lower = item.name.trim().to_lowercase();
            let (mut product_id, mut variant_id) = (None, None);
            if !sku_lower.is_empty()
                && let Some((vid, pid)) = maps.variant_sku.get(&sku_lower)
            {
                product_id = Some(pid.clone());
                variant_id = Some(vid.clone());
            } else if !sku_lower.is_empty()
                && let Some(pid) = maps.product_sku.get(&sku_lower)
            {
                product_id = Some(pid.clone());
            } else if !name_lower.is_empty()
                && let Some(pid) = maps.product_name.get(&name_lower)
            {
                product_id = Some(pid.clone());
            }
            (product_id, variant_id, item.quantity, item.price)
        })
        .collect();

    let (subtotal, shipping_charge, total) =
        (row.order_subtotal, row.shipping_total, row.order_total);
    let customer_notes = opt(&row.customer_note);
    let customer_email = opt(&row.billing_email);
    let customer_phone = opt(&row.billing_phone);
    let city = opt(&row.shipping_city);
    let state = opt(&row.shipping_state);
    let zip = opt(&row.shipping_postcode);
    let timeline_json = json!(timeline);
    // Node $transaction: order + items atomically.
    ctx.run(|conn| {
        Box::pin(async move {
            let order_id: String = sqlx::query_scalar(
                r#"INSERT INTO "Order"
                     (tenant_id, id, "displayId", "customerId", "statusId",
                      subtotal, "shippingCharge", discount, "discountType",
                      total, "shippingAddress", "customerNotes", "guestName",
                      "guestPhone", "customerEmail", "customerPhone",
                      "customerFirstName", "customerLastName", "customerCity",
                      "customerState", "customerZip", "customerCountry",
                      "paymentOptionType", "paymentStatus", "viewToken",
                      timeline, "createdAt", "updatedAt")
                   VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,'flat',$9,$10,$11,$12,
                     $13,$14,$15,$16,$17,$18,$19,$20,$21,
                     $22::"PaymentOptionType",$23::"PaymentStatus",$24,$25,
                     $26,now())
                   RETURNING id"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&display_id)
            .bind(&customer_id)
            .bind(&status_id)
            .bind(dec(subtotal))
            .bind(dec(shipping_charge))
            .bind(dec(discount_total))
            .bind(dec(total))
            .bind(&shipping_address)
            .bind(&customer_notes)
            .bind(&guest_name)
            .bind(&guest_phone)
            .bind(&customer_email)
            .bind(&customer_phone)
            .bind(&first_name)
            .bind(&last_name)
            .bind(&city)
            .bind(&state)
            .bind(&zip)
            .bind(&country)
            .bind(payment_option)
            .bind(payment_status)
            .bind(Uuid::new_v4().to_string())
            .bind(&timeline_json)
            .bind(order_date)
            .fetch_one(&mut *conn)
            .await?;
            for (product_id, variant_id, quantity, price) in &items {
                sqlx::query(
                    r#"INSERT INTO "OrderItem"
                         (tenant_id, id, "orderId", "productId", "variantId",
                          quantity, price, "createdAt")
                       VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,now())"#,
                )
                .bind(t)
                .bind(Uuid::new_v4().to_string())
                .bind(&order_id)
                .bind(product_id)
                .bind(variant_id)
                .bind(quantity)
                .bind(dec(*price))
                .execute(&mut *conn)
                .await?;
            }
            Ok(())
        })
    })
    .await?;
    summary.orders_imported += 1;
    Ok(())
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn line_item_field() {
        let item =
            parse_line_item_field("name:Panjabi|sku:PNJ-1|quantity:2|total:1000|sub_total:1000")
                .unwrap();
        assert_eq!(item.sku, "PNJ-1");
        assert_eq!(item.quantity, 2);
        assert_eq!(item.price, 500.0);
        assert!(parse_line_item_field("sku:X|quantity:1").is_none());
    }

    #[test]
    fn dates_and_notes() {
        let dt = parse_js_date("2024-03-01 10:30:00").unwrap();
        assert_eq!(iso_millis(dt), "2024-03-01T10:30:00.000Z");
        assert!(parse_js_date("garbage").is_none());
        let notes = parse_order_notes(
            "content:Called customer|date:2024-03-02 09:00:00|added_by:admin||content:System note",
        );
        assert_eq!(notes.len(), 2);
        assert_eq!(notes[0]["type"], "staff");
        assert_eq!(notes[1]["type"], "system");
    }

    #[test]
    fn float_int_quirks() {
        assert_eq!(parse_float(Some("1,200.50")), 1200.5);
        assert_eq!(parse_float(Some("abc")), 0.0);
        assert_eq!(parse_int(Some("2.5"), 1), 25);
        assert_eq!(parse_int(None, 1), 1);
    }
}
