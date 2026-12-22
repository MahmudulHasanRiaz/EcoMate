//! Courier webhook order advance (Node tryAdvanceOrderStatus).
use serde_json::json;
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers_webhook_repo::now_iso;
use super::handlers_webhook_timeline::{add_timeline, extra_map, refresh_recognition};
use super::repo;

/// DispatchStatus -> order status name (Node per-courier maps).
pub(super) fn dispatch_to_order(courier: &str, status: &str) -> Option<&'static str> {
    match status {
        "HANDED_OVER" | "PICKED_UP" | "IN_TRANSIT" | "HOLD" | "ASSIGNED_TO_RIDER"
        | "ASSIGNED_TO_HUB" => Some("Shipping"),
        "DELIVERED" => Some("Delivered"),
        "PARTIAL" => Some("Partial"),
        "RETURN_PENDING" => Some("Return Pending"),
        // Generic (steadfast) map has no RETURNED entry; others do.
        "RETURNED" if courier != "steadfast" => Some("Return Pending"),
        _ => None,
    }
}

const ORDER_FLOW: [&str; 14] = [
    "Pending",
    "Payment Pending",
    "Payment Verifying",
    "Hold",
    "Confirmed",
    "Packed",
    "Packing Hold",
    "Shipping",
    "Delivered",
    "Partial",
    "Return Pending",
    "Returned",
    "Damaged",
    "Cancelled",
];
const TRANSITIONS: &[(&str, &[&str])] = &[
    (
        "Pending",
        &["Payment Pending", "Hold", "Confirmed", "Cancelled"],
    ),
    (
        "Payment Pending",
        &["Payment Verifying", "Hold", "Confirmed", "Cancelled"],
    ),
    ("Payment Verifying", &["Confirmed", "Hold", "Cancelled"]),
    ("Hold", &["Pending", "Confirmed", "Cancelled"]),
    ("Confirmed", &["Packed", "Packing Hold", "Cancelled"]),
    ("Packed", &["Shipping", "Packing Hold", "Cancelled"]),
    ("Packing Hold", &["Packed", "Cancelled"]),
    ("Shipping", &["Delivered", "Partial", "Return Pending"]),
    ("Delivered", &["Return Pending"]),
    ("Partial", &["Return Pending"]),
    ("Return Pending", &["Returned", "Damaged"]),
    ("Returned", &["Damaged"]),
    ("Cancelled", &["Confirmed"]),
    ("Damaged", &[]),
];
fn allowed(from: &str) -> &'static [&'static str] {
    TRANSITIONS
        .iter()
        .find(|(s, _)| *s == from)
        .map(|(_, n)| *n)
        .unwrap_or(&[])
}
fn transition_path(from: &str, to: &str) -> Vec<&'static str> {
    use std::collections::{HashSet, VecDeque};
    let mut visited: HashSet<&str> = HashSet::from([from]);
    let mut queue: VecDeque<(&str, Vec<&'static str>)> = VecDeque::from([(from, Vec::new())]);
    while let Some((status, path)) = queue.pop_front() {
        for next in allowed(status) {
            let mut p = path.clone();
            p.push(next);
            if *next == to {
                return p;
            }
            if visited.insert(next) {
                queue.push_back((next, p));
            }
        }
    }
    Vec::new()
}

async fn current_status(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
) -> Result<Option<String>, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT s.name FROM "Order" o JOIN "OrderStatus" s
             ON s.tenant_id=o.tenant_id AND s.id=o."statusId"
           WHERE o.tenant_id=$1::uuid AND o.id=$2
             AND o."trashedAt" IS NULL LIMIT 1"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row.map(|r| r.0))
}

/// One status step: statusId + timeline entry (+ stock deduct on
/// Delivered, mirroring Rust orders update leg). Node
/// OrdersService.updateStatus side effects beyond this
/// (notifications/WS/COD) have no Rust seam — named gap.
async fn apply_status_step(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    from: &str,
    to: &str,
    courier: Option<&str>,
) -> Result<bool, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "OrderStatus" WHERE tenant_id=$1::uuid
           AND name=$2 LIMIT 1"#,
    )
    .bind(t)
    .bind(to)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let Some((status_id,)) = row else {
        return Ok(false);
    };
    if to == "Delivered" {
        for sql in [
            r#"UPDATE "ProductVariant" v SET
                 stock=GREATEST(COALESCE(v.stock,0)-oi.quantity,0),
                 "reservedStock"=GREATEST(COALESCE(v."reservedStock",0)
                   -oi.quantity,0)
               FROM "OrderItem" oi
               WHERE oi.tenant_id=$1::uuid AND oi."orderId"=$2
                 AND oi."variantId"=v.id AND v.tenant_id=$1::uuid"#,
            r#"UPDATE "Product" p SET
                 stock=GREATEST(COALESCE(p.stock,0)-oi.quantity,0),
                 "reservedStock"=GREATEST(COALESCE(p."reservedStock",0)
                   -oi.quantity,0)
               FROM "OrderItem" oi
               WHERE oi.tenant_id=$1::uuid AND oi."orderId"=$2
                 AND oi."variantId" IS NULL AND oi."productId"=p.id
                 AND p.tenant_id=$1::uuid"#,
        ] {
            sqlx::query(sql)
                .bind(t)
                .bind(order_id)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
        }
    }
    let entry = json!({
        "status": to, "oldStatus": from, "timestamp": now_iso(),
        "note": format!("Status changed from {from} to {to}"),
        "performedBy": "system", "courier": courier,
    });
    sqlx::query(
        r#"UPDATE "Order" SET "statusId"=$3,
             timeline=COALESCE(timeline,'[]'::jsonb) || $4::jsonb,
             "updatedAt"=now()
           WHERE tenant_id=$1::uuid AND id=$2"#,
    )
    .bind(t)
    .bind(order_id)
    .bind(&status_id)
    .bind(json!([entry]).to_string())
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if to == "Delivered" {
        refresh_recognition(conn, t, order_id).await?;
    }
    Ok(true)
}

