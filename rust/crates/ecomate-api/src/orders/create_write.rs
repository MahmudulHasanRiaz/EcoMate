//! Order-create write legs 7-27 (shipping, coupon/manual discount,
//! counter mint, order/items insert, lead supersede/convert,
//! partial payment, coupon usage, managed-stock reserve, telemetry,
//! SKU freeze). Auto-discount ALL-scope evaluate (legs 8/9),
//! attribution snapshot (leg 14), DiscountApplication rows (leg 22).
//! Scoped/cart-line discounts, session-fallback attribution,
//! tracking remain — see ORDERS-COVERAGE.md. Leg 23 physical
//! allocation (INVENTORY_CONTROLLED, IM on) lives in
//! create_physical.rs.

use std::collections::HashMap;
use std::str::FromStr;

use ecomate_core::error::HttpError;
use ecomate_domain::orders::{
    AttributionInput, CouponType, build_attribution_snapshot, dhaka_date_str, display_id,
    effective_discount, normalize_phone, payment_status, round_money, split_name,
};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::create::{OrderActor, Prepared};
use super::create_leads;
use super::create_physical::{
    PhysicalKey, inventory_management_enabled, reserve_physical, should_allocate_physical,
};
use super::create_pricing;
use super::create_repo as repo;
use super::create_response;
use super::create_stock;
use super::create_tx::Line;
use crate::website_commerce;

pub(super) fn bad(m: impl Into<String>) -> HttpError {
    HttpError::bad_request(m)
}
pub(super) fn dec_str(s: &str) -> Result<Decimal, HttpError> {
    Decimal::from_str(s).map_err(repo::internal)
}
pub(super) fn persist(v: Decimal) -> String {
    round_money(v).to_string()
}
pub(super) const NOW: &str = "(now() AT TIME ZONE 'UTC')";

