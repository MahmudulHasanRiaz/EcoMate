//! Order-create leg 7: shipping derivation (options mode /
//! auto-district zones + district charges + staff override).
//!
//! Per-store override (Boss 2026-12-30): when a website context
//! resolved (commerce flag on), its Class C delivery keys overlay
//! the General defaults here exactly as they do in the public
//! storefront config — the charge shown is the charge cut.
//! Explicit free delivery (0) is a configured rate; no rate at
//! all rejects the order instead of silently charging 0 (staff
//! may still set an explicit manual charge).

use std::str::FromStr;

use ecomate_core::error::HttpError;
use ecomate_domain::orders::{ShippingZone, derive_shipping_auto_district};
use ecomate_domain::settings::{
    DELIVERY_NOT_CONFIGURED_MESSAGE, delivery_amount, delivery_configured, district_charges_map,
};
use rust_decimal::Decimal;
use serde_json::Value;
use sqlx::{PgConnection, Row};

use super::create::Prepared;
use super::create_repo as repo;
use super::create_write::{bad, dec_str};

pub(super) async fn resolve_shipping(
    conn: &mut PgConnection,
    tid: &str,
    prep: &Prepared,
    subtotal: Decimal,
) -> Result<(Decimal, bool), HttpError> {
    let dto = &prep.dto;
    // Leg 7: shipping derivation.
    let mut settings = repo::settings(
        conn,
        tid,
        &[
            "shipping_mode",
            "delivery_charge",
            "free_delivery_min",
            "district_charges",
        ],
    )
    .await?;
    if let Some(site) = &prep.website {
        let rows: Vec<(String, String)> = sqlx::query_as(
            r#"SELECT key, value FROM "WebsiteSetting"
               WHERE tenant_id = $1::uuid AND website_id = $2::uuid
                 AND key IN ('shipping_mode','delivery_charge',
                             'free_delivery_min','district_charges')"#,
        )
        .bind(tid)
        .bind(site.website_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::internal)?;
        for (key, value) in rows {
            settings.insert(key, value);
        }
    }
    let mode = settings
        .get("shipping_mode")
        .map(String::as_str)
        .unwrap_or("auto_district");
    // Staff manual charge is an explicit rate decision; it is the
    // only path allowed to create an order for a store with no
    // configured rate (customer checkout rejects, below).
    let staff_charge = if prep.is_staff {
        dto.shipping_charge.as_ref()
    } else {
        None
    };
    let mut derived = Decimal::ZERO;
    if mode == "options" {
        let has: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM \"ShippingOption\" so WHERE so.tenant_id = $1::uuid AND so.\"isActive\" = true",
        )
        .bind(tid)
        .fetch_one(&mut *conn)
        .await
        .map_err(repo::internal)?;
        if has == 0 && staff_charge.is_none() {
            return Err(bad(DELIVERY_NOT_CONFIGURED_MESSAGE));
        }
        if has > 0 {
            let option_id = match &dto.selected_shipping_option_id {
                Some(id) => Some(id.clone()),
                None => {
                    let row = sqlx::query(
                        "SELECT so.id FROM \"ShippingOption\" so WHERE so.tenant_id = $1::uuid \
                         AND so.\"isActive\" = true ORDER BY so.amount DESC LIMIT 1",
                    )
                    .bind(tid)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(repo::internal)?;
                    row.map(|r| r.get::<String, _>("id"))
                }
            };
            let Some(option_id) = option_id else {
                return Err(bad("A shipping option is required"));
            };
            let row = sqlx::query(
                "SELECT so.amount::text AS amount, so.\"isActive\" FROM \"ShippingOption\" so \
                 WHERE so.tenant_id = $1::uuid AND so.id = $2 LIMIT 1",
            )
            .bind(tid)
            .bind(&option_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::internal)?;
            match row {
                Some(r) if r.get::<bool, _>("isActive") => {
                    derived = dec_str(&r.get::<String, _>("amount"))?;
                }
                _ => return Err(bad("Selected shipping option is not available")),
            }
        }
    } else {
        // Absent/invalid stored charge is "not set", never a
        // silent free rate and never a 500: zones/district map
        // may still configure the store on their own.
        let default_charge = delivery_amount(settings.get("delivery_charge").map(String::as_str))
            .unwrap_or(Decimal::ZERO);
        let zone_rows = sqlx::query(
            "SELECT z.type, z.amount::text AS amount, z.districts \
             FROM \"ShippingZoneGroup\" z WHERE z.tenant_id = $1::uuid AND z.\"isActive\" = true",
        )
        .bind(tid)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::internal)?;
        let zones: Vec<ShippingZone> = zone_rows
            .iter()
            .map(|r| ShippingZone {
                kind: r.get("type"),
                amount: r
                    .try_get::<Option<String>, _>("amount")
                    .ok()
                    .flatten()
                    .and_then(|s| Decimal::from_str(&s).ok())
                    .filter(|d| *d >= Decimal::ZERO),
                districts: r.try_get::<Vec<String>, _>("districts").unwrap_or_default(),
            })
            .collect();
        let district_raw = settings.get("district_charges").map(String::as_str);
        let district_map = district_charges_map(district_raw);
        let invalid =
            district_raw.is_some_and(|raw| !raw.trim().is_empty()) && district_map.is_none();
        let active_custom_zones = zones
            .iter()
            .filter(|z| z.kind == "custom_amount" && z.amount.is_some())
            .count() as i64;
        if staff_charge.is_none()
            && !delivery_configured(
                Some(mode),
                settings.get("delivery_charge").map(String::as_str),
                district_raw,
                0,
                active_custom_zones,
            )
        {
            return Err(bad(DELIVERY_NOT_CONFIGURED_MESSAGE));
        }
        let district_charges = district_map.unwrap_or_default();
        let district = dto.district.clone().or_else(|| {
            dto.shipping_address
                .as_ref()
                .and_then(|a| a.get("district"))
                .and_then(Value::as_str)
                .map(String::from)
        });
        let free_min = delivery_amount(settings.get("free_delivery_min").map(String::as_str))
            .unwrap_or(Decimal::ZERO);
        derived = derive_shipping_auto_district(
            default_charge,
            free_min,
            &zones,
            &district_charges,
            invalid,
            district.as_deref(),
            subtotal,
        )
        .map_err(bad)?;
    }
    let mut shipping = derived;
    let mut shipping_overridden = false;
    if let Some(sc) = staff_charge {
        shipping = dec_str(&sc.to_string())?;
        shipping_overridden =
            (shipping - derived).abs() > Decimal::from_str("0.01").unwrap_or(Decimal::ZERO);
    }
    Ok((shipping, shipping_overridden))
}
