//! Dispatch status claim + order sync, cancel-preview, sync
//! guards (Node owning repo + service). tenant_id = $1::uuid.

use std::str::FromStr;

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::logic::{
    ORDER_FLOW, allowed_transitions, derive_recognition, eligibility, eligibility_json,
    implies_pickup, is_automated, is_panel_cancel_pending, now_iso, sync_target,
};
use super::repo::db_err;
use super::repo_write::{refresh_recognition, row_by_id};

struct OrderSync {
    from_status: String,
    target: &'static str,
    timeline: Value,
}

/// Evaluate whether the order would advance (Node sync guards).
async fn evaluate_sync(
    conn: &mut PgConnection,
    tenant: Uuid,
    order_id: &str,
    dispatch_status: &str,
    performed_by: Option<&str>,
) -> Result<Option<OrderSync>, ApiError> {
    let Some(target) = sync_target(dispatch_status) else {
        return Ok(None);
    };
    let row: Option<(Value, bool, Option<String>)> = sqlx::query_as(
        r#"SELECT o.timeline, o."trashedAt" IS NOT NULL, os.name
           FROM "Order" o
           LEFT JOIN "OrderStatus" os
             ON os.id = o."statusId" AND os.tenant_id = $1::uuid
           WHERE o.tenant_id = $1::uuid AND o.id = $2
           FOR UPDATE OF o"#,
    )
    .bind(tenant)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((timeline, trashed, status_name)) = row else {
        return Ok(None);
    };
    if trashed {
        return Ok(None);
    }
    let from = status_name.unwrap_or_default();
    let cur = ORDER_FLOW.iter().position(|s| *s == from);
    let tgt = ORDER_FLOW.iter().position(|s| *s == target);
    let (Some(cur), Some(tgt)) = (cur, tgt) else {
        return Ok(None);
    };
    if cur >= tgt {
        return Ok(None);
    }
    if from == "Partial" && is_automated(performed_by) {
        return Ok(None);
    }
    if target == "Delivered" && is_automated(performed_by) {
        let open: Option<(String,)> = sqlx::query_as(
            r#"SELECT id FROM "Return"
               WHERE tenant_id = $1::uuid AND "orderId" = $2
                 AND status::text <> 'CLOSED' LIMIT 1"#,
        )
        .bind(tenant)
        .bind(order_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        if open.is_some() {
            return Ok(None);
        }
    }
    let target_exists: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "OrderStatus"
           WHERE tenant_id = $1::uuid AND name = $2
           ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
    )
    .bind(tenant)
    .bind(target)
    .fetch_optional(conn)
    .await
    .map_err(db_err)?;
    if target_exists.is_none() {
        return Ok(None);
    }
    Ok(Some(OrderSync {
        from_status: from,
        target,
        timeline,
    }))
}

