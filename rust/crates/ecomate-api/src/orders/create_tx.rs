//! Order-create transaction body legs 1-6 (actor GUCs, catalog
//! reads, validation + price resolution), then write_order legs
//! 7-27. Split from create (size rule).

use std::collections::{HashMap, HashSet};
use std::str::FromStr;
use std::sync::Arc;

use ecomate_core::error::HttpError;
use ecomate_db::{DbPool, TxOptions, with_tenant};
use ecomate_domain::orders::{managed_availability_error, resolve_customization};
use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::PgConnection;
use uuid::Uuid;

use super::create::{OrderActor, Prepared, bad, dec};
use super::create_repo as repo;
use super::handlers::ApiErr;

pub(super) struct Line {
    pub(super) price: Decimal,
    pub(super) product_id: Option<String>,
    pub(super) variant_id: Option<String>,
    pub(super) combo_id: Option<String>,
    pub(super) customization: Option<Value>,
    pub(super) addon_amount: Decimal,
    pub(super) addon_cost_amount: Decimal,
}

pub(super) async fn create_in_tx(
    db: Arc<DbPool>,
    tid: Uuid,
    tid_s: String,
    mut prep: Prepared,
    actor: OrderActor,
    client_ip: String,
    user_agent: String,
) -> Result<Value, HttpError> {
    let result = with_tenant(&db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            create_tx_body(
                &mut *conn,
                &tid_s,
                &mut prep,
                &actor,
                &client_ip,
                &user_agent,
            )
            .await
            .map_err(ApiErr)
        })
    })
    .await;
    result.map_err(|e: ApiErr| e.0)
}

