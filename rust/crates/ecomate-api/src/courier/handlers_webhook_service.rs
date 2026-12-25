//! Courier webhook service legs: Steadfast + Pathao (Node
//! courier-webhook.service.ts handleSteadfast/handlePathao).
//! Status mapping via domain 111-entry map_courier_status;
//! Node special cases (cancelled/unknown/exceptional/return
//! labels, record-only types) preserved verbatim.

use serde_json::{Map, Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers_webhook_advance::{dispatch_to_order, try_advance};
use super::handlers_webhook_repo as wr;
use super::handlers_webhook_repo::{mapped, present, success};
use super::handlers_webhook_returns::record_return_signal;
use super::handlers_webhook_timeline::{add_timeline, extra_map};
use super::repo;

/// Best-effort link-only Return (Node linkCourierReturn never
/// fails the webhook): savepoint so a failure cannot poison tx.
async fn link_return_best_effort(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    courier_return_id: Option<&str>,
    status: &str,
    reason: Option<&str>,
) {
    let _ = sqlx::query("SAVEPOINT wh_link").execute(&mut *conn).await;
    let result = record_return_signal(
        conn,
        t,
        order_id,
        "steadfast",
        status,
        "IN_PROGRESS",
        "FULL",
        courier_return_id,
        reason,
        Some(false),
    )
    .await;
    match result {
        Ok(_) => {
            let _ = sqlx::query("RELEASE SAVEPOINT wh_link")
                .execute(&mut *conn)
                .await;
        }
        Err(_) => {
            let _ = sqlx::query("ROLLBACK TO SAVEPOINT wh_link")
                .execute(&mut *conn)
                .await;
            tracing::warn!(order_id, "return link failed (record-only path)");
        }
    }
}

const RECORD_ONLY: [&str; 6] = [
    "return_list_accepted",
    "payment_request",
    "cancel_request",
    "return_request",
    "pickup_request",
    "user_update",
];

/// POST steadfast service leg.
pub(super) async fn handle_steadfast(
    conn: &mut PgConnection,
    t: Uuid,
    body: &Value,
) -> Result<Value, ApiError> {
    let notification = wr::opt_field(body, "notification_type").unwrap_or_default();
    if notification == "consignment_update" {
        return consignment_update(conn, t, body).await;
    }
    if RECORD_ONLY.contains(&notification.as_str()) {
        return steadfast_record_only(conn, t, body, &notification).await;
    }
    let consignment = wr::field(body, "consignment_id");
    if consignment.is_empty() {
        return Err(ApiError::bad("Missing consignment_id"));
    }
    let invoice = wr::opt_field(body, "invoice");
    let order = wr::find_order(
        conn,
        t,
        "steadfast",
        &consignment,
        invoice.as_deref(),
        false,
    )
    .await?;
    let raw = wr::opt_field(body, "status")
        .unwrap_or_default()
        .to_lowercase();
    let Some(order) = order else {
        if notification != "tracking_update"
            && !raw.contains("return")
            && raw != "unknown"
            && raw != "exceptional"
            && let Some(status) = mapped("steadfast", &raw)
        {
            // Node map: cancelled is null there (conditional),
            // so an unmatched cancelled never records.
            if raw != "cancelled" {
                return wr::upsert_unmatched(
                    conn,
                    t,
                    "steadfast",
                    &consignment,
                    invoice.as_deref(),
                    status,
                    body,
                    Some(&raw),
                )
                .await;
            }
        }
        return Err(ApiError::not_found(format!(
            "Order not found for consignment {consignment}"
        )));
    };
    if notification == "tracking_update" {
        let msg =
            wr::opt_field(body, "tracking_message").unwrap_or_else(|| "Tracking update".into());
        wr::fill_manual(
            conn,
            t,
            &order.id,
            "steadfast",
            &consignment,
            wr::opt_field(body, "tracking_code").as_deref(),
        )
        .await?;
        add_timeline(conn, t, &order.id, "steadfast", &msg, &Map::new()).await?;
        return Ok(success("Tracking update received"));
    }
    if raw.contains("return") {
        return Ok(success("No status change needed"));
    }
    if raw == "unknown" || raw == "exceptional" {
        return steadfast_kept(conn, t, &order.id, &consignment, body, &raw).await;
    }
    let dispatch_status = if raw == "cancelled" {
        Some(wr::resolve_cancelled_status(conn, t, &order.id).await?)
    } else {
        mapped("steadfast", &raw)
    };
    let Some(dispatch_status) = dispatch_status else {
        return Ok(success("No status change needed"));
    };
    wr::set_order_courier(conn, t, &order.id, &raw, "steadfast", None).await?;
    wr::fill_manual(
        conn,
        t,
        &order.id,
        "steadfast",
        &consignment,
        wr::opt_field(body, "tracking_code").as_deref(),
    )
    .await?;
    wr::upsert_dispatch(
        conn,
        t,
        Some(&order.id),
        "steadfast",
        &consignment,
        dispatch_status,
        body,
        Some(&raw),
        None,
    )
    .await?;
    add_timeline(
        conn,
        t,
        &order.id,
        "steadfast",
        dispatch_status,
        &Map::new(),
    )
    .await?;
    if let Some(target) = dispatch_to_order("steadfast", dispatch_status) {
        try_advance(
            conn,
            t,
            &order.id,
            target,
            raw == "partial_delivered",
            "steadfast",
        )
        .await?;
    }
    if raw == "cancelled" && dispatch_status == "RETURN_PENDING" {
        record_return_signal(
            conn,
            t,
            &order.id,
            "steadfast",
            &raw,
            "IN_PROGRESS",
            "FULL",
            Some(&consignment),
            None,
            None,
        )
        .await?;
    }
    Ok(success("Webhook received successfully."))
}

/// unknown/exceptional: keep workflow status, raw + timeline alert.
async fn steadfast_kept(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    consignment: &str,
    body: &Value,
    raw: &str,
) -> Result<Value, ApiError> {
    wr::set_order_courier(conn, t, order_id, raw, "steadfast", None).await?;
    let existing = if raw == "exceptional" {
        // Node probes by order+courier+consignment.
        let row: Option<(String, String)> = sqlx::query_as(
            r#"SELECT id, status::text FROM "Dispatch"
               WHERE tenant_id=$1::uuid AND "orderId"=$2
                 AND courier='steadfast'::"CourierService"
                 AND "consignmentId"=$3 ORDER BY id ASC LIMIT 1"#,
        )
        .bind(t)
        .bind(order_id)
        .bind(consignment)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        row
    } else {
        wr::dispatch_by_consignment(conn, t, "steadfast", consignment).await?
    };
    let prev_status = existing.as_ref().map(|(_, s)| s.clone());
    match &existing {
        Some((id, _)) => wr::set_dispatch_raw(conn, t, id, raw).await?,
        None => {
            if raw == "unknown" {
                wr::fill_manual(
                    conn,
                    t,
                    order_id,
                    "steadfast",
                    consignment,
                    wr::opt_field(body, "tracking_code").as_deref(),
                )
                .await?;
            }
        }
    }
    if raw == "exceptional" {
        wr::fill_manual(
            conn,
            t,
            order_id,
            "steadfast",
            consignment,
            wr::opt_field(body, "tracking_code").as_deref(),
        )
        .await?;
        add_timeline(
            conn,
            t,
            order_id,
            "steadfast",
            "exceptional",
            &extra_map(&[(
                "remarks",
                Some(json!(format!(
                    "Parcel lost, damaged or off the normal path — dispatch status kept \
                     ({}); contact Steadfast support",
                    prev_status.as_deref().unwrap_or("unknown")
                ))),
            )]),
        )
        .await?;
        Ok(success("Exception recorded — status kept, staff alerted"))
    } else {
        add_timeline(
            conn,
            t,
            order_id,
            "steadfast",
            "unknown",
            &extra_map(&[(
                "remarks",
                Some(json!(
                    "Courier reports state unknown — dispatch status kept; \
                     needs staff review"
                )),
            )]),
        )
        .await?;
        Ok(success(
            "Unknown state recorded — status kept, staff alerted",
        ))
    }
}

/// consignment_update: address/COD applied, no status change.
/// COD leg updates Dispatch.courierAmount then recomputes COD
/// mismatch alerts in the same tx (Node codMismatch.recompute).
async fn consignment_update(
    conn: &mut PgConnection,
    t: Uuid,
    body: &Value,
) -> Result<Value, ApiError> {
    let consignment = wr::field(body, "consignment_id");
    let invoice = wr::opt_field(body, "invoice");
    if consignment.is_empty() && invoice.is_none() {
        return Err(ApiError::bad("Missing consignment_id"));
    }
    let order = wr::find_order(
        conn,
        t,
        "steadfast",
        &consignment,
        invoice.as_deref(),
        false,
    )
    .await?
    .ok_or_else(|| {
        ApiError::not_found(format!(
            "Order not found for consignment {}",
            if consignment.is_empty() {
                invoice.as_deref().unwrap_or_default()
            } else {
                &consignment
            }
        ))
    })?;
    let changed: Vec<String> = body
        .get("changed")
        .and_then(Value::as_array)
        .map(|a| a.iter().map(|v| wr::js_string(Some(v))).collect())
        .unwrap_or_default();
    let values = body.get("values").cloned().unwrap_or_else(|| json!({}));
    if let Some(key) = changed
        .iter()
        .find(|k| ["cus_address", "recipient_address", "address"].contains(&k.as_str()))
        && let Some(v) = values.get(key).filter(|v| !v.is_null())
    {
        let new_address = wr::js_string(Some(v));
        let row: Option<(Value,)> = sqlx::query_as(
            r#"SELECT COALESCE("shippingAddress",'{}'::jsonb)
                   FROM "Order" WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(&order.id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let mut base = row.map(|r| r.0).unwrap_or_else(|| json!({}));
        if !base.is_object() {
            base = json!({});
        }
        base["address"] = json!(new_address);
        base["addressLine"] = json!(new_address);
        sqlx::query(
            r#"UPDATE "Order" SET "shippingAddress"=$3::jsonb,
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(&order.id)
        .bind(base.to_string())
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    if let Some(key) = changed
        .iter()
        .find(|k| ["cod_amount", "cod", "collectable_amount"].contains(&k.as_str()))
        && let Some(v) = values.get(key).filter(|v| !v.is_null())
    {
        let amount = match v {
            Value::Number(n) => n.as_f64(),
            Value::String(s) => s.parse::<f64>().ok(),
            _ => None,
        };
        if let Some(amount) = amount.filter(|a| a.is_finite()) {
            if !consignment.is_empty()
                && let Some((id, _)) =
                    wr::dispatch_by_consignment(conn, t, "steadfast", &consignment).await?
            {
                sqlx::query(
                    r#"UPDATE "Dispatch" SET "courierAmount"=$3::numeric,
                                 "updatedAt"=now()
                               WHERE tenant_id=$1::uuid AND id=$2"#,
                )
                .bind(t)
                .bind(&id)
                .bind(amount.to_string())
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?;
            }
            crate::cod_mismatch::recompute(conn, t, &order.id)
                .await
                .map_err(|e| ApiError(e.0))?;
        }
    }
    wr::fill_manual(
        conn,
        t,
        &order.id,
        "steadfast",
        &consignment,
        wr::opt_field(body, "tracking_id").as_deref(),
    )
    .await?;
    add_timeline(
        conn,
        t,
        &order.id,
        "steadfast",
        "consignment_update",
        &extra_map(&[(
            "remarks",
            Some(json!(format!(
                "Changed: {} — values applied, no status change",
                if changed.is_empty() {
                    "unknown".to_string()
                } else {
                    changed.join(", ")
                }
            ))),
        )]),
    )
    .await?;
    Ok(success("Consignment update recorded"))
}

/// Informational types: timeline + link-only return, no workflow.
async fn steadfast_record_only(
    conn: &mut PgConnection,
    t: Uuid,
    body: &Value,
    notification: &str,
) -> Result<Value, ApiError> {
    if notification == "return_list_accepted" {
        return return_list_accepted(conn, t, body).await;
    }
    let consignment = wr::field(body, "consignment_id");
    let invoice = wr::opt_field(body, "invoice");
    let order = if !consignment.is_empty() || invoice.is_some() {
        wr::find_order(
            conn,
            t,
            "steadfast",
            &consignment,
            invoice.as_deref(),
            false,
        )
        .await?
    } else {
        None
    };
    if let Some(order) = order {
        let key = if consignment.is_empty() {
            invoice.clone().unwrap_or_default()
        } else {
            consignment.clone()
        };
        wr::fill_manual(conn, t, &order.id, "steadfast", &key, None).await?;
        let mut extra = Map::new();
        for k in [
            "return_list_id",
            "return_request_id",
            "payment_request_id",
            "cancel_request_id",
            "pickup_request_id",
            "reason",
        ] {
            if let Some(v) = present(body.get(k)) {
                extra.insert(k.into(), v);
            }
        }
        extra.insert(
            "remarks".into(),
            json!(format!("{notification} recorded — no status change")),
        );
        add_timeline(conn, t, &order.id, "steadfast", notification, &extra).await?;
        if notification == "return_request" {
            link_return_best_effort(
                conn,
                t,
                &order.id,
                wr::opt_field(body, "return_request_id").as_deref(),
                notification,
                wr::opt_field(body, "reason").as_deref(),
            )
            .await;
        }
    }
    Ok(success("Informational event recorded"))
}

async fn return_list_accepted(
    conn: &mut PgConnection,
    t: Uuid,
    body: &Value,
) -> Result<Value, ApiError> {
    let return_list_id = wr::opt_field(body, "return_list_id");
    let mut consignments: Vec<String> = body
        .get("consignments")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .map(|v| wr::js_string(Some(v)).trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    if consignments.is_empty() {
        let single = wr::field(body, "consignment_id");
        if !single.is_empty() {
            consignments.push(single);
        }
    }
    for cid in &consignments {
        let Some(order) = wr::find_order(conn, t, "steadfast", cid, None, false).await? else {
            continue;
        };
        wr::fill_manual(conn, t, &order.id, "steadfast", cid, None).await?;
        add_timeline(
            conn,
            t,
            &order.id,
            "steadfast",
            "return_list_accepted",
            &extra_map(&[
                ("return_list_id", return_list_id.clone().map(Value::String)),
                (
                    "remarks",
                    Some(json!("return_list_accepted recorded — no status change")),
                ),
            ]),
        )
        .await?;
        link_return_best_effort(
            conn,
            t,
            &order.id,
            return_list_id.as_deref(),
            "return_list_accepted",
            None,
        )
        .await;
    }
    Ok(success("Informational event recorded"))
}
