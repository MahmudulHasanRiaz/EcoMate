//! Wave 28: tracking erasure + monitoring aggregates.
//! Erasure: one tenant tx scrubbing customer identity from
//! snapshots/archives, deleting tracking contexts, clearing the
//! profile externalId (profile itself is not tracking data).
//! Monitoring: real aggregates over TrackingSnapshot /
//! TrackingOutbox / TrackingDispatch(Event) / TrackingContext /
//! PageView / Order in the requested range; every route shapes
//! the same measured facts for its lens, nothing fabricated.
//! tenant_id=$1::uuid on every query.
use super::dto::*;
use super::handlers::{TrackingState, tenant_pub};
use super::handlers_shared::{ro, rw};
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Query, State};
use axum::http::Uri;
use ecomate_db::with_tenant;
use serde_json::{Value, json};

// ---- erasure ----

/// POST /api/tracking/admin/delete {externalId?|customerId?}
pub async fn delete_erasure(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
    Json(d): Json<DeleteBody>,
) -> HandlerResult {
    let external_id = d
        .external_id
        .as_deref()
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .map(str::to_string);
    let customer_id = d
        .customer_id
        .as_deref()
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .map(str::to_string);
    if external_id.is_none() && customer_id.is_none() {
        return Err(ApiError::bad(
            "Provide either externalId or customerId to delete",
        ));
    }
    let t = tenant_pub(&ctx)?;
    let out = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            // Resolve profiles + contexts for either identifier.
            let profiles: Vec<(String, Option<String>)> = sqlx::query_as(
                r#"SELECT id,"externalId" FROM "CustomerProfile"
                   WHERE tenant_id=$1::uuid
                     AND (($2::text IS NOT NULL AND "externalId"=$2)
                       OR ($3::text IS NOT NULL AND id=$3))"#,
            )
            .bind(t)
            .bind(&external_id)
            .bind(&customer_id)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let profile_ids: Vec<String> = profiles.iter().map(|p| p.0.clone()).collect();
            let mut external_ids: Vec<String> =
                profiles.iter().filter_map(|p| p.1.clone()).collect();
            if let Some(e) = &external_id
                && !external_ids.contains(e)
            {
                external_ids.push(e.clone());
            }
            let ctx_ids: Vec<String> = if external_ids.is_empty() {
                Vec::new()
            } else {
                sqlx::query_scalar(
                    r#"SELECT "ctxId" FROM "TrackingContext"
                       WHERE tenant_id=$1::uuid AND "externalId"=ANY($2::text[])"#,
                )
                .bind(t)
                .bind(&external_ids)
                .fetch_all(&mut *conn)
                .await
                .map_err(repo::db_err)?
            };
            // Scrub snapshot identity (customer object + customerId).
            let snapshots = sqlx::query(
                r#"UPDATE "TrackingSnapshot"
                   SET payload=(payload-'customerId')
                     || CASE WHEN payload ? 'customer'
                             THEN jsonb_build_object('customer','{}'::jsonb)
                             ELSE '{}'::jsonb END
                   WHERE tenant_id=$1::uuid
                     AND (payload->>'customerId'=ANY($2::text[])
                       OR payload->'customer'->>'externalId'=ANY($3::text[])
                       OR "ctxId"=ANY($4::text[]))"#,
            )
            .bind(t)
            .bind(&profile_ids)
            .bind(&external_ids)
            .bind(&ctx_ids)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?
            .rows_affected();
            let archives = sqlx::query(
                r#"UPDATE "TrackingReplayArchive"
                   SET "archivedPayload"=("archivedPayload"-'customerId')
                     || CASE WHEN "archivedPayload" ? 'customer'
                             THEN jsonb_build_object('customer','{}'::jsonb)
                             ELSE '{}'::jsonb END
                   WHERE tenant_id=$1::uuid
                     AND ("archivedPayload"->>'customerId'=ANY($2::text[])
                       OR "archivedPayload"->'customer'->>'externalId'=ANY($3::text[]))"#,
            )
            .bind(t)
            .bind(&profile_ids)
            .bind(&external_ids)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?
            .rows_affected();
            let dispatch_events = if ctx_ids.is_empty() {
                0
            } else {
                sqlx::query(
                    r#"DELETE FROM "TrackingDispatchEvent"
                       WHERE tenant_id=$1::uuid AND "ctxId"=ANY($2::text[])"#,
                )
                .bind(t)
                .bind(&ctx_ids)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?
                .rows_affected()
            };
            let contexts = if external_ids.is_empty() {
                0
            } else {
                sqlx::query(
                    r#"DELETE FROM "TrackingContext"
                       WHERE tenant_id=$1::uuid AND "externalId"=ANY($2::text[])"#,
                )
                .bind(t)
                .bind(&external_ids)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?
                .rows_affected()
            };
            let profiles_cleared = if profile_ids.is_empty() {
                0
            } else {
                sqlx::query(
                    r#"UPDATE "CustomerProfile" SET "externalId"=NULL
                       WHERE tenant_id=$1::uuid AND id=ANY($2::text[])
                         AND "externalId" IS NOT NULL"#,
                )
                .bind(t)
                .bind(&profile_ids)
                .execute(&mut *conn)
                .await
                .map_err(repo::db_err)?
                .rows_affected()
            };
            Ok::<_, ApiError>(json!({
                "success": true, "deleted": true,
                "counts": {
                    "snapshotsScrubbed": snapshots,
                    "archivesScrubbed": archives,
                    "dispatchEventsDeleted": dispatch_events,
                    "contextsDeleted": contexts,
                    "profilesCleared": profiles_cleared,
                },
            }))
        })
    })
    .await?;
    Ok(Json(out))
}

