//! COD-mismatch recompute (Node cod-mismatch.service.ts
//! recompute -> cod-mismatch-drizzle.repository.ts packet28
//! whole-method twin). Runs in the caller's tx: order row
//! FOR UPDATE serialises recomputes. Exact Decimal money from
//! ::text; due rounded once HALF_UP 2dp at the persist/compare
//! boundary. Approval-pending/exceptional dispatches and NULL
//! courierAmount are skipped verbatim. Returns alerts
//! raised/refreshed in this run; missing order = 0 (Node []).
use super::dto::ApiError;
use super::repo::db_err;
use rust_decimal::{Decimal, RoundingStrategy};
use serde_json::{Value, json};
use sqlx::PgConnection;
use std::str::FromStr;
use uuid::Uuid;

fn dec(s: &str) -> Decimal {
    Decimal::from_str(s.trim()).unwrap_or(Decimal::ZERO)
}

fn round2(v: Decimal) -> Decimal {
    v.round_dp_with_strategy(2, RoundingStrategy::MidpointAwayFromZero)
}

/// Node fmtMoney: exact 2dp text, trailing zeros trimmed
/// (100.50 -> "100.5", 100.00 -> "100").
fn fmt_money(v: Decimal) -> String {
    let s = round2(v).to_string();
    if s.contains('.') {
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    } else {
        s
    }
}

/// Task-10 unsettled guard, verbatim (approval_pending NEVER
/// settles; exceptional likewise).
fn is_unsettled(courier_status: Option<&str>) -> bool {
    let s = courier_status.unwrap_or("").trim().to_lowercase();
    if s.is_empty() {
        return false;
    }
    s == "exceptional" || s.ends_with("_approval_pending")
}

/// (courier, consignmentId, status, courierStatus, courierAmount)
type DispatchRow = (
    String,
    Option<String>,
    String,
    Option<String>,
    Option<String>,
);

struct Item {
    product_id: Option<String>,
    variant_id: Option<String>,
    price: Decimal,
    quantity: i64,
    addon_amount: Option<Decimal>,
}

/// Node exactReceivedReturnValue: received-return lines valued
/// at order-line price + per-unit addon spread, capped at the
/// ordered quantity per line, returns in receivedAt order.
fn received_return_value(items: &[Item], returns: &[(Option<String>, Value)]) -> Decimal {
    let mut remaining: Vec<Decimal> = items
        .iter()
        .map(|i| Decimal::from(i.quantity.max(0)))
        .collect();
    let mut ordered: Vec<&(Option<String>, Value)> = returns.iter().collect();
    ordered.sort_by(|a, b| match (&a.0, &b.0) {
        (None, None) => std::cmp::Ordering::Equal,
        (None, Some(_)) => std::cmp::Ordering::Less,
        (Some(_), None) => std::cmp::Ordering::Greater,
        (Some(x), Some(y)) => x.cmp(y),
    });
    let mut value = Decimal::ZERO;
    for (_, items_json) in ordered {
        let Some(lines) = items_json.as_array() else {
            continue;
        };
        for line in lines {
            let Some(obj) = line.as_object() else {
                continue;
            };
            let Some(product_id) = obj.get("productId").and_then(Value::as_str) else {
                continue;
            };
            let variant_id = obj.get("variantId").and_then(Value::as_str);
            let qty = obj
                .get("quantity")
                .and_then(|v| match v {
                    Value::Number(n) => n.as_f64(),
                    Value::String(s) => s.parse().ok(),
                    _ => None,
                })
                .unwrap_or(0.0);
            if !qty.is_finite() || qty <= 0.0 {
                continue;
            }
            let candidates: Vec<usize> = items
                .iter()
                .enumerate()
                .filter(|(_, i)| i.product_id.as_deref() == Some(product_id))
                .map(|(idx, _)| idx)
                .collect();
            if candidates.is_empty() {
                continue;
            }
            let index = if let Some(vid) = variant_id {
                candidates
                    .iter()
                    .copied()
                    .find(|&idx| items[idx].variant_id.as_deref() == Some(vid))
            } else if let Some(idx) = candidates
                .iter()
                .copied()
                .find(|&idx| items[idx].variant_id.is_none())
            {
                Some(idx)
            } else if candidates.len() == 1 {
                Some(candidates[0])
            } else {
                None
            };
            let Some(index) = index else { continue };
            // Node take = min(qty, remaining); qty may be fractional
            // in JSON but remaining is integral — Decimal from the
            // f64's shortest text keeps the money leg exact.
            let take = Decimal::from_str(&qty.to_string())
                .unwrap_or(Decimal::ZERO)
                .min(remaining[index]);
            if take <= Decimal::ZERO {
                continue;
            }
            remaining[index] -= take;
            let order_line = &items[index];
            value += order_line.price * take;
            if order_line.quantity > 0
                && let Some(addon) = order_line.addon_amount
            {
                value += (addon / Decimal::from(order_line.quantity)) * take;
            }
        }
    }
    value
}