/// Node tryAdvanceOrderStatus: flow-index guard, open-Return
/// Delivered guard, direct-or-stepping transitions (never
/// Shipping->Return Pending via Delivered). Staff-Partial 15.4
/// promotion seam absent: fail-closed hold + timeline (Node
/// failure path), named conditional gap.
pub(super) async fn try_advance(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    target: &str,
    confirmed_partial: bool,
    courier: &str,
) -> Result<(), ApiError> {
    let Some(current) = current_status(conn, t, order_id).await? else {
        return Ok(());
    };
    if current == "Partial" && target == "Partial" && confirmed_partial {
        // confirmStaffPartialDelivered seam not wired in Rust.
        add_timeline(
            conn,
            t,
            order_id,
            "system",
            "Partial",
            &extra_map(&[(
                "remarks",
                Some(json!(
                    "Staff-partial 15.4 promotion on hold; order kept Partial — \
                     confirmStaffPartialDelivered seam not wired — needs staff review"
                )),
            )]),
        )
        .await?;
        return Ok(());
    }
    if target == "Delivered" {
        let open: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "Return" WHERE tenant_id=$1::uuid
               AND "orderId"=$2 AND status<>'CLOSED'::"ReturnStatus"
               ORDER BY id ASC LIMIT 1"#,
        )
        .bind(t)
        .bind(order_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if open.is_some() {
            add_timeline(
                conn,
                t,
                order_id,
                "system",
                &current.clone(),
                &extra_map(&[(
                    "remarks",
                    Some(json!(
                        "Courier delivery signal ignored — this order has a return in \
                         progress or completed; the signal was recorded but the order \
                         status is unchanged (staff decision required)"
                    )),
                )]),
            )
            .await?;
            return Ok(());
        }
    }
    let (Some(cur_idx), Some(tgt_idx)) = (
        ORDER_FLOW.iter().position(|s| *s == current),
        ORDER_FLOW.iter().position(|s| *s == target),
    ) else {
        return Ok(());
    };
    if cur_idx >= tgt_idx {
        return Ok(());
    }
    if allowed(&current).contains(&target) {
        if apply_status_step(conn, t, order_id, &current, target, Some(courier)).await? {
            return Ok(());
        }
        return Ok(());
    }
    if current == "Shipping" && target == "Return Pending" {
        add_timeline(
            conn,
            t,
            order_id,
            "system",
            "Return Pending",
            &extra_map(&[(
                "remarks",
                Some(json!(
                    "Shipping → Return Pending direct transition failed; \
                     not stepped via Delivered — needs staff review"
                )),
            )]),
        )
        .await?;
        return Ok(());
    }
    for step in transition_path(&current, target) {
        let Some(now) = current_status(conn, t, order_id).await? else {
            break;
        };
        if now == target {
            break;
        }
        if !allowed(&now).contains(&step) {
            continue;
        }
        if !apply_status_step(conn, t, order_id, &now, step, Some(courier)).await? {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::courier::handlers_webhook_timeline::{definite_paid_amount, recognition_patch};
    use serde_json::json;

    #[test]
    fn definite_amount_gate() {
        assert_eq!(
            definite_paid_amount(&json!({"collected_amount": 500})),
            Some(json!(500))
        );
        assert_eq!(
            definite_paid_amount(&json!({"amount": "250.5"})),
            Some(json!(250.5))
        );
        assert_eq!(definite_paid_amount(&json!({"amount": 0})), None);
        assert_eq!(definite_paid_amount(&json!({"amount": true})), None);
        assert_eq!(definite_paid_amount(&json!({"amount": "  "})), None);
        assert_eq!(definite_paid_amount(&json!({})), None);
    }

    #[test]
    fn dispatch_to_order_maps() {
        assert_eq!(dispatch_to_order("steadfast", "DISPATCHED"), None);
        assert_eq!(dispatch_to_order("redx", "DISPATCHED"), None);
        assert_eq!(dispatch_to_order("pathao", "PICKUP_FAILED"), None);
        assert_eq!(
            dispatch_to_order("pathao", "RETURNED"),
            Some("Return Pending")
        );
        assert_eq!(dispatch_to_order("steadfast", "RETURNED"), None);
        assert_eq!(dispatch_to_order("carrybee", "PARTIAL"), Some("Partial"));
    }

    #[test]
    fn transition_paths() {
        assert_eq!(
            transition_path("Pending", "Shipping"),
            vec!["Confirmed", "Packed", "Shipping"]
        );
        assert_eq!(
            transition_path("Shipping", "Return Pending"),
            vec!["Return Pending"]
        );
        assert!(transition_path("Damaged", "Delivered").is_empty());
    }

    #[test]
    fn recognition_patch_latest_earliest() {
        let tl = vec![
            json!({"status":"Delivered","timestamp":"2026-01-02T00:00:00Z"}),
            json!({"status":"Shipping","timestamp":"2026-01-01T00:00:00Z"}),
            json!({"status":"Delivered","timestamp":"2026-01-03T00:00:00Z"}),
            json!({"status":"Delivered","timestamp":"junk"}),
        ];
        assert_eq!(
            recognition_patch(&tl),
            Some(("2026-01-02T00:00:00Z".into(), "2026-01-03T00:00:00Z".into()))
        );
        assert_eq!(recognition_patch(&[]), None);
    }
}