async fn create_tx_body(
    conn: &mut PgConnection,
    tid: &str,
    prep: &mut Prepared,
    actor: &OrderActor,
    client_ip: &str,
    user_agent: &str,
) -> Result<Value, HttpError> {
    // Leg -1: idempotency lock + replay, before any write. A
    // concurrent submit with the same key blocks on the
    // advisory lock until this transaction commits, then
    // replays this order instead of inserting a duplicate.
    if let Some(key) = prep.dto.idempotency_key.clone()
        && let Some(order) =
            super::create_idempotency::lock_and_find_replay(&mut *conn, tid, &key).await?
    {
        return Ok(order);
    }
    // Leg 0: deferred customer writes, atomic with the order.
    // A failure anywhere below rolls these back too — no partial
    // customer survives a failed create.
    if let Some((phone, name, email)) = &prep.customer_writes.find_or_create {
        let id = super::create_customer::find_or_create_customer(
            &mut *conn,
            tid,
            phone,
            name,
            email.as_deref(),
        )
        .await?;
        prep.dto.customer_id = Some(id);
    }
    if let Some((guest_phone, desired_phone, name, email)) = &prep.customer_writes.ensure_profile
        && let Some(cid) = prep.dto.customer_id.clone()
    {
        super::create_customer::ensure_customer_profile(
            &mut *conn,
            tid,
            &cid,
            guest_phone.as_deref(),
            desired_phone,
            name,
            email.as_deref(),
        )
        .await?;
    }
    if let Some(secondary) = &prep.customer_writes.link_secondary
        && let Some(cid) = prep.dto.customer_id.clone()
    {
        super::create_customer::link_phone(&mut *conn, tid, &cid, secondary, "secondary").await?;
    }
    if let Some(phone) = &prep.customer_writes.link_additional_phone
        && let Some(cid) = prep.dto.customer_id.clone()
    {
        super::create_customer::link_phone(&mut *conn, tid, &cid, phone, "secondary").await?;
    }
    // Any customer_id reaching the order insert must have a
    // CustomerProfile row (Order.customerId / CustomerAddress
    // FKs): a logged-in staff/owner ordering from a landing
    // page sends their own user id, which has no customer
    // profile, and ensure_profile above only runs when a phone
    // was resolved. Guarantee the row here, in the same tx.
    if let Some(cid) = prep.dto.customer_id.clone() {
        let name = prep
            .dto
            .guest_name
            .clone()
            .unwrap_or_else(|| "Customer".into());
        super::create_customer::ensure_profile_row(&mut *conn, tid, &cid, &name).await?;
    }
    // Address book: save the shipping address against the linked
    // customer (slight edit rewrites the same row, a new address /
    // recipient becomes an additional row). Same tx as the order.
    if let Some(cid) = prep.dto.customer_id.clone()
        && let Some(input) = super::create_address::shipping_input(
            prep.dto.shipping_address.as_ref(),
            prep.dto.guest_name.as_deref().unwrap_or_default(),
            prep.dto.guest_phone.as_deref().unwrap_or_default(),
        )
    {
        super::create_address::save_shipping_address(&mut *conn, tid, &cid, &input).await?;
    }
    let dto = &prep.dto;
    // Leg 1: transition-actor GUCs for DB trigger.
    sqlx::query(
        "SELECT set_config('app.transition_actor_user_id', $1, true), \
         set_config('app.transition_actor_type', $2, true), \
         set_config('app.transition_note', $3, true), \
         set_config('app.transition_source', $4, true), \
         set_config('app.transition_idempotency_key', $5, true)",
    )
    .bind(actor.user_id.clone().unwrap_or_default())
    .bind(if prep.is_customer {
        "customer"
    } else if actor.user_id.is_some() {
        "staff"
    } else {
        "guest"
    })
    .bind("Order created")
    .bind("orders.create")
    .bind("")
    .execute(&mut *conn)
    .await
    .map_err(repo::internal)?;
    // Legs 2-4: catalog reads.
    let product_ids: Vec<String> = dto
        .items
        .iter()
        .filter_map(|i| i.product_id.clone())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let variant_ids: Vec<String> = dto
        .items
        .iter()
        .filter_map(|i| i.variant_id.clone())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let combo_ids: Vec<String> = dto
        .items
        .iter()
        .filter_map(|i| i.combo_id.clone())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let mut product_map: HashMap<String, repo::ProductRow> = repo::products(
        &mut *conn,
        tid,
        &product_ids,
        prep.website.as_ref().map(|w| w.website_id),
    )
    .await?
    .into_iter()
    .map(|p| (p.id.clone(), p))
    .collect();
    let variant_map: HashMap<String, repo::VariantRow> =
        repo::variants(&mut *conn, tid, &variant_ids)
            .await?
            .into_iter()
            .map(|v| (v.id.clone(), v))
            .collect();
    let missing: Vec<String> = variant_map
        .values()
        .map(|v| v.product_id.clone())
        .filter(|pid| !product_map.contains_key(pid))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    for p in repo::products(
        &mut *conn,
        tid,
        &missing,
        prep.website.as_ref().map(|w| w.website_id),
    )
    .await?
    {
        product_map.insert(p.id.clone(), p);
    }
    let combo_map: HashMap<String, repo::ComboRow> = repo::combos(&mut *conn, tid, &combo_ids)
        .await?
        .into_iter()
        .map(|c| (c.id.clone(), c))
        .collect();
    // Combo component variant counters.
    let comp_variant_ids: Vec<String> = dto
        .items
        .iter()
        .filter_map(|i| {
            i.combo_id
                .as_ref()
                .and_then(|cid| combo_map.get(cid))
                .map(|c| (i, c))
        })
        .flat_map(|(i, c)| {
            c.components.iter().filter_map(move |sub| {
                sub.variant_id.clone().or_else(|| {
                    i.combo_selection
                        .as_ref()
                        .and_then(|s| s.get(&sub.product_id).cloned())
                })
            })
        })
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let comp_variant_map: HashMap<String, repo::VariantRow> =
        repo::variants(&mut *conn, tid, &comp_variant_ids)
            .await?
            .into_iter()
            .map(|v| (v.id.clone(), v))
            .collect();
    // Leg 5: validation + price resolution (cumulative managed demand).
    let mut lines: Vec<Line> = vec![];
    let mut demand: HashMap<String, i64> = HashMap::new();
    let cumulative = |key: String, qty: i64, demand: &mut HashMap<String, i64>| {
        let t = demand.get(&key).copied().unwrap_or(0) + qty;
        demand.insert(key, t);
        t
    };
    for item in &dto.items {
        if item.is_manual == Some(true) {
            lines.push(Line {
                price: dec(&item.price)?,
                product_id: None,
                variant_id: None,
                combo_id: None,
                customization: None,
                addon_amount: Decimal::ZERO,
                addon_cost_amount: Decimal::ZERO,
            });
            continue;
        }
        if let Some(combo_id) = &item.combo_id {
            let combo = combo_map
                .get(combo_id)
                .ok_or_else(|| bad(format!("Combo {combo_id} not found")))?;
            if !combo.is_active {
                return Err(bad(format!("Combo \"{}\" is no longer active", combo.name)));
            }
            for sub in &combo.components {
                if sub.product_type.as_deref() == Some("variable")
                    && sub.variant_id.is_none()
                    && item
                        .combo_selection
                        .as_ref()
                        .and_then(|s| s.get(&sub.product_id))
                        .is_none()
                {
                    return Err(bad(format!(
                        "Product \"{}\" in combo \"{}\" requires a variant selection.",
                        sub.product_id, combo.name
                    )));
                }
                let comp_variant = sub.variant_id.clone().or_else(|| {
                    item.combo_selection
                        .as_ref()
                        .and_then(|s| s.get(&sub.product_id).cloned())
                });
                let comp_qty = sub.quantity * item.quantity;
                let (stock, reserved, key) = if sub.product_type.as_deref() == Some("variable") {
                    match &comp_variant {
                        Some(vid) => {
                            let v = comp_variant_map.get(vid);
                            (
                                v.map(|v| v.stock).unwrap_or(0),
                                v.map(|v| v.reserved).unwrap_or(0),
                                format!("v:{vid}"),
                            )
                        }
                        None => continue,
                    }
                } else {
                    (sub.stock, sub.reserved, format!("p:{}", sub.product_id))
                };
                let qty = cumulative(key, comp_qty, &mut demand);
                if let Some(e) = managed_availability_error(
                    sub.product_name.as_deref().unwrap_or(&sub.product_id),
                    sub.availability_mode.as_deref(),
                    stock,
                    reserved,
                    qty,
                ) {
                    return Err(bad(e));
                }
            }
            lines.push(Line {
                price: Decimal::from_str(combo.sale_price.as_deref().unwrap_or(&combo.base_price))
                    .map_err(repo::internal)?,
                product_id: item.product_id.clone(),
                variant_id: item.variant_id.clone(),
                combo_id: Some(combo_id.clone()),
                customization: None,
                addon_amount: Decimal::ZERO,
                addon_cost_amount: Decimal::ZERO,
            });
        } else if let Some(variant_id) = &item.variant_id {
            let variant = variant_map
                .get(variant_id)
                .ok_or_else(|| bad(format!("Variant {variant_id} not found")))?;
            if !variant.is_active {
                return Err(bad("Variant is no longer active"));
            }
            if let Some(pid) = &item.product_id
                && *pid != variant.product_id
            {
                return Err(bad(format!(
                    "Variant {variant_id} does not belong to product {pid}"
                )));
            }
            let parent = product_map
                .get(&variant.product_id)
                .ok_or_else(|| bad(format!("Parent product for variant {variant_id} not found")))?;
            if !parent.is_active {
                return Err(bad("Product is no longer active"));
            }
            if parent.availability_mode == "ALWAYS_OUT_OF_STOCK" {
                return Err(bad(format!(
                    "Product \"{}\" is out of stock and cannot be ordered",
                    parent.name
                )));
            }
            let qty = cumulative(format!("v:{variant_id}"), item.quantity, &mut demand);
            if let Some(e) = managed_availability_error(
                &parent.name,
                Some(&parent.availability_mode),
                variant.stock,
                variant.reserved,
                qty,
            ) {
                return Err(bad(e));
            }
            let price_s = variant
                .sale_price
                .as_deref()
                .or(variant.price.as_deref())
                .or(parent.sale_price.as_deref())
                .unwrap_or(&parent.base_price);
            lines.push(Line {
                price: Decimal::from_str(price_s).map_err(repo::internal)?,
                product_id: Some(variant.product_id.clone()),
                variant_id: Some(variant_id.clone()),
                combo_id: None,
                customization: None,
                addon_amount: Decimal::ZERO,
                addon_cost_amount: Decimal::ZERO,
            });
        } else if let Some(product_id) = &item.product_id {
            let product = product_map
                .get(product_id)
                .ok_or_else(|| bad(format!("Product {product_id} not found")))?;
            if !product.is_active {
                return Err(bad("Product is no longer active"));
            }
            if product.availability_mode == "ALWAYS_OUT_OF_STOCK" {
                return Err(bad(format!(
                    "Product \"{}\" is out of stock and cannot be ordered",
                    product.name
                )));
            }
            let qty = cumulative(format!("p:{product_id}"), item.quantity, &mut demand);
            if let Some(e) = managed_availability_error(
                &product.name,
                Some(&product.availability_mode),
                product.stock,
                product.reserved,
                qty,
            ) {
                return Err(bad(e));
            }
            lines.push(Line {
                price: Decimal::from_str(
                    product.sale_price.as_deref().unwrap_or(&product.base_price),
                )
                .map_err(repo::internal)?,
                product_id: Some(product_id.clone()),
                variant_id: None,
                combo_id: None,
                customization: None,
                addon_amount: Decimal::ZERO,
                addon_cost_amount: Decimal::ZERO,
            });
        } else {
            return Err(bad(
                "Each item must have a productId, variantId, or comboId",
            ));
        }
    }
    // Leg 6: customization resolution against the product's current
    // definition; snapshot + addon amounts freeze on the line.
    // Feature-entitlement assert (product-customization) is not
    // reachable here: Prepared carries no tenant feature snapshot
    // (named gap in ORDERS-COVERAGE.md).
    for (item, line) in dto.items.iter().zip(lines.iter_mut()) {
        let Some(selection) = &item.customization else {
            continue;
        };
        if item.is_manual == Some(true) {
            return Err(bad("Manual items do not support customization."));
        }
        if item.combo_id.is_some() {
            return Err(bad("Combos do not support customization"));
        }
        let product = line
            .product_id
            .as_ref()
            .and_then(|pid| product_map.get(pid))
            .ok_or_else(HttpError::internal)?;
        let definition = match &product.customizations {
            Some(raw) => Some(serde_json::from_str::<Value>(raw).map_err(|_| {
                bad(format!(
                    "Customizations for {} must be an array of groups",
                    product.name
                ))
            })?),
            None => None,
        };
        let resolved =
            resolve_customization(definition.as_ref(), selection, item.quantity, &product.name)
                .map_err(bad)?;
        line.customization = resolved.snapshot;
        line.addon_amount = resolved.addon_amount;
        line.addon_cost_amount = resolved.addon_cost_amount;
    }
    let subtotal: Decimal = dto
        .items
        .iter()
        .zip(&lines)
        .map(|(i, l)| l.price * Decimal::from(i.quantity) + l.addon_amount)
        .sum();
    super::create_write::write_order(
        conn,
        tid,
        prep,
        actor,
        client_ip,
        user_agent,
        &lines,
        subtotal,
        &product_map,
        &combo_map,
    )
    .await
}
