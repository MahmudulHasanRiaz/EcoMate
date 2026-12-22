//! Dispatch write SQL (Node dispatch-owning + dispatch-cancel
//! drizzle repos). Every statement predicates tenant_id = $1::uuid.
//! Money is SQL numeric / exact Decimal text; never f64.

use std::str::FromStr;

use ecomate_core::error::HttpError;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::logic::{
    courier_label, derive_recognition, format_collected_at, is_panel_cancel_pending, now_iso,
};
use super::repo::db_err;

const TS: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";
fn ts(col: &str) -> String {
    format!("to_char(d.{col} AT TIME ZONE 'UTC', {TS})")
}
fn dispatch_json() -> String {
    format!(
        r#"jsonb_build_object(
          'tenantId', d.tenant_id, 'id', d.id, 'orderId', d."orderId",
          'courier', d.courier::text, 'courierInvoiceRef', d."courierInvoiceRef",
          'consignmentId', d."consignmentId", 'trackingCode', d."trackingCode",
          'trackingUrl', d."trackingUrl", 'status', d.status::text,
          'courierStatus', d."courierStatus",
          'courierStatusAt', {courier_status_at},
          'courierAmount', d."courierAmount"::text,
          'courierCancelRef', d."courierCancelRef",
          'courierCancelAt', {cancel_at},
          'courierCancelResponse', d."courierCancelResponse",
          'courierCancelMode', d."courierCancelMode"::text,
          'panelCancelConfirmedAt', {panel_at},
          'panelCancelConfirmedBy', d."panelCancelConfirmedBy",
          'credentialSetId', d."credentialSetId",
          'courierStoreShopId', d."courierStoreShopId",
          'lastSyncedAt', {synced_at}, 'handedOverAt', {handed_at},
          'pickedUpAt', {picked_at}, 'deliveredAt', {delivered_at},
          'productMapping', d."productMapping", 'notes', d.notes,
          'flaggedAt', {flagged_at}, 'createdAt', {created_at},
          'updatedAt', {updated_at},
          'order', CASE WHEN o.id IS NULL THEN NULL ELSE jsonb_build_object(
            'id', o.id, 'displayId', o."displayId", 'total', o.total::text,
            'guestName', o."guestName", 'guestPhone', o."guestPhone",
            'courierStatus', o."courierStatus") END)"#,
        courier_status_at = ts("\"courierStatusAt\""),
        cancel_at = ts("\"courierCancelAt\""),
        panel_at = ts("\"panelCancelConfirmedAt\""),
        synced_at = ts("\"lastSyncedAt\""),
        handed_at = ts("\"handedOverAt\""),
        picked_at = ts("\"pickedUpAt\""),
        delivered_at = ts("\"deliveredAt\""),
        flagged_at = ts("\"flaggedAt\""),
        created_at = ts("\"createdAt\""),
        updated_at = ts("\"updatedAt\""),
    )
}

/// Prisma Decimal JSON string form (trailing zeros stripped).
fn normalize_money(mut row: Value) -> Value {
    {
        if let Some(text) = row.get("courierAmount").and_then(Value::as_str)
            && let Ok(d) = Decimal::from_str(text)
        {
            row["courierAmount"] = json!(d.normalize().to_string());
        }
    }
    if let Some(text) = row
        .get("order")
        .and_then(|o| o.get("total"))
        .and_then(Value::as_str)
        .map(str::to_string)
        && let Ok(d) = Decimal::from_str(&text)
    {
        row["order"]["total"] = json!(d.normalize().to_string());
    }
    row
}

pub(super) async fn row_by_id(
    conn: &mut PgConnection,
    tenant: Uuid,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        r#"SELECT {} AS j FROM "Dispatch" d
           LEFT JOIN "Order" o ON o.id = d."orderId" AND o.tenant_id = $1::uuid
           WHERE d.tenant_id = $1::uuid AND d.id = $2 LIMIT 1"#,
        dispatch_json()
    );
    let row: Option<(Value,)> = sqlx::query_as(sqlx::AssertSqlSafe(sql.as_str()))
        .bind(tenant)
        .bind(id)
        .fetch_optional(conn)
        .await
        .map_err(db_err)?;
    Ok(row.map(|r| normalize_money(r.0)))
}