#[allow(clippy::too_many_arguments)]
pub(super) async fn write_order(
    conn: &mut PgConnection,
    tid: &str,
    prep: &Prepared,
    actor: &OrderActor,
    client_ip: &str,
    user_agent: &str,
    lines: &[Line],
    subtotal: Decimal,
    product_map: &HashMap<String, repo::ProductRow>,
    combo_map: &HashMap<String, repo::ComboRow>,
) -> Result<Value, HttpError> {
    let dto = &prep.dto;
    let (shipping, shipping_overridden) =
        create_pricing::resolve_shipping(&mut *conn, tid, prep, subtotal).await?;
    // Legs 8/9: auto-discount evaluate, ALL-scope rules (same maths
    // as POST /api/discounts/evaluate). Scoped/cart-line rules,
    // excludeSaleItems, firstOrderOnly and combineWithCoupon legs
    // remain (named in ORDERS-COVERAGE.md).
    let quantity: i64 = dto.items.iter().map(|i| i.quantity).sum();
    let discount_rules: Vec<Value> = sqlx::query_scalar(
        "SELECT row_to_json(d) FROM \"Discount\" d \
         WHERE d.tenant_id = $1::uuid AND d.\"isActive\" = true \
           AND (d.\"startsAt\" IS NULL OR d.\"startsAt\" <= now()) \
           AND (d.\"endsAt\" IS NULL OR d.\"endsAt\" >= now()) \
         ORDER BY d.\"createdAt\" ASC",
    )
    .bind(tid)
    .fetch_all(&mut *conn)
    .await
    .map_err(repo::internal)?;
    fn rule_dec(rule: &Value, key: &str) -> Decimal {
        match &rule[key] {
            Value::String(s) => Decimal::from_str(s).unwrap_or(Decimal::ZERO),
            Value::Number(n) => Decimal::from_str(&n.to_string()).unwrap_or(Decimal::ZERO),
            _ => Decimal::ZERO,
        }
    }
    let mut auto_discount = Decimal::ZERO;
    let mut applied_discounts: Vec<(String, Decimal)> = Vec::new();
    for rule in &discount_rules {
        if rule["scope"].as_str() != Some("ALL") {
            continue;
        }
        if subtotal < rule_dec(rule, "minOrderAmount") {
            continue;
        }
        if quantity < rule["minQuantity"].as_i64().unwrap_or(0) {
            continue;
        }
        let value = rule_dec(rule, "value");
        let mut amount = if rule["type"].as_str() == Some("PERCENTAGE") {
            round_money(subtotal * value / Decimal::from(100))
        } else {
            value
        };
        let cap = rule_dec(rule, "maxDiscountAmount");
        if cap > Decimal::ZERO && amount > cap {
            amount = cap;
        }
        let remaining = (subtotal - auto_discount).max(Decimal::ZERO);
        if amount > remaining {
            amount = remaining;
        }
        if amount > Decimal::ZERO
            && let Some(id) = rule["id"].as_str()
        {
            auto_discount += amount;
            applied_discounts.push((id.to_string(), amount));
        }
    }
    let discount_base = (subtotal - auto_discount).max(Decimal::ZERO);
    // Legs 10-12: coupon FOR UPDATE or staff manual discount.
    let mut eff_discount = Decimal::ZERO;
    let mut eff_type = "flat".to_string();
    let mut eff_monetary = Decimal::ZERO;
    let mut coupon_id: Option<String> = None;
    if let Some(code) = &dto.coupon_code {
        let row = repo::coupon_for_update(&mut *conn, tid, code, prep.website.is_some())
            .await?
            .ok_or_else(|| bad("Coupon not found"))?;
        // Phase 4 coupon scope (NULL = all websites), enforced
        // server-side from the resolved website, never DTO.
        let coupon_website: Option<Uuid> = row.try_get("website_id").ok().flatten();
        if !website_commerce::coupon_allowed(coupon_website, prep.website.as_ref()) {
            return Err(bad("Coupon is not valid for this website"));
        }
        if !row.get::<bool, _>("isActive") {
            return Err(bad("Coupon is no longer active"));
        }
        let max_uses: Option<i64> = row.try_get("maxUses").ok().flatten();
        let used: i64 = row.get("usedCount");
        if let Some(m) = max_uses
            && used >= m
        {
            return Err(bad("Coupon usage limit reached"));
        }
        if row.get::<bool, _>("expired") {
            return Err(bad("Coupon has expired"));
        }
        if row.get::<bool, _>("not_started") {
            return Err(bad("Coupon is not yet active"));
        }
        let min_order: Option<String> = row.try_get("minOrderValue").ok().flatten();
        if let Some(min) = &min_order
            && subtotal < dec_str(min)?
        {
            return Err(bad(format!(
                "Minimum order value of {min} required for this coupon"
            )));
        }
        let customer_key = dto.customer_id.clone().or_else(|| {
            dto.guest_phone
                .as_deref()
                .and_then(normalize_phone)
                .map(|n| format!("guest:{n}"))
        });
        let cid: String = row.get("id");
        let max_per: Option<i64> = row.try_get("maxUsesPerCustomer").ok().flatten();
        if let (Some(key), Some(m)) = (&customer_key, max_per) {
            let n: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM \"CouponUsage\" cu WHERE cu.tenant_id = $1::uuid \
                 AND cu.\"couponId\" = $2 AND cu.\"userId\" = $3",
            )
            .bind(tid)
            .bind(&cid)
            .bind(key)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::internal)?;
            if n >= m {
                return Err(bad("Per-customer usage limit reached for this coupon"));
            }
        }
        let raw = dec_str(&row.get::<String, _>("value"))?;
        let kind = if row.get::<String, _>("type") == "percentage" {
            CouponType::Percentage
        } else {
            CouponType::Flat
        };
        let cap = row
            .try_get::<Option<String>, _>("percentageCap")
            .ok()
            .flatten()
            .map(|s| dec_str(&s))
            .transpose()?;
        let (v, monetary) = effective_discount(kind, raw, cap, discount_base);
        eff_discount = v;
        eff_monetary = monetary;
        eff_type = if kind == CouponType::Percentage {
            "percentage".into()
        } else {
            "flat".into()
        };
        coupon_id = Some(cid);
    } else if prep.is_staff
        && let Some(d) = &dto.discount
    {
        let disc = dec_str(&d.to_string())?;
        if disc > Decimal::ZERO {
            let kind = if dto.discount_type.as_deref() == Some("percentage") {
                CouponType::Percentage
            } else {
                CouponType::Flat
            };
            let (v, monetary) = effective_discount(kind, disc, None, discount_base);
            eff_discount = v;
            eff_monetary = monetary;
            eff_type = if kind == CouponType::Percentage {
                "percentage".into()
            } else {
                "flat".into()
            };
        }
    }
    // Leg 13: total + partial bounds.
    let total = (subtotal + shipping - auto_discount - eff_monetary).max(Decimal::ZERO);
    let partial = dto
        .partial_amount
        .as_ref()
        .map(|n| dec_str(&n.to_string()))
        .transpose()?;
    if dto.payment_option_type.as_deref() == Some("PARTIAL_PAYMENT")
        && let Some(p) = partial
        && (p <= Decimal::ZERO || p > total)
    {
        return Err(bad(
            "Partial payment amount must be greater than 0 and not exceed the order total",
        ));
    }
    // Leg 14 snapshot fields + attribution snapshot (payload signals;
    // journey-session fallback/resolved legs remain).
    let attribution_snapshot = build_attribution_snapshot(&AttributionInput {
        attribution: dto.attribution.as_ref(),
        device: dto.attribution.as_ref().and_then(|a| a.get("device")),
        session_token: dto.tracking_session_id.as_deref(),
        ip: if client_ip.is_empty() {
            None
        } else {
            Some(client_ip)
        },
        user_agent: if user_agent.is_empty() {
            None
        } else {
            Some(user_agent)
        },
        session: None,
        resolved: None,
        session_started_at_ms: None,
        attribution_window_days: None,
        now_ms: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
        now_iso: time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default(),
    });
    let addr = dto.shipping_address.clone().unwrap_or_else(|| json!({}));
    let addr_str = |k: &str| addr.get(k).and_then(Value::as_str).map(String::from);
    let email = dto
        .guest_email
        .clone()
        .or_else(|| prep.linked.as_ref().and_then(|l| l.email.clone()))
        .or_else(|| {
            if prep.is_customer {
                actor.email.clone()
            } else {
                None
            }
        });
    let phone = dto
        .guest_phone
        .clone()
        .or_else(|| prep.linked.as_ref().and_then(|l| l.phone.clone()))
        .or_else(|| {
            if prep.is_customer {
                actor.phone.clone()
            } else {
                None
            }
        });
    let (first, last) = match &dto.guest_name {
        Some(n) => {
            let (f, l) = split_name(n);
            (Some(f), Some(l))
        }
        None => (
            prep.linked
                .as_ref()
                .and_then(|l| l.first_name.clone())
                .or_else(|| {
                    if prep.is_customer {
                        actor.first_name.clone()
                    } else {
                        None
                    }
                }),
            prep.linked
                .as_ref()
                .and_then(|l| l.last_name.clone())
                .or_else(|| {
                    if prep.is_customer {
                        actor.last_name.clone()
                    } else {
                        None
                    }
                }),
        ),
    };
    // Leg 15: channel defaults + showroom resolve (canonical mapper
    // remaining; dto-provided values pass through).
    let sales_channel = dto
        .sales_channel
        .clone()
        .unwrap_or_else(|| "WEBSITE".into());
    let (source_slug, source_entity) = resolve_source_slug(
        &mut *conn,
        dto.source_type.as_deref(),
        dto.source_slug.as_deref(),
        dto.source_entity.clone(),
    )
    .await?;
    let mut showroom_id: Option<String> = None;
    if let Some(sid) = &dto.showroom_id {
        let row = sqlx::query(
            "SELECT w.id FROM \"Warehouse\" w WHERE w.tenant_id = $1::uuid AND w.id = $2 \
             AND w.type = 'showroom' LIMIT 1",
        )
        .bind(tid)
        .bind(sid)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::internal)?;
        showroom_id = row.map(|r| r.get("id"));
    }
    // Leg 16: mint displayId LAST.
    let now_unix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let date_str = dhaka_date_str(now_unix);
    let seq = repo::mint_counter(&mut *conn, tid, &date_str).await?;
    let display = display_id(&date_str, seq);
    let pay_status = payment_status(
        dto.payment_option_type.as_deref(),
        prep.is_staff,
        partial,
        total,
    );
    let timeline = json!([{
        "status": prep.status_name,
        "timestamp": time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_default(),
        "note": "Order created",
        "performedBy": actor.email.clone().unwrap_or_else(|| "Customer".into()),
    }]);
    let mut shipping_addr = addr.clone();
    if let Some(obj) = shipping_addr.as_object_mut() {
        obj.insert("district".into(), json!(dto.district));
        obj.insert("thana".into(), json!(dto.thana));
    }
    // Leg 17: order + items insert.
    let order_id = Uuid::new_v4().to_string();
    let shipping_cost = dto
        .shipping_cost
        .as_ref()
        .map(|n| dec_str(&n.to_string()))
        .transpose()?;
    // Phase 4/7 order source-website tag. Name/logo snapshots
    // survive rename/delete (invoice/packing source identity).
    // Logo = the website's store_logo, else General store_logo;
    // empty = NULL. POS/manual (staff) orders have no website
    // context, so their invoice keeps the General identity and
    // stays distinct.
    //
    // Tagging is NOT commerce-flag gated (2026-12-29 staging
    // COD 500): with WEBSITE_COMMERCE_ENABLED off the insert
    // omitted every website column and hit a legacy NOT NULL
    // storefront_id on the staging orders relation. A checkout
    // order now always carries its source website: the
    // resolved host identity, else the tenant's deterministic
    // default website (Phase 1 id, md5(tenant||':default-
    // website')) with the General store_name as snapshot.
    // Foundation DDL is boot-gated (db-migrate force-included
    // in deploys), so the columns exist wherever this runs.
    let tag_website: Option<website_commerce::WebsiteResolveContext> =
        match (&prep.order_website, prep.is_staff) {
            (Some(site), _) => Some(site.clone()),
            (None, true) => None,
            (None, false) => {
                let (default_id, store_name): (Uuid, Option<String>) = sqlx::query_as(
                    "SELECT md5($1 || ':default-website')::uuid, \
                         (SELECT NULLIF(value, '') FROM \"SystemSetting\" \
                           WHERE tenant_id = $1::uuid AND key = 'store_name')",
                )
                .bind(tid)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::map_pg)?;
                Some(website_commerce::WebsiteResolveContext::new(
                    default_id, store_name,
                ))
            }
        };
    let website_logo: Option<String> = match &tag_website {
        Some(site) => sqlx::query_scalar::<_, Option<String>>(
            "SELECT COALESCE( \
               (SELECT NULLIF(value, '') FROM \"WebsiteSetting\" \
                 WHERE tenant_id = $1::uuid AND website_id = $2::uuid \
                   AND key = 'store_logo'), \
               (SELECT NULLIF(value, '') FROM \"SystemSetting\" \
                 WHERE tenant_id = $1::uuid AND key = 'store_logo'))",
        )
        .bind(tid)
        .bind(site.website_id)
        .fetch_one(&mut *conn)
        .await
        .map_err(repo::map_pg)?,
        None => None,
    };
    let (website_cols, website_vals) = if tag_website.is_some() {
        (
            ", website_id, website_name_snapshot, website_logo_snapshot",
            ",$50::uuid,$51,$52",
        )
    } else {
        ("", "")
    };
    // selectedShippingOptionId is FK-bound on insert but only
    // validated in options mode (resolve_shipping). A stale or
    // synthetic option id on a free-delivery landing / auto-
    // district order reached the insert unchecked and died
    // P2003 "Referenced record not found". Bind it only when
    // the row exists for this tenant; options mode already
    // rejected unavailable options above, so dropping an
    // unknown id here never changes the derived charge.
    let selected_shipping_option_id: Option<String> = match &dto.selected_shipping_option_id {
        Some(id) => sqlx::query_scalar::<_, String>(
            "SELECT so.id FROM \"ShippingOption\" so \
                 WHERE so.tenant_id = $1::uuid AND so.id = $2 LIMIT 1",
        )
        .bind(tid)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::internal)?,
        None => None,
    };
    let order_query = sqlx::query(sqlx::AssertSqlSafe(format!(
        "INSERT INTO \"Order\" (tenant_id, id, \"displayId\", \"customerId\", \"statusId\", \
         subtotal, \"shippingCharge\", \"shippingChargeOverridden\", \"selectedShippingOptionId\", \
         discount, \"discountType\", \"autoDiscount\", total, \"viewToken\", \"shippingAddress\", \
         \"customerNotes\", \"officeNotes\", \"billingAddress\", source, \"salesChannel\", \
         \"sourcePlatform\", \"sourceType\", \"sourceEntity\", channel, \"channelEntity\", \
         \"sourceSlug\", \"acquisitionType\", \"channelMappedAt\", \"showroomId\", \
         \"trackingSessionId\", \"ipAddress\", \"userAgent\", \"guestName\", \"guestPhone\", \
         \"secondaryPhone\", \"customerEmail\", \"customerPhone\", \"customerFirstName\", \
         \"customerLastName\", \"customerCity\", \"customerState\", \"customerZip\", \
         \"customerCountry\", \"paymentOptionType\", \"paymentStatus\", \"shippingCost\", \
         \"shippingCostSource\", \"partialAmount\", timeline, \"paymentProof\", \
         \"ingestFlags\", \"createdAt\", \"updatedAt\", \"idempotencyKey\"{website_cols}) \
         VALUES ($1::uuid,$2,$3,$4,$5,$6::numeric,$7::numeric,$8,$9,$10::numeric,$11,$12::numeric, \
         $13::numeric,$14,$15::jsonb,$16,$17,$18::jsonb,$19::\"OrderSource\", \
         $20::\"SalesChannel\",$21,$22,$23,$24::\"SalesChannelV2\",$25,$26, \
         $27::\"AcquisitionType\",{NOW},$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40, \
         $41,$42,$43::\"PaymentOptionType\",$44::\"PaymentStatus\",$45::numeric,$46, \
         $47::numeric,$48::jsonb,'{{}}'::jsonb,'{{}}'::text[],{NOW},{NOW},$49{website_vals})"
    )))
    .bind(tid)
    .bind(&order_id)
    .bind(&display)
    .bind(&dto.customer_id)
    .bind(&prep.status_id)
    .bind(persist(subtotal))
    .bind(persist(shipping))
    .bind(shipping_overridden)
    .bind(&selected_shipping_option_id)
    .bind(persist(eff_discount))
    .bind(&eff_type)
    .bind(persist(auto_discount))
    .bind(persist(total))
    .bind(Uuid::new_v4().to_string())
    .bind(shipping_addr.to_string())
    .bind(&dto.customer_notes)
    .bind(&prep.office_notes)
    .bind(
        dto.billing_address
            .clone()
            .unwrap_or_else(|| json!({}))
            .to_string(),
    )
    .bind(if prep.is_staff { "MANUAL" } else { "ECOMMERCE" })
    .bind(&sales_channel)
    .bind(&dto.source_platform)
    .bind(&dto.source_type)
    .bind(&source_entity)
    .bind(&dto.channel)
    .bind(&dto.channel_entity)
    .bind(&source_slug)
    .bind(&dto.acquisition_type)
    .bind(&showroom_id)
    .bind(&dto.tracking_session_id)
    .bind(if client_ip.is_empty() {
        None
    } else {
        Some(client_ip)
    })
    .bind(if user_agent.is_empty() {
        None
    } else {
        Some(user_agent)
    })
    .bind(&dto.guest_name)
    .bind(&dto.guest_phone)
    .bind(&dto.secondary_phone)
    .bind(&email)
    .bind(&phone)
    .bind(&first)
    .bind(&last)
    .bind(addr_str("city").or_else(|| addr_str("district")))
    .bind(addr_str("state").or_else(|| addr_str("division")))
    .bind(
        addr_str("zip")
            .or_else(|| addr_str("zipCode"))
            .or_else(|| addr_str("postalCode"))
            .or_else(|| addr_str("postcode")),
    )
    .bind(addr_str("country").unwrap_or_else(|| "BD".into()))
    .bind(&dto.payment_option_type)
    .bind(pay_status)
    .bind(shipping_cost.map(persist))
    .bind(shipping_cost.map(|_| {
        dto.shipping_cost_source
            .clone()
            .unwrap_or_else(|| "manual".into())
    }))
    .bind(
        if dto.payment_option_type.as_deref() == Some("PARTIAL_PAYMENT") {
            partial.map(persist)
        } else {
            None
        },
    )
    .bind(timeline.to_string())
    .bind(&dto.idempotency_key);
    let order_query = match &tag_website {
        Some(site) => order_query
            .bind(site.website_id)
            .bind(site.website_name.clone())
            .bind(website_logo.clone()),
        None => order_query,
    };
    order_query
        .execute(&mut *conn)
        .await
        .map_err(repo::map_pg)?;
    if let Some(snapshot) = &attribution_snapshot {
        sqlx::query(
            "UPDATE \"Order\" SET attribution = $3::jsonb \
             WHERE tenant_id = $1::uuid AND id = $2",
        )
        .bind(tid)
        .bind(&order_id)
        .bind(snapshot.to_string())
        .execute(&mut *conn)
        .await
        .map_err(repo::map_pg)?;
    }
    // Leg 22: DiscountApplication rows for applied auto-discounts.
    for (discount_id, amount) in &applied_discounts {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO \"DiscountApplication\" \
             (tenant_id, id, \"discountId\", \"orderId\", amount, \"createdAt\") \
             VALUES ($1::uuid,$2,$3,$4,$5::numeric,{NOW})"
        )))
        .bind(tid)
        .bind(Uuid::new_v4().to_string())
        .bind(discount_id)
        .bind(&order_id)
        .bind(persist(*amount))
        .execute(&mut *conn)
        .await
        .map_err(repo::map_pg)?;
    }
    let mut item_ids: Vec<String> = vec![];
    for (item, line) in dto.items.iter().zip(lines) {
        let item_id = Uuid::new_v4().to_string();
        let manual = item.is_manual == Some(true);
        let (cost_snapshot, cost_type): (Option<String>, Option<String>) = if manual {
            match &item.cost {
                Some(c) => (
                    Some(persist(dec_str(&c.to_string())?)),
                    Some("actual".into()),
                ),
                None => (Some(persist(line.price)), Some("not_set".into())),
            }
        } else {
            (None, None)
        };
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "INSERT INTO \"OrderItem\" (tenant_id, id, \"orderId\", \"productId\", \"variantId\", \
             \"comboId\", \"comboSelection\", quantity, price, \"costSnapshot\", \"costType\", \
             \"isManual\", \"manualName\", customization, \"addonAmount\", \
             \"addonCostAmount\", \"createdAt\") \
             VALUES ($1::uuid,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::numeric,$10::numeric,$11,$12,$13, \
             $14::jsonb,$15::numeric,$16::numeric,{NOW})"
        )))
        .bind(tid)
        .bind(&item_id)
        .bind(&order_id)
        .bind(&line.product_id)
        .bind(&line.variant_id)
        .bind(&line.combo_id)
        .bind(
            item.combo_selection
                .as_ref()
                .map(|s| serde_json::to_string(s).unwrap_or_default()),
        )
        .bind(item.quantity)
        .bind(persist(line.price))
        .bind(&cost_snapshot)
        .bind(&cost_type)
        .bind(manual)
        .bind(if manual {
            Some(
                item.manual_name
                    .clone()
                    .unwrap_or_default()
                    .trim()
                    .to_string(),
            )
        } else {
            None
        })
        .bind(
            line.customization
                .as_ref()
                .map(|s| serde_json::to_string(s).unwrap_or_default()),
        )
        .bind(persist(line.addon_amount))
        .bind(persist(line.addon_cost_amount))
        .execute(&mut *conn)
        .await
        .map_err(repo::map_pg)?;
        item_ids.push(item_id);
    }
    create_leads::post_insert(
        conn,
        tid,
        prep,
        actor,
        &order_id,
        &phone,
        partial,
        &coupon_id,
        eff_monetary,
    )
    .await?;
    // Leg 23: stock reserve (managed) + combo component snapshots
    // + INVENTORY_CONTROLLED physical allocation (IM on only).
    let mut im_enabled: Option<bool> = None;
    for (idx, item) in dto.items.iter().enumerate() {
        if item.is_manual == Some(true) {
            continue;
        }
        if let Some(combo_id) = &item.combo_id {
            let combo = combo_map.get(combo_id).ok_or_else(HttpError::internal)?;
            for sub in &combo.components {
                let resolved_variant = sub.variant_id.clone().or_else(|| {
                    item.combo_selection
                        .as_ref()
                        .and_then(|s| s.get(&sub.product_id).cloned())
                });
                let total_qty = sub.quantity * item.quantity;
                let snapshot_id = Uuid::new_v4().to_string();
                sqlx::query(sqlx::AssertSqlSafe(format!(
                    "INSERT INTO \"OrderItemComboComponent\" (tenant_id, id, \"orderItemId\", \
                     \"comboItemId\", \"productId\", \"variantId\", \"unitQuantity\", \"totalQuantity\", \
                     \"managedStockReserved\", \"managedStockDeducted\", \"createdAt\", \"updatedAt\") \
                     VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,false,false,{NOW},{NOW})"
                )))
                .bind(tid)
                .bind(&snapshot_id)
                .bind(&item_ids[idx])
                .bind(&sub.combo_item_id)
                .bind(&sub.product_id)
                .bind(&resolved_variant)
                .bind(sub.quantity)
                .bind(total_qty)
                .execute(&mut *conn)
                .await
                .map_err(repo::map_pg)?;
                if sub.availability_mode.as_deref() == Some("MANAGED_STOCK") && sub.manage_stock {
                    create_stock::reserve_managed(
                        conn,
                        tid,
                        &sub.product_id,
                        resolved_variant.as_deref(),
                        total_qty,
                        &display,
                        &order_id,
                    )
                    .await?;
                    sqlx::query(sqlx::AssertSqlSafe(format!(
                        "UPDATE \"OrderItemComboComponent\" occ SET \"managedStockReserved\" = true, \
                         \"updatedAt\" = {NOW} WHERE occ.tenant_id = $1::uuid AND occ.id = $2"
                    )))
                    .bind(tid)
                    .bind(&snapshot_id)
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::internal)?;
                } else if sub.availability_mode.as_deref() == Some("INVENTORY_CONTROLLED") {
                    let im = match im_enabled {
                        Some(v) => v,
                        None => {
                            let v = inventory_management_enabled(conn, tid).await?;
                            im_enabled = Some(v);
                            v
                        }
                    };
                    if should_allocate_physical(sub.availability_mode.as_deref(), im) {
                        reserve_physical(
                            conn,
                            tid,
                            &order_id,
                            PhysicalKey::ComboComponent(&snapshot_id),
                            &sub.product_id,
                            resolved_variant.as_deref(),
                            total_qty,
                            Some(sub.product_name.as_deref().unwrap_or(&sub.product_id)),
                        )
                        .await?;
                    }
                }
            }
        } else {
            let line = &lines[idx];
            let product = line
                .product_id
                .as_ref()
                .and_then(|pid| product_map.get(pid));
            match product.map(|p| p.availability_mode.as_str()) {
                Some("MANAGED_STOCK") if product.map(|p| p.manage_stock).unwrap_or(false) => {
                    create_stock::reserve_managed(
                        conn,
                        tid,
                        line.product_id.as_deref().unwrap_or_default(),
                        line.variant_id.as_deref(),
                        item.quantity,
                        &display,
                        &order_id,
                    )
                    .await?;
                    sqlx::query(
                        "UPDATE \"OrderItem\" oi SET \"managedStockReserved\" = true \
                         WHERE oi.tenant_id = $1::uuid AND oi.id = $2",
                    )
                    .bind(tid)
                    .bind(&item_ids[idx])
                    .execute(&mut *conn)
                    .await
                    .map_err(repo::internal)?;
                }
                Some("INVENTORY_CONTROLLED") => {
                    let im = match im_enabled {
                        Some(v) => v,
                        None => {
                            let v = inventory_management_enabled(conn, tid).await?;
                            im_enabled = Some(v);
                            v
                        }
                    };
                    if should_allocate_physical(Some("INVENTORY_CONTROLLED"), im) {
                        reserve_physical(
                            conn,
                            tid,
                            &order_id,
                            PhysicalKey::Item(&item_ids[idx]),
                            line.product_id.as_deref().unwrap_or_default(),
                            line.variant_id.as_deref(),
                            item.quantity,
                            None,
                        )
                        .await?;
                    }
                }
                _ => {}
            }
        }
    }
    // Legs 25/26: customer telemetry (address sync remaining).
    if let Some(cid) = &dto.customer_id {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE \"CustomerProfile\" cp SET \"lastOrderAt\" = {NOW}, \"lastOrderIp\" = $3, \
             \"updatedAt\" = {NOW} WHERE cp.tenant_id = $1::uuid AND cp.id = $2 \
             AND (cp.\"lastOrderAt\" IS NULL OR cp.\"lastOrderAt\" < {NOW})"
        )))
        .bind(tid)
        .bind(cid)
        .bind(if client_ip.is_empty() {
            None
        } else {
            Some(client_ip)
        })
        .execute(&mut *conn)
        .await
        .map_err(repo::internal)?;
    }
    // Leg 27: SKU freeze from variant/product.
    sqlx::query(
        "UPDATE \"OrderItem\" oi SET \"skuSnapshot\" = COALESCE( \
           (SELECT v.sku FROM \"ProductVariant\" v \
            WHERE v.id = oi.\"variantId\" AND v.tenant_id = $1::uuid), p.sku) \
         FROM \"Product\" p \
         WHERE oi.tenant_id = $1::uuid AND oi.\"orderId\" = $2 AND oi.\"skuSnapshot\" IS NULL \
         AND p.id = oi.\"productId\" AND p.tenant_id = $1::uuid \
         AND COALESCE((SELECT v.sku FROM \"ProductVariant\" v \
            WHERE v.id = oi.\"variantId\" AND v.tenant_id = $1::uuid), p.sku) IS NOT NULL",
    )
    .bind(tid)
    .bind(&order_id)
    .execute(&mut *conn)
    .await
    .map_err(repo::internal)?;
    create_response::build_response(&mut *conn, tid, prep, lines, &item_ids, &order_id).await
}

