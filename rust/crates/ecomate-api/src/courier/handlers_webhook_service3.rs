//! Courier webhook service leg: Carrybee (Node handleCarrybee /
//! handleCreateFailed / recordCarrybeeAttemptOnly).

use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers_webhook_advance::{dispatch_to_order, try_advance};
use super::handlers_webhook_repo as wr;
use super::handlers_webhook_repo::{apply_return_signal, mapped, present, success, truthy};
use super::handlers_webhook_timeline::{add_timeline, definite_paid_amount, extra_map};
use super::repo;

/// POST carrybee service leg.
pub(super) async fn handle_carrybee(
    conn: &mut PgConnection,
    t: Uuid,
    body: &Value,
) -> Result<Value, ApiError> {
    let event = wr::opt_field(body, "event").unwrap_or_default();
    if event == "webhook_integration" {
        return Ok(success("Webhook integration successful"));
    }
    if event == "order.create-failed" {
        return create_failed(conn, t, body).await;
    }
    let consignment = wr::opt_field(body, "consignment_id").unwrap_or_default();
    if consignment.is_empty() {
        return Err(ApiError::bad("Missing consignment_id"));
    }
    let merchant = wr::opt_field(body, "merchant_order_id");
    let order = wr::find_order(
        conn,
        t,
        "carrybee",
        &consignment,
        merchant.as_deref(),
        event == "order.exchange",
    )
    .await?;
    let Some(order) = order else {
        if let Some(status) = mapped("carrybee", &event) {
            return wr::upsert_unmatched(
                conn,
                t,
                "carrybee",
                &consignment,
                merchant.as_deref(),
                status,
                body,
                Some(&event),
            )
            .await;
        }
        return Err(ApiError::not_found(format!(
            "Order not found for consignment {consignment}"
        )));
    };
    if event == "order.delivery-failed" {
        return attempt_only(conn, t, &order.id, &consignment, &event, body).await;
    }
    let Some(dispatch_status) = mapped("carrybee", &event) else {
        return Ok(success("No status change needed"));
    };
    // Node: pickup-cancelled maps CANCELLED directly (no
    // resolveCancelledStatus on the carrybee leg).
    wr::set_order_courier(conn, t, &order.id, &event, "carrybee", None).await?;
    wr::fill_manual(conn, t, &order.id, "carrybee", &consignment, None).await?;
    wr::upsert_dispatch(
        conn,
        t,
        Some(&order.id),
        "carrybee",
        &consignment,
        dispatch_status,
        body,
        Some(&event),
        None,
    )
    .await?;
    add_timeline(
        conn,
        t,
        &order.id,
        "carrybee",
        dispatch_status,
        &extra_map(&[
            ("reason", truthy(body.get("reason"))),
            ("collected_amount", definite_paid_amount(body)),
            ("remarks", truthy(body.get("remarks"))),
            ("attempt", present(body.get("attempt"))),
            ("agent_name", truthy(body.get("agent_name"))),
            ("agent_phone", truthy(body.get("agent_phone"))),
            (
                "invoice_number",
                present(body.get("invoice_id"))
                    .filter(|v| v != &json!(""))
                    .or_else(|| present(body.get("invoice_number")).filter(|v| v != &json!(""))),
            ),
            (
                "payment_status",
                present(body.get("payment_status")).filter(|v| v != &json!("")),
            ),
        ]),
    )
    .await?;
    if let Some(target) = dispatch_to_order("carrybee", dispatch_status) {
        try_advance(
            conn,
            t,
            &order.id,
            target,
            dispatch_status == "PARTIAL",
            "carrybee",
        )
        .await?;
    }
    apply_return_signal(
        conn,
        t,
        &order.id,
        "carrybee",
        &event,
        None,
        wr::opt_field(body, "reason").as_deref(),
        None,
    )
    .await?;
    Ok(success("Webhook received successfully."))
}

/// order.create-failed: no consignment, no fabricated dispatch;
/// CANCELLED only on a pre-existing optimistic record.
async fn create_failed(conn: &mut PgConnection, t: Uuid, body: &Value) -> Result<Value, ApiError> {
    let merchant = wr::field(body, "merchant_order_id");
    if merchant.is_empty() {
        return Err(ApiError::bad("Missing merchant_order_id"));
    }
    let cut = ecomate_domain::courier::normalize_invoice_for_compare(Some(&merchant));
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "Order" WHERE tenant_id=$1::uuid
           AND "displayId"=$2
           AND "courierService"='carrybee'::"CourierService"
           AND "trashedAt" IS NULL ORDER BY id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(&cut)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let Some((order_id,)) = row else {
        return Err(ApiError::not_found(format!(
            "Order not found for merchant_order_id {merchant}"
        )));
    };
    wr::set_order_courier(conn, t, &order_id, "order.create-failed", "carrybee", None).await?;
    let optimistic: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "Dispatch" WHERE tenant_id=$1::uuid
           AND "orderId"=$2 AND courier='carrybee'::"CourierService"
           ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(&order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if let Some((id,)) = &optimistic {
        sqlx::query(
            r#"UPDATE "Dispatch" SET status='CANCELLED'::"DispatchStatus",
                 "courierStatus"='order.create-failed',
                 "lastSyncedAt"=now(), "updatedAt"=now()
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(id)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    let reason = wr::opt_field(body, "reason").unwrap_or_else(|| "unknown reason".into());
    let causes = match body.get("causes").filter(|v| !v.is_null()) {
        Some(c) => format!(" — causes: {c}"),
        None => String::new(),
    };
    add_timeline(
        conn,
        t,
        &order_id,
        "carrybee",
        "order.create-failed",
        &extra_map(&[
            ("reason", present(body.get("reason"))),
            (
                "remarks",
                Some(json!(format!(
                    "Create failed: {reason}{causes} — {}",
                    if optimistic.is_some() {
                        "optimistic dispatch marked CANCELLED"
                    } else {
                        "no dispatch created"
                    }
                ))),
            ),
        ]),
    )
    .await?;
    Ok(success("Create failure recorded"))
}

/// Failed delivery attempt: raw recorded, workflow unchanged.
async fn attempt_only(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    consignment: &str,
    event: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    wr::set_order_courier(conn, t, order_id, event, "carrybee", None).await?;
    match wr::dispatch_by_consignment(conn, t, "carrybee", consignment).await? {
        Some((id, _)) => wr::set_dispatch_raw(conn, t, &id, event).await?,
        None => wr::fill_manual(conn, t, order_id, "carrybee", consignment, None).await?,
    }
    add_timeline(
        conn,
        t,
        order_id,
        "carrybee",
        event,
        &extra_map(&[
            ("reason", truthy(body.get("reason"))),
            ("collected_amount", present(body.get("collected_amount"))),
            ("remarks", truthy(body.get("remarks"))),
            ("attempt", present(body.get("attempt"))),
            ("agent_name", truthy(body.get("agent_name"))),
            ("agent_phone", truthy(body.get("agent_phone"))),
        ]),
    )
    .await?;
    Ok(success("Delivery attempt recorded — no status change"))
}