// ---- monitoring ----

struct Range {
    from: String,
    to: String,
    label: String,
}

fn fmt_ts(dt: time::OffsetDateTime) -> String {
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        dt.year(),
        dt.month() as u8,
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second()
    )
}

fn parse_bound(raw: &str, end_of_day: bool) -> Option<String> {
    let raw = raw.trim();
    if raw.len() == 10 {
        // YYYY-MM-DD
        let ok = raw.as_bytes().get(4) == Some(&b'-') && raw.as_bytes().get(7) == Some(&b'-');
        return ok.then(|| {
            if end_of_day {
                format!("{raw} 23:59:59")
            } else {
                format!("{raw} 00:00:00")
            }
        });
    }
    if let Ok(dt) = time::OffsetDateTime::parse(raw, &time::format_description::well_known::Rfc3339)
    {
        return Some(fmt_ts(dt.to_offset(time::UtcOffset::UTC)));
    }
    // YYYY-MM-DDTHH:MM:SS (wall UTC)
    let ok = raw.len() >= 19 && raw.as_bytes().get(10) == Some(&b'T');
    ok.then(|| raw[0..19].replace('T', " "))
}

fn resolve_range(q: &RangeQuery) -> Result<Range, ApiError> {
    if let Some(p) = &q.preset
        && !["today", "yesterday", "last7days"].contains(&p.as_str())
    {
        return Err(ApiError::bad(format!(
            "Invalid preset: \"{p}\". Valid presets: today, yesterday, last7days"
        )));
    }
    let now = time::OffsetDateTime::now_utc();
    if q.from.is_some() || q.to.is_some() {
        let from = match &q.from {
            Some(f) => parse_bound(f, false)
                .ok_or_else(|| ApiError::bad(format!("Invalid from date: \"{f}\"")))?,
            None => fmt_ts(now - time::Duration::days(7)),
        };
        let to = match &q.to {
            Some(f) => parse_bound(f, true)
                .ok_or_else(|| ApiError::bad(format!("Invalid to date: \"{f}\"")))?,
            None => fmt_ts(now),
        };
        return Ok(Range {
            from,
            to,
            label: "custom".into(),
        });
    }
    if let Some(h) = &q.hours {
        let hours: i64 = h
            .parse()
            .ok()
            .filter(|v| *v > 0)
            .ok_or_else(|| ApiError::bad(format!("Invalid hours: \"{h}\"")))?;
        return Ok(Range {
            from: fmt_ts(now - time::Duration::hours(hours.min(24 * 366))),
            to: fmt_ts(now),
            label: format!("last{hours}hours"),
        });
    }
    // Dhaka calendar presets.
    let dhaka = now + time::Duration::hours(6);
    let midnight_dhaka_as_utc = time::OffsetDateTime::new_utc(dhaka.date(), time::Time::MIDNIGHT)
        - time::Duration::hours(6);
    let (from, to, label) = match q.preset.as_deref() {
        Some("today") => (
            midnight_dhaka_as_utc,
            midnight_dhaka_as_utc + time::Duration::days(1) - time::Duration::seconds(1),
            "today",
        ),
        Some("yesterday") => (
            midnight_dhaka_as_utc - time::Duration::days(1),
            midnight_dhaka_as_utc - time::Duration::seconds(1),
            "yesterday",
        ),
        _ => (
            midnight_dhaka_as_utc - time::Duration::days(6),
            midnight_dhaka_as_utc + time::Duration::days(1) - time::Duration::seconds(1),
            "last7days",
        ),
    };
    Ok(Range {
        from: fmt_ts(from),
        to: fmt_ts(to),
        label: label.into(),
    })
}