pub(crate) async fn recompute(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
) -> Result<usize, ApiError> {
    #[allow(clippy::type_complexity)]
    let order: Option<(String, String, Value, Option<String>)> = sqlx::query_as(
        r#"SELECT o.total::text, o."paymentStatus"::text, o.timeline, s.name
           FROM "Order" o
           LEFT JOIN "OrderStatus" s ON s.tenant_id = o.tenant_id
             AND s.id = o."statusId"
           WHERE o.tenant_id=$1::uuid AND o.id=$2 LIMIT 1 FOR UPDATE OF o"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((total, payment_status, timeline_json, status_name)) = order else {
        return Ok(0);
    };
    #[allow(clippy::type_complexity)]
    let payments: Vec<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
        r#"SELECT amount::text, status::text, "gatewayCode",
                  "appliedCreditAmount"::text
           FROM "Payment" WHERE tenant_id=$1::uuid AND "orderId"=$2
           ORDER BY id ASC"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let dispatches: Vec<DispatchRow> = sqlx::query_as(
        r#"SELECT courier::text, "consignmentId", status::text,
                      "courierStatus", "courierAmount"::text
               FROM "Dispatch" WHERE tenant_id=$1::uuid AND "orderId"=$2
               ORDER BY id ASC"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    #[allow(clippy::type_complexity)]
    let item_rows: Vec<(Option<String>, Option<String>, String, i64, Option<String>)> =
        sqlx::query_as(
            r#"SELECT "productId", "variantId", price::text, quantity,
                  "addonAmount"::text
           FROM "OrderItem" WHERE tenant_id=$1::uuid AND "orderId"=$2
           ORDER BY id ASC"#,
        )
        .bind(t)
        .bind(order_id)
        .fetch_all(&mut *conn)
        .await
        .map_err(db_err)?;
    let items: Vec<Item> = item_rows
        .into_iter()
        .map(|(product_id, variant_id, price, quantity, addon)| Item {
            product_id,
            variant_id,
            price: dec(&price),
            quantity,
            addon_amount: addon.as_deref().map(dec),
        })
        .collect();
    let return_rows: Vec<(Option<String>, Value)> = sqlx::query_as(
        r#"SELECT CASE WHEN "receivedAt" IS NULL THEN NULL
             ELSE to_char("receivedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END,
             COALESCE(items,'[]'::jsonb)
           FROM "Return" WHERE tenant_id=$1::uuid AND "orderId"=$2
             AND status::text = ANY($3) ORDER BY id ASC"#,
    )
    .bind(t)
    .bind(order_id)
    .bind(vec!["RECEIVED", "RESTOCKED", "CLOSED"])
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;

    // Node exactOrderDue.
    let (mut paid, mut credit, mut has_qualifying) = (Decimal::ZERO, Decimal::ZERO, false);
    for (amount, status, gateway, applied_credit) in &payments {
        if status != "PAID" || gateway.as_deref() == Some("courier_settlement") {
            continue;
        }
        has_qualifying = true;
        paid += dec(amount);
        if let Some(c) = applied_credit {
            credit += dec(c);
        }
    }
    let received = received_return_value(&items, &return_rows);
    let row_less_paid = payment_status == "PAID" && !has_qualifying;
    let system_due = if status_name.as_deref() == Some("Cancelled") || row_less_paid {
        Decimal::ZERO
    } else {
        let due = dec(&total) - paid - credit - received;
        round2(due.max(Decimal::ZERO))
    };

    let live: Vec<&DispatchRow> = dispatches
        .iter()
        .filter(|d| d.2 != "CANCELLED" && !is_unsettled(d.3.as_deref()))
        .collect();
    let now_iso = {
        let now = time::OffsetDateTime::now_utc();
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            now.year(),
            now.month() as u8,
            now.day(),
            now.hour(),
            now.minute(),
            now.second(),
            now.millisecond()
        )
    };
    let mut timeline: Vec<Value> = timeline_json.as_array().cloned().unwrap_or_default();
    let mut timeline_dirty = false;
    let mut raised = 0usize;
    for d in &live {
        let Some(courier_amount_text) = &d.4 else {
            continue;
        };
        let courier_amount = dec(courier_amount_text);
        if courier_amount == system_due {
            continue;
        }
        let existing: Option<(String, String, String)> = sqlx::query_as(
            r#"SELECT id, "courierAmount"::text, "systemDue"::text
               FROM "CodMismatchAlert"
               WHERE tenant_id=$1::uuid AND "orderId"=$2
                 AND "consignmentId" IS NOT DISTINCT FROM $3
                 AND status='open'
               ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
        )
        .bind(t)
        .bind(order_id)
        .bind(&d.1)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        let amounts_changed = match &existing {
            None => true,
            Some((_, ca, sd)) => dec(ca) != courier_amount || dec(sd) != system_due,
        };
        if let Some((alert_id, _, _)) = &existing {
            sqlx::query(
                r#"UPDATE "CodMismatchAlert" SET
                     "courierAmount"=$3::numeric, "systemDue"=$4::numeric,
                     "updatedAt"=($5::timestamptz AT TIME ZONE 'UTC')
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(alert_id)
            .bind(round2(courier_amount).to_string())
            .bind(system_due.to_string())
            .bind(&now_iso)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        } else {
            sqlx::query(
                r#"INSERT INTO "CodMismatchAlert" (tenant_id, id,
                     "orderId", courier, "consignmentId",
                     "courierAmount", "systemDue", status,
                     "createdAt", "updatedAt")
                   VALUES ($1::uuid, $2, $3, $4, $5,
                     $6::numeric, $7::numeric, 'open',
                     ($8::timestamptz AT TIME ZONE 'UTC'),
                     ($8::timestamptz AT TIME ZONE 'UTC'))"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(order_id)
            .bind(&d.0)
            .bind(&d.1)
            .bind(round2(courier_amount).to_string())
            .bind(system_due.to_string())
            .bind(&now_iso)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
        raised += 1;
        if amounts_changed {
            timeline.push(json!({
                "event": format!(
                    "COD mismatch raised: courier ৳{} vs due ৳{} ({})",
                    fmt_money(courier_amount),
                    fmt_money(system_due),
                    d.1.as_deref().unwrap_or("null"),
                ),
                "at": now_iso,
            }));
            timeline_dirty = true;
        }
    }
    // Clear open alerts whose consignment no longer mismatches.
    let open: Vec<(String, Option<String>)> = sqlx::query_as(
        r#"SELECT id, "consignmentId" FROM "CodMismatchAlert"
           WHERE tenant_id=$1::uuid AND "orderId"=$2 AND status='open'
           ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    for (alert_id, consignment) in &open {
        let still_mismatched = live
            .iter()
            .any(|d| &d.1 == consignment && d.4.as_deref().is_some_and(|ca| dec(ca) != system_due));
        if !still_mismatched {
            sqlx::query(
                r#"UPDATE "CodMismatchAlert" SET status='cleared',
                     "updatedAt"=($3::timestamptz AT TIME ZONE 'UTC')
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(alert_id)
            .bind(&now_iso)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
    }
    if timeline_dirty {
        sqlx::query(
            r#"UPDATE "Order" SET timeline=$3::jsonb,
                 "updatedAt"=($4::timestamptz AT TIME ZONE 'UTC')
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(order_id)
        .bind(Value::Array(timeline).to_string())
        .bind(&now_iso)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    Ok(raised)
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn unsettled_guard() {
        assert!(is_unsettled(Some("delivery_approval_pending")));
        assert!(is_unsettled(Some(" Exceptional ")));
        assert!(!is_unsettled(Some("delivered")));
        assert!(!is_unsettled(None));
        assert!(!is_unsettled(Some("")));
    }

    #[test]
    fn money_format() {
        assert_eq!(fmt_money(dec("100.50")), "100.5");
        assert_eq!(fmt_money(dec("100.00")), "100");
        assert_eq!(fmt_money(dec("0.10")), "0.1");
        assert_eq!(round2(dec("1.005")), dec("1.01"));
    }

    #[test]
    fn received_value_caps_and_addon() {
        let items = vec![Item {
            product_id: Some("p1".into()),
            variant_id: None,
            price: dec("100"),
            quantity: 2,
            addon_amount: Some(dec("10")),
        }];
        // Return of 5 against 2 ordered: capped at 2,
        // 2*100 + (10/2)*2 = 210.
        let returns = vec![(None, json!([{"productId": "p1", "quantity": 5}]))];
        assert_eq!(received_return_value(&items, &returns), dec("210"));
        // Unknown product / zero qty ignored.
        let returns = vec![(
            None,
            json!([{"productId": "nope", "quantity": 1},
                   {"productId": "p1", "quantity": 0}]),
        )];
        assert_eq!(received_return_value(&items, &returns), Decimal::ZERO);
    }
}
