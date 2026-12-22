//! Courier webhook SQL legs (Node courier-webhook.service.ts +
//! courier-manager-drizzle.repository.ts webhook cluster +
//! returns-drizzle upsertCourierReturn). All statements tenant-
//! scoped ($1::uuid); caller owns the transaction (attempt row is
//! a separate tx in handlers_webhook, Node parity).

use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers_webhook_returns::record_return_signal;
use super::handlers_webhook_timeline::refresh_recognition;
use super::repo;

/// JS `String(v ?? '')` for scalar payload fields.
pub(super) fn js_string(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}
/// Trimmed non-empty string field, Node `String(x ?? '').trim()`.
pub(super) fn field(body: &Value, key: &str) -> String {
    js_string(body.get(key)).trim().to_string()
}
/// Node `(body[k] as string) || undefined`: non-empty string only.
pub(super) fn opt_field(body: &Value, key: &str) -> Option<String> {
    body.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}
pub(super) fn now_iso() -> String {
    time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into())
}

const ORDER_COLS: &str = r#"id, "courierStatus", "courierTrackingCode",
    "courierConsignmentId", "trashedAt" IS NOT NULL"#;
type OrderTuple = (String, Option<String>, Option<String>, Option<String>, bool);

/// Resolved order (Node WebhookOrderRow, consumed columns).
#[derive(Clone)]
pub(super) struct OrderRow {
    pub id: String,
}
fn to_order(r: OrderTuple) -> OrderRow {
    OrderRow { id: r.0 }
}

async fn order_where(
    conn: &mut PgConnection,
    t: Uuid,
    sql: &str,
    binds: &[&str],
) -> Result<Option<OrderRow>, ApiError> {
    let mut q = sqlx::query_as::<_, OrderTuple>(sqlx::AssertSqlSafe(sql)).bind(t);
    for b in binds {
        q = q.bind(*b);
    }
    let row = q.fetch_optional(&mut *conn).await.map_err(repo::db_err)?;
    Ok(row.map(to_order))
}

pub(super) async fn order_by_consignment(
    conn: &mut PgConnection,
    t: Uuid,
    consignment: &str,
) -> Result<Option<OrderRow>, ApiError> {
    order_where(
        conn,
        t,
        &format!(
            r#"SELECT {ORDER_COLS} FROM "Order" WHERE tenant_id=$1::uuid
               AND "courierConsignmentId"=$2 AND "trashedAt" IS NULL
               ORDER BY id ASC LIMIT 1"#
        ),
        &[consignment],
    )
    .await
}

async fn dispatch_order_id(
    conn: &mut PgConnection,
    t: Uuid,
    courier: &str,
    consignment: &str,
) -> Result<Option<String>, ApiError> {
    let row: Option<(Option<String>,)> = sqlx::query_as(
        r#"SELECT d."orderId" FROM "Dispatch" d
           JOIN "Order" o ON o.tenant_id=d.tenant_id AND o.id=d."orderId"
           WHERE d.tenant_id=$1::uuid AND d.courier=$2::"CourierService"
             AND d."consignmentId"=$3 AND o."trashedAt" IS NULL
           ORDER BY d.id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(courier)
    .bind(consignment)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row.and_then(|r| r.0))
}