async fn apply_sync(
    conn: &mut PgConnection,
    tenant: Uuid,
    order_id: &str,
    dispatch_status: &str,
    performed_by: Option<&str>,
    sync: &OrderSync,
) -> Result<(), ApiError> {
    let mut timeline = sync.timeline.as_array().cloned().unwrap_or_default();
    timeline.push(json!({
        "status": sync.target,
        "oldStatus": sync.from_status,
        "timestamp": now_iso(),
        "note": format!("Sync from dispatch ({dispatch_status})"),
        "performedBy": "system",
    }));
    let timeline = Value::Array(timeline);
    let actor_type = if is_automated(performed_by) {
        "system"
    } else {
        "staff"
    };
    sqlx::query(
        r#"SELECT set_config('app.transition_actor_user_id', $1, true),
                  set_config('app.transition_actor_type', $2, true),
                  set_config('app.transition_note', $3, true),
                  set_config('app.transition_source', $4, true),
                  set_config('app.transition_idempotency_key', $5, true)
           WHERE $6::uuid IS NOT NULL"#,
    )
    .bind(performed_by.unwrap_or_default())
    .bind(actor_type)
    .bind(format!("Sync from dispatch ({dispatch_status})"))
    .bind("dispatch.syncOrderStatus")
    .bind("")
    .bind(tenant)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    // Recognition patch only when a Delivered entry exists.
    let has_delivered = timeline.as_array().is_some_and(|items| {
        items
            .iter()
            .any(|e| e.get("status").and_then(Value::as_str) == Some("Delivered"))
    });
    let (first, revenue, source) = if has_delivered {
        derive_recognition(&timeline, None)
    } else {
        (None, None, None)
    };
    sqlx::query(
        r#"UPDATE "Order" o SET
             "statusId" = (SELECT os.id FROM "OrderStatus" os
                           WHERE os.tenant_id = $1::uuid AND os.name = $3
                           ORDER BY os."createdAt" ASC, os.id ASC LIMIT 1),
             timeline = $4::jsonb,
             "firstDeliveredAt" = CASE WHEN $5
               THEN ($6::timestamptz AT TIME ZONE 'UTC')
               ELSE o."firstDeliveredAt" END,
             "revenueDate" = CASE WHEN $5
               THEN ($7::timestamptz AT TIME ZONE 'UTC')
               ELSE o."revenueDate" END,
             "revenueDateSource" = CASE WHEN $5 THEN $8
               ELSE o."revenueDateSource" END,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE o.tenant_id = $1::uuid AND o.id = $2"#,
    )
    .bind(tenant)
    .bind(order_id)
    .bind(sync.target)
    .bind(timeline.to_string())
    .bind(has_delivered)
    .bind(first.as_deref())
    .bind(revenue.as_deref())
    .bind(source)
    .execute(conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

/// PATCH status. Returns (row, synced target for post-leg warns).
pub(super) async fn update_status(
    conn: &mut PgConnection,
    tenant: Uuid,
    id: &str,
    status: &str,
    performed_by: Option<&str>,
) -> Result<(Value, Option<&'static str>), ApiError> {
    let cur: Option<(String, Option<String>, bool, bool)> = sqlx::query_as(
        r#"SELECT status::text, "orderId",
             "pickedUpAt" IS NOT NULL, "deliveredAt" IS NOT NULL
           FROM "Dispatch"
           WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
    )
    .bind(tenant)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((current, order_id, picked, delivered)) = cur else {
        return Err(ApiError::not_found("Dispatch not found"));
    };
    let Some(order_id) = order_id else {
        return Err(ApiError::bad(
            "This dispatch is not assigned to an order yet — assign it before changing its status.",
        ));
    };
    let allowed = allowed_transitions(&current);
    if !allowed.contains(&status) {
        return Err(ApiError::bad(format!(
            "Cannot transition from \"{current}\" to \"{status}\". Allowed: {}",
            if allowed.is_empty() {
                "none".to_string()
            } else {
                allowed.join(", ")
            }
        )));
    }
    // Stock deduct seam: fatal in Node, refuse before any write.
    if status == "HANDED_OVER" || status == "IN_TRANSIT" {
        return Err(ApiError::seam(
            "stock deduct (operateManaged/operatePhysical/fulfillAllocated leaves not exposed to dispatch)",
        ));
    }
    let sync = evaluate_sync(conn, tenant, &order_id, status, performed_by).await?;
    if let Some(sync) = &sync {
        if sync.target == "Cancelled" {
            return Err(ApiError::seam(
                "stock restoreForOrder (cancel-return stock leaves not exposed to dispatch)",
            ));
        }
        if sync.target == "Return Pending" {
            return Err(ApiError::seam(
                "stock hold-reservation (RETURN_HOLD re-reserve leaves not exposed to dispatch)",
            ));
        }
    }
    let claimed: Option<(String,)> = sqlx::query_as(
        r#"UPDATE "Dispatch" SET
             status = $4::"DispatchStatus",
             "handedOverAt" = CASE WHEN $4 = 'HANDED_OVER'
               THEN (now() AT TIME ZONE 'UTC') ELSE "handedOverAt" END,
             "deliveredAt" = CASE
               WHEN $4 = 'RETURNED' THEN NULL
               WHEN $4 = 'DELIVERED' AND NOT $5
                 THEN (now() AT TIME ZONE 'UTC')
               ELSE "deliveredAt" END,
             "pickedUpAt" = CASE WHEN $6 AND NOT $7
               THEN (now() AT TIME ZONE 'UTC') ELSE "pickedUpAt" END,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE tenant_id = $1::uuid AND id = $2
             AND status = $3::"DispatchStatus"
           RETURNING id"#,
    )
    .bind(tenant)
    .bind(id)
    .bind(&current)
    .bind(status)
    .bind(delivered)
    .bind(implies_pickup(status))
    .bind(picked)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if claimed.is_none() {
        // Lost race: current row + panelCancelPending, success.
        let mut row = row_by_id(conn, tenant, id)
            .await?
            .ok_or_else(|| ApiError::not_found("Dispatch not found"))?;
        let pending = is_panel_cancel_pending(&row);
        row["panelCancelPending"] = json!(pending);
        return Ok((row, None));
    }
    let mut synced = None;
    if let Some(sync) = &sync {
        apply_sync(conn, tenant, &order_id, status, performed_by, sync).await?;
        synced = Some(sync.target);
    }
    if status == "DELIVERED" || status == "RETURNED" {
        refresh_recognition(conn, tenant, &order_id).await?;
    }
    let row = row_by_id(conn, tenant, id)
        .await?
        .ok_or_else(|| ApiError::not_found("Dispatch not found"))?;
    Ok((row, synced))
}

fn money_number(text: &str) -> Value {
    Decimal::from_str(text)
        .ok()
        .and_then(|d| serde_json::Number::from_str(&d.normalize().to_string()).ok())
        .map(Value::Number)
        .unwrap_or(json!(0))
}

pub(super) async fn cancel_preview(
    conn: &mut PgConnection,
    tenant: Uuid,
    order_id: &str,
) -> Result<Value, ApiError> {
    let order: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "Order"
           WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
    )
    .bind(tenant)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if order.is_none() {
        return Err(ApiError::not_found("Order not found"));
    }
    let live: Vec<(String, Option<String>, Option<String>)> = sqlx::query_as(
        r#"SELECT id, "consignmentId", "trackingCode" FROM "Dispatch"
           WHERE tenant_id = $1::uuid AND "orderId" = $2
             AND status::text <> 'CANCELLED'"#,
    )
    .bind(tenant)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let syncable = live.iter().any(|(_, c, t)| c.is_some() || t.is_some());
    // Courier verification seam absent: Node fallback is local
    // rows with verificationFailed=true (designed path).
    let (attempted, failed) = if syncable {
        tracing::warn!(
            "dispatch cancel-preview courier verification seam (CourierTrackingService) not wired in Rust; local fallback"
        );
        (true, true)
    } else {
        (false, false)
    };
    let ids: Vec<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "Dispatch"
           WHERE tenant_id = $1::uuid AND "orderId" = $2
           ORDER BY "createdAt" ASC, id ASC"#,
    )
    .bind(tenant)
    .bind(order_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(db_err)?;
    let mut dispatches = Vec::new();
    let mut blocked_reason: Option<String> = None;
    for (dispatch_id,) in &ids {
        let Some(mut row) = row_by_id(conn, tenant, dispatch_id).await? else {
            continue;
        };
        let status = row.get("status").and_then(Value::as_str).unwrap_or("");
        if status != "CANCELLED" && blocked_reason.is_none() {
            let e = eligibility(&row);
            if !e.eligible {
                blocked_reason = e.reason;
            }
        }
        row["cancelEligibility"] = if status.is_empty() {
            Value::Null
        } else {
            eligibility_json(&row)
        };
        dispatches.push(row);
    }
    let sums: (String, String) = sqlx::query_as(
        r#"SELECT
             COALESCE((SELECT SUM(p.amount) FROM "Payment" p
               WHERE p.tenant_id = $1::uuid AND p."orderId" = $2
                 AND p.status::text = 'PAID'), 0)::text,
             COALESCE((SELECT SUM(r.amount) FROM "Refund" r
               WHERE r.tenant_id = $1::uuid AND r."orderId" = $2
                 AND r.status::text IN ('approved', 'completed')
                 AND r.method IS NULL), 0)::text"#,
    )
    .bind(tenant)
    .bind(order_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let outstanding = Decimal::from_str(&sums.0).unwrap_or_default()
        - Decimal::from_str(&sums.1).unwrap_or_default();
    #[allow(clippy::type_complexity)]
    let paid: Vec<(
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
        String,
        String,
    )> = sqlx::query_as(
        r#"SELECT p.id, p."gatewayCode", p.account, p."accountId",
                 p.amount::text,
                 to_char(p."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                 COALESCE((SELECT SUM(r.amount) FROM "Refund" r
                   WHERE r.tenant_id = $1::uuid
                     AND r."sourcePaymentId" = p.id
                     AND r.status::text IN ('pending', 'approved', 'completed')), 0)::text
               FROM "Payment" p
               WHERE p.tenant_id = $1::uuid AND p."orderId" = $2
                 AND p.status::text = 'PAID' AND p.amount > 0
               ORDER BY p."createdAt" ASC, p.id ASC"#,
    )
    .bind(tenant)
    .bind(order_id)
    .fetch_all(conn)
    .await
    .map_err(db_err)?;
    let payments: Vec<Value> = paid
        .into_iter()
        .map(
            |(id, gateway, account, account_id, amount, created, refunded)| {
                let amount_d = Decimal::from_str(&amount).unwrap_or_default();
                let refunded_d = Decimal::from_str(&refunded).unwrap_or_default();
                let refundable = (amount_d - refunded_d).max(Decimal::ZERO);
                json!({
                    "id": id, "gatewayCode": gateway, "account": account,
                    "accountId": account_id,
                    "amount": money_number(&amount_d.to_string()),
                    "createdAt": created,
                    "refunded": money_number(&refunded_d.to_string()),
                    "refundable": money_number(&refundable.to_string()),
                })
            },
        )
        .collect();
    Ok(json!({
        "orderId": order_id,
        "verificationAttempted": attempted,
        "verificationFailed": failed,
        "blockedReason": blocked_reason,
        "dispatches": dispatches,
        "outstanding": money_number(&outstanding.to_string()),
        "payments": payments,
    }))
}

/// Sync guards: (id, courier, consignmentId) per requested id.
pub(super) async fn sync_guards(
    conn: &mut PgConnection,
    tenant: Uuid,
    ids: &[String],
) -> Result<Vec<Option<(String, Option<String>)>>, ApiError> {
    let mut out = Vec::new();
    for id in ids {
        let row: Option<(String, Option<String>)> = sqlx::query_as(
            r#"SELECT courier::text, "consignmentId" FROM "Dispatch"
               WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
        )
        .bind(tenant)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
        out.push(row);
    }
    Ok(out)
}
