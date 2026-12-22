//! Courier webhook timeline append + recognition dates (Node
//! addTimelineEntry / recognition-dates) + paid-amount gate.
use serde_json::{Map, Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers_webhook_repo::now_iso;
use super::repo;

/// Recognition derivation (Node recognition-dates): latest/earliest
/// parseable 'Delivered' timeline entry; dispatch fallback only
/// via refresh_recognition. Returns patch or None ({} in Node).
pub(super) fn recognition_patch(timeline: &[Value]) -> Option<(String, String)> {
    let mut stamps: Vec<(i64, usize, String)> = Vec::new();
    for (i, e) in timeline.iter().enumerate() {
        if e.get("status").and_then(Value::as_str) != Some("Delivered") {
            continue;
        }
        let Some(ts) = e.get("timestamp").and_then(Value::as_str) else {
            continue;
        };
        if let Ok(parsed) =
            time::OffsetDateTime::parse(ts, &time::format_description::well_known::Rfc3339)
        {
            stamps.push((parsed.unix_timestamp(), i, ts.to_string()));
        }
    }
    if stamps.is_empty() {
        return None;
    }
    let first = stamps.iter().min_by_key(|s| (s.0, s.1))?.2.clone();
    let latest = stamps.iter().max_by_key(|s| (s.0, s.1))?.2.clone();
    Some((first, latest))
}

async fn write_recognition(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    first: Option<&str>,
    revenue: Option<&str>,
    source: Option<&str>,
) -> Result<(), ApiError> {
    sqlx::query(
        r#"UPDATE "Order" SET "firstDeliveredAt"=$3::timestamptz,
             "revenueDate"=$4::timestamptz, "revenueDateSource"=$5
           WHERE tenant_id=$1::uuid AND id=$2"#,
    )
    .bind(t)
    .bind(order_id)
    .bind(first)
    .bind(revenue)
    .bind(source)
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    Ok(())
}

/// refreshOrderRecognition: timeline derivation else max
/// Dispatch.deliveredAt fallback.
pub(super) async fn refresh_recognition(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
) -> Result<(), ApiError> {
    let row: Option<(Value, Option<String>)> = sqlx::query_as(
        r#"SELECT COALESCE(o.timeline,'[]'::jsonb),
             (SELECT to_char(max(d."deliveredAt"),
                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM "Dispatch" d
              WHERE d.tenant_id=$1::uuid AND d."orderId"=o.id)
           FROM "Order" o WHERE o.tenant_id=$1::uuid AND o.id=$2"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let Some((timeline, max_delivered)) = row else {
        return Ok(());
    };
    let entries = timeline.as_array().cloned().unwrap_or_default();
    match recognition_patch(&entries) {
        Some((first, latest)) => {
            write_recognition(
                conn,
                t,
                order_id,
                Some(&first),
                Some(&latest),
                Some("timeline"),
            )
            .await
        }
        None => {
            write_recognition(
                conn,
                t,
                order_id,
                None,
                max_delivered.as_deref(),
                max_delivered.as_ref().map(|_| "dispatch"),
            )
            .await
        }
    }
}

/// Append courier timeline entry (Node addTimelineEntry shape +
/// recognition patch in the same write). No-op when order gone/
/// trashed (Node orderTimeline trashedNull=true).
pub(super) async fn add_timeline(
    conn: &mut PgConnection,
    t: Uuid,
    order_id: &str,
    courier: &str,
    status: &str,
    extra: &Map<String, Value>,
) -> Result<(), ApiError> {
    let row: Option<(Value,)> = sqlx::query_as(
        r#"SELECT COALESCE(timeline,'[]'::jsonb) FROM "Order"
           WHERE tenant_id=$1::uuid AND id=$2 AND "trashedAt" IS NULL
           LIMIT 1"#,
    )
    .bind(t)
    .bind(order_id)
    .fetch_optional(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    let Some((timeline,)) = row else {
        return Ok(());
    };
    let mut entries = timeline.as_array().cloned().unwrap_or_default();
    let mut entry = Map::new();
    entry.insert("type".into(), json!("courier"));
    entry.insert("courier".into(), json!(courier));
    entry.insert("status".into(), json!(status));
    entry.insert("timestamp".into(), json!(now_iso()));
    entry.insert("note".into(), json!(format!("{courier}: {status}")));
    // Node extra key mapping (snake -> camel where renamed).
    for (src, dst) in [
        ("reason", "reason"),
        ("collected_amount", "collectedAmount"),
        ("return_type", "returnType"),
        ("return_consignment_id", "returnConsignmentId"),
        ("invoice_number", "invoiceNumber"),
        ("payment_status", "paymentStatus"),
        ("remarks", "remarks"),
        ("delivery_fee", "deliveryFee"),
        ("return_list_id", "returnListId"),
        ("return_request_id", "returnRequestId"),
        ("payment_request_id", "paymentRequestId"),
        ("cancel_request_id", "cancelRequestId"),
        ("pickup_request_id", "pickupRequestId"),
        ("attempt", "attempt"),
        ("agent_name", "agentName"),
        ("agent_phone", "agentPhone"),
    ] {
        if let Some(v) = extra.get(src).filter(|v| !v.is_null()) {
            entry.insert(dst.into(), v.clone());
        }
    }
    if status == "PICKED_UP" {
        let note = "HANDOVER stage complete (courier pickup implies handover done)";
        let merged = match entry.get("remarks").and_then(Value::as_str) {
            Some(r) => format!("{r} | {note}"),
            None => note.to_string(),
        };
        entry.insert("remarks".into(), json!(merged));
    }
    entries.push(Value::Object(entry));
    let patch = recognition_patch(&entries);
    sqlx::query(
        r#"UPDATE "Order" SET timeline=$3::jsonb, "updatedAt"=now()
           WHERE tenant_id=$1::uuid AND id=$2"#,
    )
    .bind(t)
    .bind(order_id)
    .bind(Value::Array(entries).to_string())
    .execute(&mut *conn)
    .await
    .map_err(repo::db_err)?;
    if let Some((first, latest)) = patch {
        write_recognition(
            conn,
            t,
            order_id,
            Some(&first),
            Some(&latest),
            Some("timeline"),
        )
        .await?;
    }
    Ok(())
}

pub(super) fn extra_map(pairs: &[(&str, Option<Value>)]) -> Map<String, Value> {
    let mut m = Map::new();
    for (k, v) in pairs {
        if let Some(v) = v {
            m.insert((*k).into(), v.clone());
        }
    }
    m
}

/// Definite paid amount (Node definitePaidAmount): explicit
/// finite number > 0 only, never inferred.
pub(super) fn definite_paid_amount(body: &Value) -> Option<Value> {
    for key in ["collected_amount", "amount", "cash_collected", "cash_paid"] {
        match body.get(key) {
            Some(Value::Number(n)) => {
                if n.as_f64().is_some_and(|v| v.is_finite() && v > 0.0) {
                    return Some(Value::Number(n.clone()));
                }
            }
            Some(Value::String(s)) if !s.trim().is_empty() => {
                if let Ok(v) = s.trim().parse::<f64>()
                    && v.is_finite()
                    && v > 0.0
                {
                    return serde_json::Number::from_f64(v).map(Value::Number);
                }
            }
            _ => {}
        }
    }
    None
}