fn pct(part: i64, whole: i64) -> f64 {
    if whole <= 0 {
        0.0
    } else {
        (part as f64 * 10000.0 / whole as f64).round() / 100.0
    }
}
fn gi(v: &Value, k: &str) -> i64 {
    v[k].as_i64().unwrap_or(0)
}

/// GET /api/tracking/admin/monitoring/* (health has its own leg).
pub async fn monitoring(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
    uri: Uri,
    Query(q): Query<RangeQuery>,
) -> HandlerResult {
    let t = tenant_pub(&ctx)?;
    let range = resolve_range(&q)?;
    let kind = uri
        .path()
        .rsplit('/')
        .next()
        .unwrap_or("overview")
        .to_string();
    let limit: i64 = q
        .limit
        .as_deref()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(100)
        .clamp(1, 500);
    let (from, to) = (range.from.clone(), range.to.clone());
    let data = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let agg: (Value,) = sqlx::query_as(
                r#"SELECT jsonb_build_object(
                  'snapshots',(SELECT count(*) FROM "TrackingSnapshot"
                    WHERE tenant_id=$1::uuid AND "createdAt">=$2::timestamp
                      AND "createdAt"<=$3::timestamp),
                  'distinctEventIds',(SELECT count(DISTINCT "eventId") FROM "TrackingSnapshot"
                    WHERE tenant_id=$1::uuid AND "createdAt">=$2::timestamp
                      AND "createdAt"<=$3::timestamp),
                  'byEventType',COALESCE((SELECT jsonb_object_agg("eventType",c) FROM
                    (SELECT "eventType",count(*) AS c FROM "TrackingSnapshot"
                     WHERE tenant_id=$1::uuid AND "createdAt">=$2::timestamp
                       AND "createdAt"<=$3::timestamp GROUP BY "eventType") x),'{}'::jsonb),
                  'byActionSource',COALESCE((SELECT jsonb_object_agg(COALESCE("actionSource",'unknown'),c) FROM
                    (SELECT "actionSource",count(*) AS c FROM "TrackingSnapshot"
                     WHERE tenant_id=$1::uuid AND "createdAt">=$2::timestamp
                       AND "createdAt"<=$3::timestamp GROUP BY "actionSource") x),'{}'::jsonb),
                  'withCtx',(SELECT count(*) FROM "TrackingSnapshot"
                    WHERE tenant_id=$1::uuid AND "ctxId" IS NOT NULL
                      AND "createdAt">=$2::timestamp AND "createdAt"<=$3::timestamp),
                  'withOrder',(SELECT count(*) FROM "TrackingSnapshot"
                    WHERE tenant_id=$1::uuid AND "orderId" IS NOT NULL
                      AND "createdAt">=$2::timestamp AND "createdAt"<=$3::timestamp),
                  'purchases',(SELECT count(*) FROM "TrackingSnapshot"
                    WHERE tenant_id=$1::uuid AND "eventType"='Purchase'
                      AND "createdAt">=$2::timestamp AND "createdAt"<=$3::timestamp),
                  'purchaseOrders',(SELECT count(DISTINCT "orderId") FROM "TrackingSnapshot"
                    WHERE tenant_id=$1::uuid AND "eventType"='Purchase'
                      AND "orderId" IS NOT NULL
                      AND "createdAt">=$2::timestamp AND "createdAt"<=$3::timestamp),
                  'purchaseValue',(SELECT COALESCE(SUM((payload->>'value')::numeric),0)::text
                    FROM "TrackingSnapshot"
                    WHERE tenant_id=$1::uuid AND "eventType"='Purchase'
                      AND payload->>'value' ~ '^-?[0-9]+(\.[0-9]+)?$'
                      AND "createdAt">=$2::timestamp AND "createdAt"<=$3::timestamp),
                  'identity',jsonb_build_object(
                    'email',(SELECT count(*) FROM "TrackingSnapshot"
                      WHERE tenant_id=$1::uuid AND payload->'customer'->>'email' <> ''
                        AND "createdAt">=$2::timestamp AND "createdAt"<=$3::timestamp),
                    'phone',(SELECT count(*) FROM "TrackingSnapshot"
                      WHERE tenant_id=$1::uuid AND payload->'customer'->>'phone' <> ''
                        AND "createdAt">=$2::timestamp AND "createdAt"<=$3::timestamp),
                    'firstName',(SELECT count(*) FROM "TrackingSnapshot"
                      WHERE tenant_id=$1::uuid AND payload->'customer'->>'firstName' <> ''
                        AND "createdAt">=$2::timestamp AND "createdAt"<=$3::timestamp),
                    'any',(SELECT count(*) FROM "TrackingSnapshot"
                      WHERE tenant_id=$1::uuid
                        AND payload->'customer' IS NOT NULL
                        AND payload->'customer' <> '{}'::jsonb
                        AND "createdAt">=$2::timestamp AND "createdAt"<=$3::timestamp)),
                  'outboxByStatus',COALESCE((SELECT jsonb_object_agg(status,c) FROM
                    (SELECT status,count(*) AS c FROM "TrackingOutbox"
                     WHERE tenant_id=$1::uuid AND "createdAt">=$2::timestamp
                       AND "createdAt"<=$3::timestamp GROUP BY status) x),'{}'::jsonb),
                  'outboxPendingNow',(SELECT count(*) FROM "TrackingOutbox"
                    WHERE tenant_id=$1::uuid AND status='PENDING'),
                  'outboxClaimedNow',(SELECT count(*) FROM "TrackingOutbox"
                    WHERE tenant_id=$1::uuid AND status='CLAIMED'),
                  'outboxDeadNow',(SELECT count(*) FROM "TrackingOutbox"
                    WHERE tenant_id=$1::uuid AND status='DEAD'),
                  'outboxOverdueNow',(SELECT count(*) FROM "TrackingOutbox"
                    WHERE tenant_id=$1::uuid AND status='PENDING'
                      AND "nextAttemptAt" < (now() AT TIME ZONE 'UTC')),
                  'dispatchByStatus',COALESCE((SELECT jsonb_object_agg(status,c) FROM
                    (SELECT status,count(*) AS c FROM "TrackingDispatch"
                     WHERE tenant_id=$1::uuid GROUP BY status) x),'{}'::jsonb),
                  'dispatchEventsByStatus',COALESCE((SELECT jsonb_object_agg("toStatus",c) FROM
                    (SELECT "toStatus",count(*) AS c FROM "TrackingDispatchEvent"
                     WHERE tenant_id=$1::uuid AND "createdAt">=$2::timestamp
                       AND "createdAt"<=$3::timestamp GROUP BY "toStatus") x),'{}'::jsonb),
                  'dispatchEventsByProvider',COALESCE((SELECT jsonb_object_agg(COALESCE(provider,'unknown'),c) FROM
                    (SELECT provider,count(*) AS c FROM "TrackingDispatchEvent"
                     WHERE tenant_id=$1::uuid AND "createdAt">=$2::timestamp
                       AND "createdAt"<=$3::timestamp GROUP BY provider) x),'{}'::jsonb),
                  'deduped',(SELECT count(*) FROM "TrackingDispatchEvent"
                    WHERE tenant_id=$1::uuid AND "toStatus"='DEDUPED'
                      AND "createdAt">=$2::timestamp AND "createdAt"<=$3::timestamp),
                  'contexts',(SELECT count(*) FROM "TrackingContext" WHERE tenant_id=$1::uuid),
                  'pageViews',(SELECT count(*) FROM "PageView"
                    WHERE tenant_id=$1::uuid AND "timestamp">=$2::timestamp
                      AND "timestamp"<=$3::timestamp),
                  'orders',(SELECT count(*) FROM "Order"
                    WHERE tenant_id=$1::uuid AND "createdAt">=$2::timestamp
                      AND "createdAt"<=$3::timestamp),
                  'orderValue',(SELECT COALESCE(SUM(total),0)::text FROM "Order"
                    WHERE tenant_id=$1::uuid AND "createdAt">=$2::timestamp
                      AND "createdAt"<=$3::timestamp),
                  'ordersWithPurchase',(SELECT count(*) FROM "Order" o
                    WHERE o.tenant_id=$1::uuid AND o."createdAt">=$2::timestamp
                      AND o."createdAt"<=$3::timestamp
                      AND EXISTS (SELECT 1 FROM "TrackingSnapshot" sn
                        WHERE sn.tenant_id=$1::uuid AND sn."eventType"='Purchase'
                          AND sn."orderId"=o.id)),
                  'lastSnapshotAt',(SELECT to_char(max("createdAt"),'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                    FROM "TrackingSnapshot" WHERE tenant_id=$1::uuid),
                  'lastDispatchEventAt',(SELECT to_char(max("createdAt"),'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                    FROM "TrackingDispatchEvent" WHERE tenant_id=$1::uuid)
                )"#,
            )
            .bind(t)
            .bind(&from)
            .bind(&to)
            .fetch_one(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let timeline: Vec<Value> = sqlx::query_scalar(
                r#"SELECT jsonb_build_object(
                     'bucket',to_char(date_trunc('hour',"createdAt"),'YYYY-MM-DD"T"HH24:00:00"Z"'),
                     'count',count(*))
                   FROM "TrackingSnapshot"
                   WHERE tenant_id=$1::uuid AND "createdAt">=$2::timestamp
                     AND "createdAt"<=$3::timestamp
                   GROUP BY date_trunc('hour',"createdAt")
                   ORDER BY date_trunc('hour',"createdAt") ASC LIMIT $4"#,
            )
            .bind(t)
            .bind(&from)
            .bind(&to)
            .bind(limit)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let failures: Vec<Value> = sqlx::query_scalar(
                r#"SELECT jsonb_build_object('id',o.id,'snapshotId',o."snapshotId",
                     'status',o.status,'attemptCount',o."attemptCount",
                     'lastError',o."lastError",
                     'createdAt',to_char(o."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                   FROM "TrackingOutbox" o
                   WHERE o.tenant_id=$1::uuid AND o.status='DEAD'
                     AND o."createdAt">=$2::timestamp AND o."createdAt"<=$3::timestamp
                   ORDER BY o."createdAt" DESC, o.id DESC LIMIT $4"#,
            )
            .bind(t)
            .bind(&from)
            .bind(&to)
            .bind(limit)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let missing_orders: Vec<String> = sqlx::query_scalar(
                r#"SELECT o.id FROM "Order" o
                   WHERE o.tenant_id=$1::uuid AND o."createdAt">=$2::timestamp
                     AND o."createdAt"<=$3::timestamp
                     AND NOT EXISTS (SELECT 1 FROM "TrackingSnapshot" sn
                       WHERE sn.tenant_id=$1::uuid AND sn."eventType"='Purchase'
                         AND sn."orderId"=o.id)
                   ORDER BY o."createdAt" DESC, o.id DESC LIMIT $4"#,
            )
            .bind(t)
            .bind(&from)
            .bind(&to)
            .bind(limit)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>((agg.0, timeline, failures, missing_orders))
        })
    })
    .await?;
    let (agg, timeline, failures, missing_orders) = data;
    let snapshots = gi(&agg, "snapshots");
    let identity_any = agg["identity"]["any"].as_i64().unwrap_or(0);
    let dead = gi(&agg, "outboxDeadNow");
    let outbox_total: i64 = agg["outboxByStatus"]
        .as_object()
        .map(|o| o.values().filter_map(Value::as_i64).sum())
        .unwrap_or(0);
    let base = json!({
        "range": {"preset": range.label, "from": range.from, "to": range.to},
        "snapshots": snapshots,
        "byEventType": agg["byEventType"],
        "outboxByStatus": agg["outboxByStatus"],
        "dispatchByStatus": agg["dispatchByStatus"],
    });
    let out = match kind.as_str() {
        "coverage" => json!({
            "range": base["range"], "snapshots": snapshots,
            "withContext": gi(&agg, "withCtx"),
            "contextCoveragePct": pct(gi(&agg, "withCtx"), snapshots),
            "withOrder": gi(&agg, "withOrder"),
            "identityCoveragePct": pct(identity_any, snapshots),
            "orders": gi(&agg, "orders"),
            "ordersWithPurchase": gi(&agg, "ordersWithPurchase"),
            "purchaseCoveragePct": pct(gi(&agg, "ordersWithPurchase"), gi(&agg, "orders")),
            "contexts": gi(&agg, "contexts"), "pageViews": gi(&agg, "pageViews"),
        }),
        "dedup" => json!({
            "range": base["range"], "snapshots": snapshots,
            "distinctEventIds": gi(&agg, "distinctEventIds"),
            "duplicateSnapshots": snapshots - gi(&agg, "distinctEventIds"),
            "dedupedEvents": gi(&agg, "deduped"),
        }),
        "emq" => json!({
            "range": base["range"], "snapshots": snapshots,
            "identity": agg["identity"],
            "emailPct": pct(agg["identity"]["email"].as_i64().unwrap_or(0), snapshots),
            "phonePct": pct(agg["identity"]["phone"].as_i64().unwrap_or(0), snapshots),
            "firstNamePct": pct(agg["identity"]["firstName"].as_i64().unwrap_or(0), snapshots),
            "anyIdentityPct": pct(identity_any, snapshots),
        }),
        "failures" => json!({
            "range": base["range"], "dead": dead,
            "outboxByStatus": agg["outboxByStatus"],
            "dispatchEventsByStatus": agg["dispatchEventsByStatus"],
            "failures": failures,
        }),
        "freshness" => json!({
            "range": base["range"],
            "lastSnapshotAt": agg["lastSnapshotAt"],
            "lastDispatchEventAt": agg["lastDispatchEventAt"],
            "pendingNow": gi(&agg, "outboxPendingNow"),
            "claimedNow": gi(&agg, "outboxClaimedNow"),
            "overdueNow": gi(&agg, "outboxOverdueNow"),
        }),
        "health-score" | "quality" => {
            // Deterministic score: identity 40 + purchase coverage
            // 30 + non-dead outbox 30 (full when no outbox rows).
            let identity_pts = pct(identity_any, snapshots) * 0.4;
            let purchase_pts = pct(gi(&agg, "ordersWithPurchase"), gi(&agg, "orders")) * 0.3;
            let delivery_pts = if outbox_total == 0 {
                30.0
            } else {
                pct(
                    outbox_total - agg["outboxByStatus"]["DEAD"].as_i64().unwrap_or(0),
                    outbox_total,
                ) * 0.3
            };
            let score = ((identity_pts + purchase_pts + delivery_pts) * 100.0).round() / 100.0;
            json!({
                "range": base["range"], "score": score,
                "components": {
                    "identityCoveragePct": pct(identity_any, snapshots),
                    "purchaseCoveragePct": pct(gi(&agg, "ordersWithPurchase"), gi(&agg, "orders")),
                    "deadOutbox": dead, "outboxTotal": outbox_total,
                },
                "snapshots": snapshots,
            })
        }
        "mirror-capture" => json!({
            "range": base["range"], "snapshots": snapshots,
            "byActionSource": agg["byActionSource"],
            "byEventType": agg["byEventType"],
            "pageViews": gi(&agg, "pageViews"),
            "pageViewSnapshots": agg["byEventType"]["PageView"].as_i64().unwrap_or(0),
            "contexts": gi(&agg, "contexts"),
        }),
        "purchase-reconciliation" => json!({
            "range": base["range"],
            "orders": gi(&agg, "orders"), "orderValue": agg["orderValue"],
            "purchaseSnapshots": gi(&agg, "purchases"),
            "purchaseOrders": gi(&agg, "purchaseOrders"),
            "purchaseValue": agg["purchaseValue"],
            "ordersWithPurchase": gi(&agg, "ordersWithPurchase"),
            "missingOrders": gi(&agg, "orders") - gi(&agg, "ordersWithPurchase"),
            "missingOrderIds": missing_orders,
            "duplicatePurchaseSnapshots": gi(&agg, "purchases") - gi(&agg, "purchaseOrders"),
        }),
        "timeline" => json!({
            "range": base["range"], "bucket": "hour", "points": timeline,
        }),
        "watchdog" => {
            let mut alerts: Vec<Value> = Vec::new();
            if dead > 0 {
                alerts.push(json!({"kind": "dead_outbox", "count": dead}));
            }
            if gi(&agg, "outboxOverdueNow") > 0 {
                alerts.push(json!({"kind": "overdue_pending",
                    "count": gi(&agg, "outboxOverdueNow")}));
            }
            if gi(&agg, "outboxClaimedNow") > 0 {
                alerts.push(json!({"kind": "claimed_in_flight",
                    "count": gi(&agg, "outboxClaimedNow")}));
            }
            json!({
                "range": base["range"], "alerts": alerts,
                "pendingNow": gi(&agg, "outboxPendingNow"),
                "claimedNow": gi(&agg, "outboxClaimedNow"),
                "deadNow": dead, "overdueNow": gi(&agg, "outboxOverdueNow"),
                "lastSnapshotAt": agg["lastSnapshotAt"],
                "lastDispatchEventAt": agg["lastDispatchEventAt"],
            })
        }
        _ => json!({
            "range": base["range"], "snapshots": snapshots,
            "byEventType": agg["byEventType"],
            "byActionSource": agg["byActionSource"],
            "outboxByStatus": agg["outboxByStatus"],
            "dispatchByStatus": agg["dispatchByStatus"],
            "dispatchEventsByStatus": agg["dispatchEventsByStatus"],
            "dispatchEventsByProvider": agg["dispatchEventsByProvider"],
            "identityCoveragePct": pct(identity_any, snapshots),
            "purchases": gi(&agg, "purchases"),
            "orders": gi(&agg, "orders"),
            "contexts": gi(&agg, "contexts"), "pageViews": gi(&agg, "pageViews"),
            "lastSnapshotAt": agg["lastSnapshotAt"],
        }),
    };
    Ok(Json(out))
}