/// Resolve Order sourceSlug/sourceEntity (see leg 15 comment in
/// write_order): landing slug -> sourceEntity, sourceSlug only
/// when the slug exists in the SourcePlatform FK lookup.
pub(super) async fn resolve_source_slug(
    conn: &mut PgConnection,
    source_type: Option<&str>,
    source_slug: Option<&str>,
    source_entity: Option<String>,
) -> Result<(Option<String>, Option<String>), HttpError> {
    // Order."sourceSlug" is FK-bound to the global "SourcePlatform"
    // lookup (facebook/instagram/...), but landing checkout sends
    // sourceType="landing" + sourceSlug=<landing slug> (gur-lover)
    // so resolve_shipping can read the published landing's
    // free-delivery flag. Binding the landing slug into the FK
    // column died P2003 "Referenced record not found" on every
    // landing COD order (still failing on b62cd1e after PR #70
    // fixed customer/shipping FKs). Landing identity belongs in
    // sourceEntity; sourceSlug binds only a slug that exists in
    // SourcePlatform (POS validate_source parity). Unknown
    // platform slugs are preserved in sourceEntity when empty,
    // never bound unchecked.

    let slug = source_slug
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let entity = source_entity.filter(|v| !v.trim().is_empty());
    Ok(match slug {
        None => (None, entity),
        Some(slug) if source_type == Some("landing") => {
            (None, entity.or(Some(slug)))
        }
        Some(slug) => {
            // Old DB without the lookup table has no FK either;
            // pass the slug through instead of failing checkout.
            let table: Option<String> =
                sqlx::query_scalar("SELECT to_regclass('\"SourcePlatform\"')::text")
                    .fetch_one(conn)
                    .await
                    .map_err(repo::internal)?;
            if table.is_none() {
                (Some(slug), entity)
            } else {
                let known: Option<String> = sqlx::query_scalar(
                    "SELECT slug FROM \"SourcePlatform\" WHERE slug = $1 LIMIT 1",
                )
                .bind(&slug)
                .fetch_optional(conn)
                .await
                .map_err(repo::internal)?;
                match known {
                    Some(slug) => (Some(slug), entity),
                    None => (None, entity.or(Some(slug))),
                }
            }
        }
    })
}