fn coded(e: sqlx::Error) -> ApiError {
    if e.as_database_error()
        .is_some_and(|d| d.code().as_deref() == Some("23505"))
    {
        ApiError(HttpError::coded_db("P2002", ""))
    } else {
        db_err(e)
    }
}

pub(super) struct CreateInput {
    pub order_id: String,
    pub courier: String,
    pub consignment_id: Option<String>,
    pub tracking_code: Option<String>,
    pub product_mapping: Value,
    pub notes: Option<String>,
    pub shipping_cost: Option<Decimal>,
    pub raw_dto: Value,
}

pub(super) async fn create(
    conn: &mut PgConnection,
    tenant: Uuid,
    dto: &CreateInput,
) -> Result<Value, ApiError> {
    let mut existing: Option<(String, Option<String>, String)> = None;
    if let Some(consignment) = &dto.consignment_id {
        sqlx::query(
            r#"SELECT pg_advisory_xact_lock(hashtextextended($2, 0))
               WHERE $1::uuid IS NOT NULL"#,
        )
        .bind(tenant)
        .bind(format!(
            "dispatch-create:{tenant}:{}:{consignment}",
            dto.courier
        ))
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
        existing = sqlx::query_as(
            r#"SELECT d.id, d."consignmentId", d.status::text FROM "Dispatch" d
               WHERE d.tenant_id = $1::uuid
                 AND d.courier = $2::"CourierService"
                 AND d."consignmentId" = $3
               ORDER BY d."createdAt" ASC, d.id ASC LIMIT 1"#,
        )
        .bind(tenant)
        .bind(&dto.courier)
        .bind(consignment)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    let duplicate = existing
        .as_ref()
        .is_some_and(|(_, _, status)| status != "CANCELLED");
    // Exact collectable in SQL numeric (Node owning repo).
    let amount: Option<(Option<String>,)> = sqlx::query_as(
        r#"SELECT (CASE
             WHEN o."paymentStatus"::text = 'PAID'
               OR o."paymentOptionType"::text = 'FULL_PAYMENT'
               THEN 0::numeric
             WHEN paid.sum > 0 THEN GREATEST(0::numeric, o.total - paid.sum)
             WHEN o."paymentOptionType"::text = 'PARTIAL_PAYMENT'
               AND o."partialAmount" IS NOT NULL
               AND o."partialAmount" <> 0
               THEN GREATEST(0::numeric, o.total - o."partialAmount")
             ELSE o.total END)::text
           FROM "Order" o
           LEFT JOIN LATERAL (
             SELECT COALESCE(SUM(p.amount), 0)::numeric AS sum
             FROM "Payment" p
             WHERE p.tenant_id = $1::uuid AND p."orderId" = o.id
               AND p.status::text = 'PAID'
           ) paid ON true
           WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1"#,
    )
    .bind(tenant)
    .bind(&dto.order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((courier_amount,)) = amount else {
        return Err(ApiError(HttpError::coded_db(
            "P2003",
            " Foreign key constraint violated (Dispatch_orderId_fkey)",
        )));
    };
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        r#"INSERT INTO "Dispatch"
             (tenant_id, id, "orderId", courier, "consignmentId",
              "trackingCode", "productMapping", notes, "flaggedAt",
              "courierAmount", "createdAt", "updatedAt")
           VALUES ($1::uuid, $2, $3, $4::"CourierService", $5, $6,
                   $7::jsonb, $8,
                   CASE WHEN $9 THEN (now() AT TIME ZONE 'UTC') END,
                   $10::numeric,
                   (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC'))"#,
    )
    .bind(tenant)
    .bind(&id)
    .bind(&dto.order_id)
    .bind(&dto.courier)
    .bind(dto.consignment_id.as_deref())
    .bind(dto.tracking_code.as_deref())
    .bind(dto.product_mapping.to_string())
    .bind(dto.notes.as_deref())
    .bind(duplicate)
    .bind(courier_amount.as_deref())
    .execute(&mut *conn)
    .await
    .map_err(coded)?;
    if duplicate && let Some((existing_id, consignment, status)) = &existing {
        sqlx::query(
            r#"INSERT INTO "CourierDispatchLog"
                 (tenant_id, id, "orderId", courier, status, message,
                  "consignmentId", "requestPayload", "createdAt")
               VALUES ($1::uuid, $2, $3, $4, 'DUPLICATION_FLAGGED', $5, $6,
                       $7::jsonb, (now() AT TIME ZONE 'UTC'))"#,
        )
        .bind(tenant)
        .bind(Uuid::new_v4().to_string())
        .bind(&dto.order_id)
        .bind(&dto.courier)
        .bind(format!(
            "Duplicate dispatch flagged. Existing: {existing_id} ({}), New: {id} ({}). Previous status: {status}",
            consignment.as_deref().unwrap_or_default(),
            dto.consignment_id.as_deref().unwrap_or_default()
        ))
        .bind(dto.consignment_id.as_deref())
        .bind(dto.raw_dto.to_string())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    // Link order to consignment (never overwrite a different claim).
    match &dto.consignment_id {
        None => {
            sqlx::query(
                r#"UPDATE "Order" SET "courierService" = $3::"CourierService",
                     "updatedAt" = (now() AT TIME ZONE 'UTC')
                   WHERE tenant_id = $1::uuid AND id = $2
                     AND "courierConsignmentId" IS NULL
                     AND "courierService" IS NULL"#,
            )
            .bind(tenant)
            .bind(&dto.order_id)
            .bind(&dto.courier)
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
        Some(consignment) => {
            sqlx::query(
                r#"UPDATE "Order" SET "courierService" = $3::"CourierService",
                     "courierConsignmentId" = $4,
                     "courierTrackingCode" = COALESCE($5, "courierTrackingCode"),
                     "updatedAt" = (now() AT TIME ZONE 'UTC')
                   WHERE tenant_id = $1::uuid AND id = $2
                     AND ("courierConsignmentId" IS NULL
                          OR "courierConsignmentId" = $4)"#,
            )
            .bind(tenant)
            .bind(&dto.order_id)
            .bind(&dto.courier)
            .bind(consignment)
            .bind(dto.tracking_code.as_deref())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
    }
    if let Some(cost) = dto.shipping_cost {
        sqlx::query(
            r#"UPDATE "Order" SET "shippingCost" = $3::numeric,
                 "shippingCostSource" = 'manual',
                 "updatedAt" = (now() AT TIME ZONE 'UTC')
               WHERE tenant_id = $1::uuid AND id = $2
                 AND ("shippingCost" IS NULL
                      OR "shippingCostSource" = 'courier_default')"#,
        )
        .bind(tenant)
        .bind(&dto.order_id)
        .bind(cost.normalize().to_string())
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    if duplicate {
        return Ok(json!({
            "duplicate": true, "id": id,
            "message": "Duplicate dispatch flagged for review",
            "flagged": true,
        }));
    }
    row_by_id(conn, tenant, &id)
        .await?
        .ok_or_else(|| ApiError::not_found("Dispatch not found"))
}

pub(super) async fn refresh_recognition(
    conn: &mut PgConnection,
    tenant: Uuid,
    order_id: &str,
) -> Result<(), ApiError> {
    #[allow(clippy::type_complexity)]
    let row: Option<(Value, Option<String>, Option<String>, Option<String>, Option<String>)> =
        sqlx::query_as(
            r#"SELECT o.timeline,
                 to_char(o."firstDeliveredAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                 to_char(o."revenueDate" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                 o."revenueDateSource",
                 (SELECT to_char(MAX(d."deliveredAt") AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                  FROM "Dispatch" d
                  WHERE d.tenant_id = $1::uuid AND d."orderId" = o.id)
               FROM "Order" o
               WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1"#,
        )
        .bind(tenant)
        .bind(order_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?;
    let Some((timeline, cur_first, cur_revenue, cur_source, max_delivered)) = row else {
        return Ok(());
    };
    let (first, revenue, source) = derive_recognition(&timeline, max_delivered.as_deref());
    if first == cur_first && revenue == cur_revenue && source.map(str::to_string) == cur_source {
        return Ok(());
    }
    sqlx::query(
        r#"UPDATE "Order" SET
             "firstDeliveredAt" = ($3::timestamptz AT TIME ZONE 'UTC'),
             "revenueDate" = ($4::timestamptz AT TIME ZONE 'UTC'),
             "revenueDateSource" = $5,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE tenant_id = $1::uuid AND id = $2"#,
    )
    .bind(tenant)
    .bind(order_id)
    .bind(first.as_deref())
    .bind(revenue.as_deref())
    .bind(source)
    .execute(conn)
    .await
    .map_err(db_err)?;
    Ok(())
}

pub(super) async fn assign(
    conn: &mut PgConnection,
    tenant: Uuid,
    id: &str,
    order_id: &str,
    performed_by: Option<&str>,
) -> Result<Value, ApiError> {
    let dispatch: Option<(Option<String>, String, Option<String>)> = sqlx::query_as(
        r#"SELECT "orderId", courier::text, "consignmentId" FROM "Dispatch"
           WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
    )
    .bind(tenant)
    .bind(id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((existing_order, courier, consignment)) = dispatch else {
        return Err(ApiError::not_found("Dispatch not found"));
    };
    if existing_order.is_some() {
        return Err(ApiError::bad("Dispatch is already assigned to an order."));
    }
    #[allow(clippy::type_complexity)]
    let order: Option<(bool, Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
        r#"SELECT o."trashedAt" IS NOT NULL, o."courierConsignmentId",
                 o."courierService"::text, os.name
               FROM "Order" o
               LEFT JOIN "OrderStatus" os
                 ON os.id = o."statusId" AND os.tenant_id = $1::uuid
               WHERE o.tenant_id = $1::uuid AND o.id = $2 LIMIT 1"#,
    )
    .bind(tenant)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    let Some((trashed, order_consignment, order_service, status_name)) = order else {
        return Err(ApiError::not_found("Order not found"));
    };
    if trashed {
        return Err(ApiError::not_found("Order not found"));
    }
    sqlx::query(
        r#"UPDATE "Dispatch" SET "orderId" = $3,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE tenant_id = $1::uuid AND id = $2"#,
    )
    .bind(tenant)
    .bind(id)
    .bind(order_id)
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    if let Some(consignment_id) = &consignment
        && order_consignment.as_deref().is_none_or(str::is_empty)
    {
        sqlx::query(
            r#"UPDATE "Order" SET "courierConsignmentId" = $3,
                 "courierService" = COALESCE("courierService", $4::"CourierService"),
                 "updatedAt" = (now() AT TIME ZONE 'UTC')
               WHERE tenant_id = $1::uuid AND id = $2"#,
        )
        .bind(tenant)
        .bind(order_id)
        .bind(consignment_id)
        .bind(if order_service.is_none() {
            Some(courier.as_str())
        } else {
            None
        })
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    }
    let entry = json!({
        "status": status_name.unwrap_or_default(),
        "timestamp": now_iso(),
        "note": format!(
            "Unmatched {courier} consignment {} assigned to this order",
            consignment.as_deref().unwrap_or_default()
        ),
        "performedBy": performed_by.filter(|s| !s.is_empty()).unwrap_or("system"),
    });
    sqlx::query(
        r#"UPDATE "Order" SET
             timeline = COALESCE(timeline, '[]'::jsonb) || $3::jsonb,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE tenant_id = $1::uuid AND id = $2"#,
    )
    .bind(tenant)
    .bind(order_id)
    .bind(json!([entry]).to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    refresh_recognition(conn, tenant, order_id).await?;
    row_by_id(conn, tenant, id)
        .await?
        .ok_or_else(|| ApiError::not_found("Dispatch not found"))
}

pub(super) async fn remove(
    conn: &mut PgConnection,
    tenant: Uuid,
    id: &str,
) -> Result<Value, ApiError> {
    let Some(row) = row_by_id(conn, tenant, id).await? else {
        return Err(ApiError(HttpError::coded_db("P2025", "")));
    };
    sqlx::query(r#"DELETE FROM "Dispatch" WHERE tenant_id = $1::uuid AND id = $2"#)
        .bind(tenant)
        .bind(id)
        .execute(&mut *conn)
        .await
        .map_err(db_err)?;
    if let Some(order_id) = row.get("orderId").and_then(Value::as_str) {
        refresh_recognition(conn, tenant, order_id).await?;
    }
    Ok(row)
}

pub(super) async fn confirm_panel_cancel(
    conn: &mut PgConnection,
    tenant: Uuid,
    id: &str,
    actor: &str,
) -> Result<Value, ApiError> {
    let Some(row) = row_by_id(conn, tenant, id).await? else {
        return Err(ApiError::not_found("Dispatch not found"));
    };
    let Some(order_id) = row.get("orderId").and_then(Value::as_str) else {
        return Err(ApiError::bad(
            "This dispatch is not assigned to an order yet.",
        ));
    };
    let order_id = order_id.to_string();
    let mode = row.get("courierCancelMode").and_then(Value::as_str);
    let reference = row
        .get("courierCancelRef")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if mode != Some("MANUAL") || reference.is_empty() || !is_panel_cancel_pending(&row) {
        if row
            .get("panelCancelConfirmedAt")
            .is_some_and(|v| !v.is_null())
        {
            return Err(ApiError::conflict(
                "The panel cancellation was already confirmed.",
            ));
        }
        return Err(ApiError::bad(
            "This dispatch has no pending manual panel cancellation.",
        ));
    }
    let courier = row
        .get("courier")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let claimed: Option<(String,)> = sqlx::query_as(
        r#"UPDATE "Dispatch" SET
             "panelCancelConfirmedAt" = (now() AT TIME ZONE 'UTC'),
             "panelCancelConfirmedBy" = $3,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE tenant_id = $1::uuid AND id = $2
             AND "courierCancelMode" = 'MANUAL'::"CourierCancelMode"
             AND "panelCancelConfirmedAt" IS NULL
           RETURNING id"#,
    )
    .bind(tenant)
    .bind(id)
    .bind(actor)
    .fetch_optional(&mut *conn)
    .await
    .map_err(db_err)?;
    if claimed.is_none() {
        return Err(ApiError::conflict(
            "The panel cancellation was already confirmed.",
        ));
    }
    let now = now_iso();
    let entry = json!({
        "type": "dispatch.panel-cancel-confirmed",
        "visibility": "private",
        "timestamp": now,
        "note": format!(
            "Panel cancellation confirmed by {actor} on {} — the {} booking {reference} was cancelled in the {} panel.",
            format_collected_at(&now),
            courier_label(&courier),
            courier_label(&courier)
        ),
        "performedBy": actor,
        "courier": courier,
        "dispatchId": id,
        "courierReference": reference,
        "courierCancelMode": "MANUAL",
        "panelCancelPending": false,
    });
    sqlx::query(
        r#"UPDATE "Order" SET
             timeline = COALESCE(timeline, '[]'::jsonb) || $3::jsonb,
             "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE tenant_id = $1::uuid AND id = $2"#,
    )
    .bind(tenant)
    .bind(&order_id)
    .bind(json!([entry]).to_string())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    row_by_id(conn, tenant, id)
        .await?
        .ok_or_else(|| ApiError::not_found("Dispatch not found"))
}
