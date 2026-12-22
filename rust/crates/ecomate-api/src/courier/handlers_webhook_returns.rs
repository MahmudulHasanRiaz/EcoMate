//! Courier return signal -> ONE Return (Node recordCourierReturnSignal
//! + returns upsertCourierReturn + stage moves).
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::repo;

/// Courier return signal -> ONE Return (Node upsertCourierReturn
/// and stage move). Returns (id, displayId) or None (link-only /
/// partial / exchange-no-leg / orphan — caller holds + alerts).
#[allow(clippy::too_many_arguments)]
pub(super) async fn record_return_signal(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    courier: &str,
    event: &str,
    stage: &str,
    kind: &str,
    courier_return_id: Option<&str>,
    reason: Option<&str>,
    create_if_missing: Option<bool>,
) -> Result<Option<(String, Option<String>)>, ApiError> {
    // Exchange redirect to root SALE order (<=5 hops, fail closed).
    let mut effective: Option<String> = None;
    let mut is_exchange = false;
    let mut current_id = order_id.to_string();
    let mut seen = std::collections::HashSet::from([current_id.clone()]);
    for _ in 0..=5 {
        let row: Option<(String, Option<String>, bool)> = sqlx::query_as(
            r#"SELECT kind::text, "exchangeOfOrderId",
                 "trashedAt" IS NOT NULL FROM "Order"
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(&current_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(repo::db_err)?;
        let Some((kind, source, trashed)) = row else {
            return Err(ApiError::not_found(format!("Order not found: {order_id}")));
        };
        if trashed {
            return Err(ApiError::not_found(format!("Order not found: {order_id}")));
        }
        if kind != "EXCHANGE" {
            effective = Some(current_id.clone());
            break;
        }
        is_exchange = true;
        match source {
            Some(src) if seen.insert(src.clone()) => current_id = src,
            _ => break,
        }
    }
    let Some(effective) = effective else {
        return Ok(None);
    };
    let create = !is_exchange && kind != "PARTIAL" && create_if_missing != Some(false);
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1))")
        .bind(&effective)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    type ExistingReturn = (
        String,
        Option<String>,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
    );
    let existing: Option<ExistingReturn> = sqlx::query_as(
        r#"SELECT id, "displayId", status::text, "courierReturnId",
             courier, reason FROM "Return"
           WHERE tenant_id=$1::uuid AND "orderId"=$2
             AND status::text<>'CLOSED'
           ORDER BY "createdAt" DESC, id ASC LIMIT 1"#,
    )
    .bind(t)
    .bind(&effective)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let (return_id, display_id, status) = match existing {
        Some((id, display, status, existing_rid, existing_courier, existing_reason)) => {
            sqlx::query(
                r#"UPDATE "Return" SET
                     "courierStatus"=$3,
                     "courierReturnId"=COALESCE("courierReturnId",$4),
                     courier=COALESCE(courier,$5),
                     reason=COALESCE(reason,$6),
                     "updatedAt"=now()
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(&id)
            .bind(event)
            .bind(courier_return_id.filter(|_| existing_rid.is_none()))
            .bind(if existing_courier.is_none() {
                Some(courier)
            } else {
                None
            })
            .bind(reason.filter(|_| existing_reason.is_none()))
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            (id, display, status)
        }
        None => {
            if !create {
                return Ok(None);
            }
            // RTN-YYMMDD-NNNN, Asia/Dhaka date (Node mint).
            let display: (String,) = sqlx::query_as(
                r#"WITH d AS (
                     SELECT to_char(now() AT TIME ZONE 'Asia/Dhaka',
                       'YYMMDD') AS ds),
                   c AS (
                     INSERT INTO "ReturnCounter" (tenant_id, date, seq)
                     SELECT $1::uuid, ds, 1 FROM d
                     ON CONFLICT (tenant_id, date)
                     DO UPDATE SET seq="ReturnCounter".seq+1
                     RETURNING seq)
                   SELECT 'RTN-' || (SELECT ds FROM d) || '-' ||
                     lpad((SELECT seq FROM c)::text, 4, '0')"#,
            )
            .bind(t)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let row: (String,) = sqlx::query_as(
                r#"INSERT INTO "Return" (tenant_id, id, "orderId",
                     "displayId", type, status, items, courier,
                     "courierReturnId", "courierStatus", reason, source,
                     "createdAt", "updatedAt")
                   VALUES ($1::uuid, gen_random_uuid()::text, $2, $3,
                     $4::"ReturnType", 'REQUESTED'::"ReturnStatus",
                     '[]'::jsonb, $5, $6, $7, $8,
                     'COURIER'::"ReturnSource", now(), now())
                   RETURNING id"#,
            )
            .bind(t)
            .bind(&effective)
            .bind(&display.0)
            .bind(kind)
            .bind(courier)
            .bind(courier_return_id)
            .bind(event)
            .bind(reason)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            (row.0, Some(display.0), "REQUESTED".to_string())
        }
    };
    // Stage move, never regressing staff-owned stages.
    let next = match (stage, status.as_str()) {
        ("DELIVERED", "REQUESTED" | "IN_TRANSIT") => Some("DELIVERED"),
        ("IN_PROGRESS", "REQUESTED") => Some("IN_TRANSIT"),
        _ => None,
    };
    if let Some(next) = next {
        sqlx::query(
            r#"UPDATE "Return" SET status=$3::"ReturnStatus",
                 "courierStatus"=$4, "updatedAt"=now()
               WHERE tenant_id=$1::uuid AND id=$2"#,
        )
        .bind(t)
        .bind(&return_id)
        .bind(next)
        .bind(event)
        .execute(&mut *conn)
        .await
        .map_err(repo::db_err)?;
    }
    Ok(Some((return_id, display_id)))
}