#[cfg(test)]
mod resolve_source_slug_pg_tests {
    use super::resolve_source_slug;
    use sqlx::Connection;

    /// Gur landing COD P2003 (b62cd1e, after PR #70): landing
    /// checkout sends sourceSlug="gur-lover", but Order.sourceSlug
    /// FKs to SourcePlatform(slug) where no such row exists.
    /// Resolver must move the landing slug to sourceEntity, keep
    /// known platform slugs, and never bind an unknown slug.
    #[tokio::test]
    #[ignore = "needs throwaway Postgres (rust-ci service)"]
    #[allow(clippy::expect_used)]
    async fn pg_landing_slug_never_binds_source_slug_fk() {
        let url = std::env::var("ECOMATE_MIGRATE_TEST_DATABASE_URL")
            .expect("ECOMATE_MIGRATE_TEST_DATABASE_URL must point at a throwaway Postgres");
        let schema = format!("source_slug_{}", uuid::Uuid::new_v4().simple());
        let mut conn = sqlx::PgConnection::connect(&url).await.expect("connect");
        for stmt in [
            format!("CREATE SCHEMA {schema}"),
            format!("SET search_path TO {schema}"),
            "CREATE TABLE \"SourcePlatform\" (slug text PRIMARY KEY)".to_string(),
            "INSERT INTO \"SourcePlatform\" VALUES ('facebook')".to_string(),
            // Legacy FK shape: order insert must accept resolver output.
            "CREATE TABLE \"Order\" (id text, \"sourceSlug\" text \
             REFERENCES \"SourcePlatform\"(slug), \"sourceEntity\" text)"
                .to_string(),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(stmt))
                .execute(&mut conn)
                .await
                .expect("setup");
        }
        let (slug, entity) =
            resolve_source_slug(&mut conn, Some("landing"), Some("gur-lover"), None)
                .await
                .expect("landing");
        assert_eq!(slug, None);
        assert_eq!(entity.as_deref(), Some("gur-lover"));
        sqlx::query("INSERT INTO \"Order\" VALUES ('o1',$1,$2)")
            .bind(&slug)
            .bind(&entity)
            .execute(&mut conn)
            .await
            .expect("landing order insert passes FK");
        let (slug, entity) =
            resolve_source_slug(&mut conn, Some("AD"), Some("facebook"), None)
                .await
                .expect("known platform");
        assert_eq!(slug.as_deref(), Some("facebook"));
        assert_eq!(entity, None);
        let (slug, entity) =
            resolve_source_slug(&mut conn, Some("AD"), Some("unknown-platform"), None)
                .await
                .expect("unknown platform");
        assert_eq!(slug, None);
        assert_eq!(entity.as_deref(), Some("unknown-platform"));
        sqlx::query(sqlx::AssertSqlSafe(format!("DROP SCHEMA {schema} CASCADE")))
            .execute(&mut conn)
            .await
            .expect("drop schema");
    }
}