/// Invoice fallback, exchange-aware (Node resolveInvoiceTarget).
pub(super) async fn resolve_invoice_target(
    conn: &mut PgConnection,
    t: Uuid,
    courier: &str,
    invoice: &str,
    exchange_signal: bool,
) -> Result<Option<OrderRow>, ApiError> {
    let cut = ecomate_domain::courier::normalize_invoice_for_compare(Some(invoice));
    let original = order_where(
        conn,
        t,
        &format!(
            r#"SELECT {ORDER_COLS} FROM "Order" WHERE tenant_id=$1::uuid
               AND "displayId"=$2 AND "courierService"=$3::"CourierService"
               AND "trashedAt" IS NULL ORDER BY id ASC LIMIT 1"#
        ),
        &[&cut, courier],
    )
    .await?;
    let Some(original) = original else {
        return Ok(None);
    };
    let count = dispatch_count_with_consignment(conn, t, &original.id, courier).await?;
    if exchange_signal || count > 0 {
        let exchanges: Vec<OrderTuple> = sqlx::query_as(
            r#"SELECT o.id, o."courierStatus", o."courierTrackingCode",
                 o."courierConsignmentId", false
               FROM "Order" o JOIN "OrderStatus" s
                 ON s.tenant_id=o.tenant_id AND s.id=o."statusId"
               WHERE o.tenant_id=$1::uuid AND o.kind='EXCHANGE'::"OrderKind"
                 AND o."exchangeOfOrderId"=$2 AND o."trashedAt" IS NULL
                 AND s.name NOT IN ('Delivered','Cancelled','Returned',
                   'Return Pending')
               ORDER BY o."createdAt" DESC, o.id DESC"#,
        )
        .bind(t)
        .bind(&original.id)
        .fetch_all(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        for ex in exchanges {
            let ex = to_order(ex);
            if dispatch_count_with_consignment(conn, t, &ex.id, courier).await? == 0 {
                return Ok(Some(ex));
            }
        }
    }
    Ok(Some(original))
}

async fn dispatch_count_with_consignment(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    courier: &str,
) -> Result<i64, ApiError> {
    let row: (i64,) = sqlx::query_as(
        r#"SELECT count(*) FROM "Dispatch" WHERE tenant_id=$1::uuid
           AND "orderId"=$2 AND courier=$3::"CourierService"
           AND "consignmentId" IS NOT NULL"#,
    )
    .bind(t)
    .bind(order_id)
    .bind(courier)
    .fetch_one(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(row.0)
}

/// Consignment -> dispatch registry -> invoice (Node find*Order).
pub(super) async fn find_order(
    conn: &mut PgConnection,
    t: Uuid,
    courier: &str,
    consignment: &str,
    invoice: Option<&str>,
    exchange_signal: bool,
) -> Result<Option<OrderRow>, ApiError> {
    if let Some(o) = order_by_consignment(conn, t, consignment).await? {
        return Ok(Some(o));
    }
    if let Some(order_id) = dispatch_order_id(conn, t, courier, consignment).await? {
        let via = order_where(
            conn,
            t,
            &format!(
                r#"SELECT {ORDER_COLS} FROM "Order" WHERE tenant_id=$1::uuid
                   AND id=$2 AND "trashedAt" IS NULL LIMIT 1"#
            ),
            &[&order_id],
        )
        .await?;
        if via.is_some() {
            return Ok(via);
        }
    }
    match invoice {
        Some(inv) if !inv.is_empty() => {
            resolve_invoice_target(conn, t, courier, inv, exchange_signal).await
        }
        _ => Ok(None),
    }
}

/// RedX direct: tracking code + courierService, untrashed.
pub(super) async fn order_by_tracking(
    conn: &mut PgConnection,
    t: Uuid,
    tracking: &str,
) -> Result<Option<OrderRow>, ApiError> {
    order_where(
        conn,
        t,
        &format!(
            r#"SELECT {ORDER_COLS} FROM "Order" WHERE tenant_id=$1::uuid
               AND "courierTrackingCode"=$2
               AND "courierService"='redx'::"CourierService"
               AND "trashedAt" IS NULL ORDER BY id ASC LIMIT 1"#
        ),
        &[tracking],
    )
    .await
}

/// Dispatch probe (id, status) by courier+consignment.
pub(super) async fn dispatch_by_consignment(
    conn: &mut PgConnection,
    t: Uuid,
    courier: &str,
    consignment: &str,
) -> Result<Option<(String, String)>, ApiError> {
    sqlx::query_as(
        r#"SELECT id, status::text FROM "Dispatch" WHERE tenant_id=$1::uuid
           AND courier=$2::"CourierService" AND "consignmentId"=$3
           ORDER BY id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(courier)
    .bind(consignment)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)
}

/// Backfill manual (NULL-consignment) dispatch identifiers.
pub(super) async fn fill_manual(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    courier: &str,
    consignment: &str,
    tracking: Option<&str>,
) -> Result<(), ApiError> {
    if consignment.is_empty() {
        return Ok(());
    }
    if dispatch_by_consignment(conn, t, courier, consignment)
        .await?
        .is_some()
    {
        return Ok(());
    }
    let manual: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "Dispatch" WHERE tenant_id=$1::uuid
           AND "orderId"=$2 AND courier=$3::"CourierService"
           AND "consignmentId" IS NULL
           ORDER BY "createdAt" ASC, id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(order_id)
    .bind(courier)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if let Some((id,)) = manual {
        sqlx::query(
            r#"UPDATE "Dispatch" SET "consignmentId"=$3,
                 "trackingCode"=COALESCE($4,"trackingCode"),
                 "updatedAt"=now()
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(&id)
        .bind(consignment)
        .bind(tracking)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    Ok(())
}

fn implies_pickup(status: &str) -> bool {
    matches!(
        status,
        "PICKED_UP"
            | "IN_TRANSIT"
            | "ASSIGNED_TO_HUB"
            | "ASSIGNED_TO_RIDER"
            | "DELIVERED"
            | "PARTIAL"
            | "RETURN_PENDING"
            | "RETURNED"
    )
}

/// Dispatch upsert: return-sticky, raw status, first-write
/// pickup/delivery stamps (+ recognition refresh on fresh stamp).
#[allow(clippy::too_many_arguments)]
pub(super) async fn upsert_dispatch(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: Option<&str>,
    courier: &str,
    consignment: &str,
    status: &str,
    body: &Value,
    raw_status: Option<&str>,
    invoice_ref: Option<&str>,
) -> Result<(), ApiError> {
    let tracking = opt_field(body, "tracking_code");
    let existing = dispatch_by_consignment(conn, t, courier, consignment).await?;
    let sticky = existing.as_ref().is_some_and(|(_, s)| {
        (s == "RETURN_PENDING" || s == "RETURNED") && (status == "DELIVERED" || status == "PARTIAL")
    });
    let effective = if sticky {
        existing.as_ref().map(|(_, s)| s.as_str()).unwrap_or(status)
    } else {
        status
    };
    sqlx::query(
        r#"INSERT INTO "Dispatch" (id, tenant_id, "orderId", courier,
             "consignmentId", "trackingCode", status, "courierStatus",
             "courierInvoiceRef", "lastSyncedAt", "createdAt", "updatedAt")
           VALUES (gen_random_uuid(),$1::uuid,$2,$3::"CourierService",$4,$5,
             $6::"DispatchStatus",$7,$8,now(),now(),now())
           ON CONFLICT (tenant_id, courier, "consignmentId") DO UPDATE SET
             status=$9::"DispatchStatus",
             "trackingCode"=COALESCE($5,"Dispatch"."trackingCode"),
             "courierStatus"=COALESCE($7,"Dispatch"."courierStatus"),
             "lastSyncedAt"=CASE WHEN $7 IS NULL
               THEN "Dispatch"."lastSyncedAt" ELSE now() END,
             "updatedAt"=now()"#,
    )
    .bind(t)
    .bind(order_id)
    .bind(courier)
    .bind(consignment)
    .bind(&tracking)
    .bind(status)
    .bind(raw_status)
    .bind(invoice_ref)
    .bind(effective)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if implies_pickup(status) {
        sqlx::query(
            r#"UPDATE "Dispatch" SET "pickedUpAt"=now()
               WHERE tenant_id=$1::uuid AND courier=$2::"CourierService"
                 AND "consignmentId"=$3 AND "pickedUpAt" IS NULL"#,
        )
        .bind(t)
        .bind(courier)
        .bind(consignment)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    if effective == "DELIVERED" {
        let stamped = sqlx::query(
            r#"UPDATE "Dispatch" SET "deliveredAt"=now()
               WHERE tenant_id=$1::uuid AND courier=$2::"CourierService"
                 AND "consignmentId"=$3 AND "deliveredAt" IS NULL"#,
        )
        .bind(t)
        .bind(courier)
        .bind(consignment)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        if stamped.rows_affected() > 0
            && let Some(oid) = order_id
        {
            refresh_recognition(conn, t, oid).await?;
        }
    }
    Ok(())
}

/// UNMATCHED dispatch (orderId NULL + invoice verbatim).
#[allow(clippy::too_many_arguments)]
pub(super) async fn upsert_unmatched(
    conn: &mut PgConnection,
    t: Uuid,
    courier: &str,
    consignment: &str,
    invoice: Option<&str>,
    status: &str,
    body: &Value,
    raw_status: Option<&str>,
) -> Result<Value, ApiError> {
    upsert_dispatch(
        conn,
        t,
        None,
        courier,
        consignment,
        status,
        body,
        raw_status,
        invoice,
    )
    .await?;
    Ok(json!({"status": "success",
        "message": "Consignment recorded as unmatched dispatch."}))
}

/// Cancelled: RETURN_PENDING when parcel had progressed.
pub(super) async fn resolve_cancelled_status(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
) -> Result<&'static str, ApiError> {
    let row: Option<(String,)> = sqlx::query_as(
        r#"SELECT id FROM "Dispatch" WHERE tenant_id=$1::uuid
           AND "orderId"=$2 AND status = ANY(ARRAY[
             'HANDED_OVER','PICKED_UP','IN_TRANSIT','ASSIGNED_TO_HUB',
             'ASSIGNED_TO_RIDER','DELIVERED','PARTIAL']::"DispatchStatus"[])
           ORDER BY id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(if row.is_some() {
        "RETURN_PENDING"
    } else {
        "CANCELLED"
    })
}

/// Order courierStatus/courierService (+ tracking keep-if-absent).
pub(super) async fn set_order_courier(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    raw_status: &str,
    courier: &str,
    tracking: Option<&str>,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"UPDATE "Order" SET "courierStatus"=$3,
             "courierService"=$4::"CourierService",
             "courierTrackingCode"=COALESCE(NULLIF($5,''),
               "courierTrackingCode"),
             "updatedAt"=now()
           WHERE tenant_id=$1::uuid AND id=$2"#,
    )
    .bind(t)
    .bind(order_id)
    .bind(raw_status)
    .bind(courier)
    .bind(tracking)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}

/// Dispatch raw-status-only update (record-only paths).
pub(super) async fn set_dispatch_raw(
    conn: &mut PgConnection,
    t: Uuid,
    dispatch_id: &str,
    raw_status: &str,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"UPDATE "Dispatch" SET "courierStatus"=$3,
             "lastSyncedAt"=now(), "updatedAt"=now()
           WHERE tenant_id=$1::uuid AND id=$2"#,
    )
    .bind(t)
    .bind(dispatch_id)
    .bind(raw_status)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}

pub(super) fn success(message: &str) -> Value {
    json!({"status": "success", "message": message})
}
pub(super) fn mapped(courier: &str, raw: &str) -> Option<&'static str> {
    ecomate_domain::courier::map_courier_status(courier, Some(raw)).map(|s| s.as_str())
}
pub(super) fn present(v: Option<&Value>) -> Option<Value> {
    v.filter(|v| !v.is_null()).cloned()
}
pub(super) fn truthy(v: Option<&Value>) -> Option<Value> {
    v.filter(|v| match v {
        Value::Null | Value::Bool(false) => false,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0),
        _ => true,
    })
    .cloned()
}

/// Return signal via domain policy; None = hold + staff alert.
#[allow(clippy::too_many_arguments)]
pub(super) async fn apply_return_signal(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    courier: &str,
    event: &str,
    courier_return_id: Option<&str>,
    reason: Option<&str>,
    type_override: Option<&str>,
) -> Result<(), ApiError> {
    let Some(signal) = ecomate_domain::courier::map_courier_return_signal(courier, Some(event))
    else {
        return Ok(());
    };
    let linked = record_return_signal(
        conn,
        t,
        order_id,
        courier,
        event,
        signal.stage,
        type_override.unwrap_or(signal.kind),
        courier_return_id,
        reason,
        Some(signal.create_if_missing),
    )
    .await?;
    if linked.is_none() {
        tracing::warn!(
            courier,
            event,
            order_id,
            "courier return signal not linked (hold + staff alert)"
        );
    }
    Ok(())
}
