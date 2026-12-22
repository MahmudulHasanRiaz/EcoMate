//! Order-create leg 7: shipping derivation (options mode /
//! auto-district zones + district charges + staff override).

use std::collections::HashMap;
use std::str::FromStr;

use ecomate_core::error::HttpError;
use ecomate_domain::orders::{ShippingZone, derive_shipping_auto_district};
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
    let settings = repo::settings(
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
    let mode = settings
        .get("shipping_mode")
        .map(String::as_str)
        .unwrap_or("auto_district");
    let mut derived = Decimal::ZERO;
    if mode == "options" {
        let has: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM \"ShippingOption\" so WHERE so.tenant_id = $1::uuid AND so.\"isActive\" = true",
        )
        .bind(tid)
        .fetch_one(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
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
                    .map_err(|_| HttpError::internal())?;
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
            .map_err(|_| HttpError::internal())?;
            match row {
                Some(r) if r.get::<bool, _>("isActive") => {
                    derived = dec_str(&r.get::<String, _>("amount"))?;
                }
                _ => return Err(bad("Selected shipping option is not available")),
            }
        }
    } else {
        let default_charge = settings
            .get("delivery_charge")
            .map(|s| dec_str(s))
            .transpose()?
            .unwrap_or(Decimal::ZERO);
        let zone_rows = sqlx::query(
            "SELECT z.type, z.amount::text AS amount, z.districts \
             FROM \"ShippingZoneGroup\" z WHERE z.tenant_id = $1::uuid AND z.\"isActive\" = true",
        )
        .bind(tid)
        .fetch_all(&mut *conn)
        .await
        .map_err(|_| HttpError::internal())?;
        let zones: Vec<ShippingZone> = zone_rows
            .iter()
            .map(|r| ShippingZone {
                kind: r.get("type"),
                amount: r
                    .try_get::<Option<String>, _>("amount")
                    .ok()
                    .flatten()
                    .and_then(|s| Decimal::from_str(&s).ok()),
                districts: r.try_get::<Vec<String>, _>("districts").unwrap_or_default(),
            })
            .collect();
        let (district_charges, invalid) = match settings.get("district_charges") {
            Some(raw) => match serde_json::from_str::<HashMap<String, Value>>(raw) {
                Ok(map) => (
                    map.into_iter()
                        .filter_map(|(k, v)| {
                            v.as_f64()
                                .and_then(|n| Decimal::from_str(&n.to_string()).ok())
                                .map(|d| (k, d))
                        })
                        .collect::<Vec<_>>(),
                    false,
                ),
                Err(_) => (vec![], true),
            },
            None => (vec![], false),
        };
        let district = dto.district.clone().or_else(|| {
            dto.shipping_address
                .as_ref()
                .and_then(|a| a.get("district"))
                .and_then(Value::as_str)
                .map(String::from)
        });
        let free_min = settings
            .get("free_delivery_min")
            .map(|s| dec_str(s))
            .transpose()?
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
    if prep.is_staff
        && let Some(sc) = &dto.shipping_charge
    {
        shipping = dec_str(&sc.to_string())?;
        shipping_overridden =
            (shipping - derived).abs() > Decimal::from_str("0.01").unwrap_or(Decimal::ZERO);
    }
    Ok((shipping, shipping_overridden))
}
