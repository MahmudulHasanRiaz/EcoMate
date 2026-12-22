//! Courier webhook service legs: Pathao + RedX (Node
//! handlePathao/handleRedx/handleRedxPaid).

use serde_json::{Map, Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers_webhook_advance::{dispatch_to_order, try_advance};
use super::handlers_webhook_repo as wr;
use super::handlers_webhook_repo::{apply_return_signal, mapped, present, success, truthy};
use super::handlers_webhook_returns::record_return_signal;
use super::handlers_webhook_timeline::{add_timeline, definite_paid_amount, extra_map};

/// POST pathao service leg.
pub(super) async fn handle_pathao(
    conn: &mut PgConnection,
    t: Uuid,
    body: &Value,
) -> Result<Value, ApiError> {
    let event = wr::opt_field(body, "event").unwrap_or_default();
    if event == "webhook_integration" {
        return Ok(success("Webhook integration successful"));
    }
    if event.starts_with("store.") {
        return Ok(success("Store event, no action needed"));
    }
    let consignment = wr::field(body, "consignment_id");
    if consignment.is_empty() {
        return Err(ApiError::bad("Missing consignment_id"));
    }
    let merchant = wr::opt_field(body, "merchant_order_id");
    let order = wr::find_order(conn, t, "pathao", &consignment, merchant.as_deref(), false).await?;
    let Some(order) = order else {
        return wr::upsert_unmatched(
            conn,
            t,
            "pathao",
            &consignment,
            merchant.as_deref(),
            mapped("pathao", &event).unwrap_or("DISPATCHED"),
            body,
            Some(&event),
        )
        .await;
    };
    let dispatch_status = mapped("pathao", &event);
    let Some(dispatch_status) = dispatch_status else {
        // Skip-status: raw recorded, workflow unchanged.
        wr::set_order_courier(conn, t, &order.id, &event, "pathao", None).await?;
        match wr::dispatch_by_consignment(conn, t, "pathao", &consignment).await? {
            Some((id, _)) => wr::set_dispatch_raw(conn, t, &id, &event).await?,
            None => {
                wr::fill_manual(
                    conn,
                    t,
                    &order.id,
                    "pathao",
                    &consignment,
                    wr::opt_field(body, "tracking_code").as_deref(),
                )
                .await?
            }
        }
        add_timeline(
            conn,
            t,
            &order.id,
            "pathao",
            &event,
            &extra_map(&[
                ("delivery_fee", present(body.get("delivery_fee"))),
                ("reason", truthy(body.get("reason"))),
                ("collected_amount", present(body.get("collected_amount"))),
            ]),
        )
        .await?;
        return Ok(success("No status change needed"));
    };
    let dispatch_status = if event == "order.pickup-cancelled" {
        wr::resolve_cancelled_status(conn, t, &order.id).await?
    } else {
        dispatch_status
    };
    wr::set_order_courier(conn, t, &order.id, &event, "pathao", None).await?;
    wr::fill_manual(
        conn,
        t,
        &order.id,
        "pathao",
        &consignment,
        wr::opt_field(body, "tracking_code").as_deref(),
    )
    .await?;
    wr::upsert_dispatch(
        conn,
        t,
        Some(&order.id),
        "pathao",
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
        "pathao",
        dispatch_status,
        &extra_map(&[
            ("reason", truthy(body.get("reason"))),
            ("attempt", present(body.get("attempt"))),
            ("agent_name", truthy(body.get("agent_name"))),
            ("agent_phone", truthy(body.get("agent_phone"))),
            ("collected_amount", definite_paid_amount(body)),
            ("return_type", truthy(body.get("return_type"))),
            (
                "return_consignment_id",
                truthy(body.get("return_consignment_id")),
            ),
            (
                "invoice_number",
                present(body.get("invoice_id")).filter(|v| v != &json!("")),
            ),
        ]),
    )
    .await?;
    if let Some(target) = dispatch_to_order("pathao", dispatch_status) {
        try_advance(
            conn,
            t,
            &order.id,
            target,
            dispatch_status == "PARTIAL",
            "pathao",
        )
        .await?;
    }
    let return_type = if event == "order.return-id-created" {
        let raw = wr::js_string(body.get("return_type")).to_lowercase();
        Some(if raw.contains("exchange") {
            "EXCHANGE"
        } else if raw.contains("partial") {
            "PARTIAL"
        } else {
            "FULL"
        })
    } else {
        None
    };
    let has_signal =
        ecomate_domain::courier::map_courier_return_signal("pathao", Some(&event)).is_some();
    if has_signal {
        apply_return_signal(
            conn,
            t,
            &order.id,
            "pathao",
            &event,
            wr::opt_field(body, "return_consignment_id").as_deref(),
            wr::opt_field(body, "reason").as_deref(),
            return_type,
        )
        .await?;
    } else if event == "order.pickup-cancelled" && dispatch_status == "RETURN_PENDING" {
        record_return_signal(
            conn,
            t,
            &order.id,
            "pathao",
            &event,
            "IN_PROGRESS",
            "FULL",
            None,
            None,
            None,
        )
        .await?;
    }
    Ok(success("Webhook received successfully."))
}

/// POST redx service leg.
pub(super) async fn handle_redx(
    conn: &mut PgConnection,
    t: Uuid,
    body: &Value,
) -> Result<Value, ApiError> {
    let tracking = wr::opt_field(body, "tracking_number");
    let status = wr::opt_field(body, "status")
        .unwrap_or_default()
        .to_lowercase();
    let invoice = wr::opt_field(body, "invoice_number");
    let message_en = wr::opt_field(body, "message_en");
    let delivery_type = wr::opt_field(body, "delivery_type");
    if tracking.is_none() && invoice.is_none() {
        return Err(ApiError::bad("Missing tracking_number"));
    }
    let mut order = match &tracking {
        Some(tr) => wr::order_by_tracking(conn, t, tr).await?,
        None => None,
    };
    if order.is_none()
        && let Some(inv) = &invoice
    {
        let exchange = delivery_type
            .as_deref()
            .is_some_and(|d| d.starts_with("exchange"));
        order = wr::resolve_invoice_target(conn, t, "redx", inv, exchange).await?;
    }
    let partial_override =
        status == "delivered" && delivery_type.as_deref() == Some("partial-delivery");
    let Some(order) = order else {
        let unmatched = if partial_override {
            Some("PARTIAL")
        } else {
            mapped("redx", &status)
        };
        if let (Some(tr), Some(st)) = (&tracking, unmatched)
            && status != "paid"
        {
            return wr::upsert_unmatched(
                conn,
                t,
                "redx",
                tr,
                invoice.as_deref(),
                st,
                body,
                Some(&status),
            )
            .await;
        }
        return Err(ApiError::not_found(format!(
            "Order not found for tracking {}",
            tracking
                .as_deref()
                .or(invoice.as_deref())
                .unwrap_or_default()
        )));
    };
    if status == "paid" {
        return redx_paid(
            conn,
            t,
            &order.id,
            tracking.as_deref(),
            invoice.as_deref(),
            body,
        )
        .await;
    }
    let dispatch_status = if partial_override {
        Some("PARTIAL")
    } else {
        mapped("redx", &status)
    };
    let Some(dispatch_status) = dispatch_status else {
        return Ok(success("No status change needed"));
    };
    wr::set_order_courier(conn, t, &order.id, &status, "redx", tracking.as_deref()).await?;
    let consignment = tracking
        .clone()
        .or_else(|| invoice.clone())
        .unwrap_or_default();
    wr::fill_manual(conn, t, &order.id, "redx", &consignment, None).await?;
    wr::upsert_dispatch(
        conn,
        t,
        Some(&order.id),
        "redx",
        &consignment,
        dispatch_status,
        body,
        Some(&status),
        None,
    )
    .await?;
    let mut extra = Map::new();
    if let Some(m) = &message_en {
        extra.insert("remarks".into(), json!(m));
    }
    // Node passes delivery_type; addTimelineEntry drops it (no
    // mapped key) — kept out here for the same stored shape.
    add_timeline(conn, t, &order.id, "redx", dispatch_status, &extra).await?;
    if let Some(target) = dispatch_to_order("redx", dispatch_status) {
        try_advance(
            conn,
            t,
            &order.id,
            target,
            dispatch_status == "PARTIAL",
            "redx",
        )
        .await?;
    }
    apply_return_signal(
        conn,
        t,
        &order.id,
        "redx",
        &status,
        tracking.as_deref(),
        message_en.as_deref(),
        None,
    )
    .await?;
    Ok(success("Webhook received successfully."))
}

/// RedX paid = DELIVERED + money identifiers (no Payment row).
async fn redx_paid(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    tracking: Option<&str>,
    invoice: Option<&str>,
    body: &Value,
) -> Result<Value, ApiError> {
    let consignment = tracking.or(invoice).unwrap_or_default();
    wr::set_order_courier(conn, t, order_id, "paid", "redx", tracking).await?;
    wr::fill_manual(conn, t, order_id, "redx", consignment, None).await?;
    wr::upsert_dispatch(
        conn,
        t,
        Some(order_id),
        "redx",
        consignment,
        "DELIVERED",
        body,
        Some("paid"),
        None,
    )
    .await?;
    add_timeline(
        conn,
        t,
        order_id,
        "redx",
        "DELIVERED",
        &extra_map(&[
            ("invoice_number", invoice.map(|v| json!(v))),
            (
                "remarks",
                wr::opt_field(body, "message_en").map(|v| json!(v)),
            ),
            ("collected_amount", definite_paid_amount(body)),
        ]),
    )
    .await?;
    try_advance(conn, t, order_id, "Delivered", false, "redx").await?;
    Ok(success("Webhook received successfully."))
}
