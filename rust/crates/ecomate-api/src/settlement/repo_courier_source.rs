//! Wave 18 class-A source adjustment + rematch. Node
//! evidence: adjustments.service.ts createSourceAdjustment,
//! reconciliation.service.ts rematchRow/revalidateRow.

use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use super::courier_logic::{RowCtx, eval_row};
use super::dto::ApiError;
use super::repo::db_err;
use super::repo_courier::dec_text;
use super::repo_courier_adjust::insert_adjustment;
use super::repo_courier_journal::after_cascade;
use super::repo_courier_write::{materialize_row, record_activity, refresh_invoice_state};

/// Class A source adjustment + rematch + revalidate.
#[allow(clippy::too_many_arguments)]
pub(super) async fn create_source_adjustment(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    row_id: Option<&str>,
    field: &str,
    adjusted_raw: &Value,
    reason: Option<&str>,
    actor: Option<&str>,
) -> Result<Value, ApiError> {
    let adjusted = match adjusted_raw {
        Value::String(s) => s.trim().to_string(),
        Value::Null => String::new(),
        other => other.to_string().trim().to_string(),
    };
    let row = match row_id {
        Some(id) => sqlx::query(
            "SELECT id, \"consignmentId\", normalized, \
             \"rowClass\"::text AS \"rowClass\", \"rowKind\"::text AS \"rowKind\", \
             identifier, \"declaredResidual\"::text AS residual, \
             \"declaredCharges\"::text AS charges, \
             \"effectiveCollected\"::text AS collected, \
             \"effectiveNet\"::text AS net \
             FROM \"CourierSettlementRow\" WHERE tenant_id = $1::uuid \
             AND id = $2 LIMIT 1 FOR UPDATE",
        )
        .bind(tenant_id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db_err)?,
        None => None,
    };
    let original = row
        .as_ref()
        .map(|r| {
            if field == "consignmentId" {
                r.get::<Option<String>, _>("consignmentId")
                    .unwrap_or_default()
            } else {
                r.get::<Option<Value>, _>("normalized")
                    .and_then(|n| n.get(field).cloned())
                    .map(|v| match v {
                        Value::String(s) => s,
                        other => other.to_string(),
                    })
                    .unwrap_or_default()
            }
        })
        .unwrap_or_default();
    let record = insert_adjustment(
        conn,
        tenant_id,
        invoice_id,
        row_id,
        "source",
        field,
        Some(&original),
        Some(&adjusted),
        None,
        reason,
        None,
        actor,
        None,
        None,
    )
    .await?;
    if let (Some(row), Some(row_id)) = (&row, row_id) {
        let mut normalized = row
            .get::<Option<Value>, _>("normalized")
            .and_then(|n| n.as_object().cloned())
            .unwrap_or_default();
        normalized.insert(field.to_string(), json!(adjusted));
        if field == "consignmentId" {
            sqlx::query(
                "UPDATE \"CourierSettlementRow\" SET \"hasAdjustment\" = true, \
                 normalized = $3::jsonb, \"consignmentId\" = $4, \
                 \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
                 WHERE tenant_id = $1::uuid AND id = $2",
            )
            .bind(tenant_id)
            .bind(row_id)
            .bind(Value::Object(normalized.clone()).to_string())
            .bind(if adjusted.is_empty() {
                None
            } else {
                Some(adjusted.as_str())
            })
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        } else {
            sqlx::query(
                "UPDATE \"CourierSettlementRow\" SET \"hasAdjustment\" = true, \
                 normalized = $3::jsonb, \
                 \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
                 WHERE tenant_id = $1::uuid AND id = $2",
            )
            .bind(tenant_id)
            .bind(row_id)
            .bind(Value::Object(normalized.clone()).to_string())
            .execute(&mut *conn)
            .await
            .map_err(db_err)?;
        }
        rematch_row(conn, tenant_id, invoice_id, row_id, &normalized).await?;
    }
    after_cascade(conn, tenant_id, invoice_id, actor).await?;
    Ok(record)
}

/// rematchRow: identifier-order match + activity + revalidate.
async fn rematch_row(
    conn: &mut PgConnection,
    tenant_id: Uuid,
    invoice_id: &str,
    row_id: &str,
    normalized: &serde_json::Map<String, Value>,
) -> Result<(), ApiError> {
    let row = sqlx::query(
        "SELECT r.\"rowNumber\", r.\"consignmentId\", \
         r.\"rowClass\"::text AS \"rowClass\", r.\"rowKind\"::text AS \"rowKind\", \
         r.identifier, r.\"declaredResidual\"::text AS residual, \
         r.\"declaredCharges\"::text AS charges, \
         r.\"effectiveCollected\"::text AS collected, \
         r.\"effectiveNet\"::text AS net, i.provider \
         FROM \"CourierSettlementRow\" r \
         JOIN \"CourierSettlementInvoice\" i ON i.id = r.\"invoiceId\" \
         AND i.tenant_id = $1::uuid \
         WHERE r.tenant_id = $1::uuid AND r.id = $2 LIMIT 1",
    )
    .bind(tenant_id)
    .bind(row_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db_err)?;
    let provider: String = row.get("provider");
    let order: &[&str] = match provider.as_str() {
        "steadfast" => &["trackingCode", "orderId"],
        "redx" => &[],
        _ => &["consignmentId", "displayId"],
    };
    let norm_str = |key: &str| {
        normalized
            .get(key)
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let consignment = row
        .get::<Option<String>, _>("consignmentId")
        .or_else(|| norm_str("consignmentId"));
    let display = norm_str("displayId");
    let tracking = norm_str("trackingCode");
    let norm_key = |s: &str| {
        s.trim()
            .chars()
            .take(100)
            .collect::<String>()
            .to_lowercase()
    };
    type Matched = (
        Option<String>,
        Option<String>,
        Option<String>,
        &'static str,
        Value,
    );
    let mut matched: Option<Matched> = None;
    for field in order {
        if matched.is_some() {
            break;
        }
        match *field {
            "consignmentId" => {
                if let Some(c) = &consignment {
                    let key = norm_key(c);
                    let d = sqlx::query(
                        "SELECT id, \"orderId\", \"credentialSetId\" FROM \"Dispatch\" \
                         WHERE tenant_id = $1::uuid \
                         AND lower(left(trim(\"consignmentId\"),100)) = $2 \
                         ORDER BY id ASC LIMIT 1",
                    )
                    .bind(tenant_id)
                    .bind(&key)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    if let Some(d) = d {
                        let cred: Option<String> = d.get("credentialSetId");
                        matched = Some((
                            d.get("orderId"),
                            Some(d.get("id")),
                            cred.clone(),
                            "BY_CONSIGNMENT",
                            json!({"field": "consignmentId", "value": c,
                                "via": "dispatch", "credentialSetId": cred}),
                        ));
                    } else if let Some(o) = sqlx::query(
                        "SELECT id FROM \"Order\" WHERE tenant_id = $1::uuid \
                         AND lower(left(trim(\"courierConsignmentId\"),100)) = $2 \
                         ORDER BY id ASC LIMIT 1",
                    )
                    .bind(tenant_id)
                    .bind(&key)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?
                    {
                        matched = Some((
                            Some(o.get("id")),
                            None,
                            None,
                            "BY_CONSIGNMENT",
                            json!({"field": "consignmentId", "value": c,
                                "via": "order"}),
                        ));
                    }
                }
            }
            "displayId" | "orderId" => {
                if let Some(disp) = &display {
                    let key = norm_key(disp);
                    if let Some(o) = sqlx::query(
                        "SELECT id FROM \"Order\" WHERE tenant_id = $1::uuid \
                         AND lower(left(trim(\"displayId\"),100)) = $2 \
                         ORDER BY id ASC LIMIT 1",
                    )
                    .bind(tenant_id)
                    .bind(&key)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?
                    {
                        matched = Some((
                            Some(o.get("id")),
                            None,
                            None,
                            "BY_ORDER_DISPLAYID",
                            json!({"field": "displayId", "value": disp}),
                        ));
                    }
                }
            }
            "trackingCode" => {
                if let Some(t) = &tracking {
                    let key = norm_key(t);
                    let d = sqlx::query(
                        "SELECT id, \"orderId\", \"credentialSetId\" FROM \"Dispatch\" \
                         WHERE tenant_id = $1::uuid \
                         AND lower(left(trim(\"trackingCode\"),100)) = $2 \
                         ORDER BY id ASC LIMIT 1",
                    )
                    .bind(tenant_id)
                    .bind(&key)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?;
                    if let Some(d) = d {
                        let cred: Option<String> = d.get("credentialSetId");
                        matched = Some((
                            d.get("orderId"),
                            Some(d.get("id")),
                            cred.clone(),
                            "BY_TRACKING",
                            json!({"field": "trackingCode", "value": t,
                                "via": "dispatch", "credentialSetId": cred}),
                        ));
                    } else if let Some(o) = sqlx::query(
                        "SELECT id FROM \"Order\" WHERE tenant_id = $1::uuid \
                         AND lower(left(trim(\"courierTrackingCode\"),100)) = $2 \
                         ORDER BY id ASC LIMIT 1",
                    )
                    .bind(tenant_id)
                    .bind(&key)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_err)?
                    {
                        matched = Some((
                            Some(o.get("id")),
                            None,
                            None,
                            "BY_TRACKING",
                            json!({"field": "trackingCode", "value": t,
                                "via": "order"}),
                        ));
                    }
                }
            }
            _ => {}
        }
    }
    let (order_id, dispatch_id, credential, method, context) = match matched {
        Some(m) => m,
        None => (None, None, None, "NONE", json!({"attemptedOrder": order})),
    };
    sqlx::query(
        "UPDATE \"CourierSettlementRow\" SET \"matchMethod\" = $3, \
         \"matchContext\" = $4::jsonb, \"orderId\" = $5, \"dispatchId\" = $6, \
         \"credentialSetId\" = $7, \
         \"matchedAt\" = CASE WHEN $3 = 'NONE' THEN NULL \
           ELSE (now() AT TIME ZONE 'UTC') END, \
         \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
         WHERE tenant_id = $1::uuid AND id = $2",
    )
    .bind(tenant_id)
    .bind(row_id)
    .bind(method)
    .bind(context.to_string())
    .bind(order_id.as_deref())
    .bind(dispatch_id.as_deref())
    .bind(credential.as_deref())
    .execute(&mut *conn)
    .await
    .map_err(db_err)?;
    if method != "NONE" {
        record_activity(
            conn,
            tenant_id,
            invoice_id,
            "MATCHED",
            None,
            json!({"rowNumber": row.get::<i64, _>("rowNumber"),
                "orderId": order_id, "auto": true, "method": method}),
            None,
        )
        .await?;
    }
    let findings = eval_row(&RowCtx {
        row_class: row.get("rowClass"),
        row_kind: row.get("rowKind"),
        has_identifier: row.get::<Option<String>, _>("identifier").is_some(),
        matched: method != "NONE",
        residual: dec_text(row.get("residual")),
        arithmetic_delta: Decimal::ZERO,
        declared_charges: dec_text(row.get("charges")),
        effective_collected: dec_text(row.get("collected")),
        effective_net: dec_text(row.get("net")),
        ..Default::default()
    });
    materialize_row(
        conn,
        tenant_id,
        invoice_id,
        row_id,
        order_id.as_deref(),
        dispatch_id.as_deref(),
        &findings,
    )
    .await?;
    refresh_invoice_state(conn, tenant_id, invoice_id, None).await
}
