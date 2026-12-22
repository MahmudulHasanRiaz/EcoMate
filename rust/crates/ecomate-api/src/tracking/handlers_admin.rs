//! Wave 24: tracking admin dead/health/replay/bulk.
//! Node replay.controller/service + monitoring getRuntimeHealth.
//! BullMQ/Redis seam absent in TrackingState: health returns
//! Node's exact failure shapes (redis connected:false, queue
//! -1s reachable:false) — honest unreachable, never fake.
//! Adapter version pinning is warn-only in Node and never
//! blocks replay; no adapter registry seam here, noted.
use super::dto::*;
use super::handlers::{TrackingState, tenant_pub};
use super::handlers_shared::{ro, rw, setting, settings_map};
use super::repo;
use crate::tenant_middleware::TenantContext;
use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use ecomate_db::with_tenant;
use serde_json::{Value, json};
use std::collections::HashMap;
use uuid::Uuid;

type DeadRow = (
    String,
    String,
    Option<String>,
    Value,
    i32,
    Option<String>,
    Option<String>,
    Option<Value>,
);
pub async fn dead(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant_pub(&ctx)?;
    let rows: Vec<DeadRow> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r = sqlx::query_as(
                r#"SELECT o.id, o."snapshotId", o."lastError",
                     to_jsonb(o."createdAt" AT TIME ZONE 'UTC'),
                     o."attemptCount", sn."eventId", sn."eventType", a.versions
                   FROM "TrackingOutbox" o
                   LEFT JOIN "TrackingSnapshot" sn
                     ON sn.tenant_id = $1::uuid AND sn.id = o."snapshotId"
                   LEFT JOIN "TrackingReplayArchive" a
                     ON a.tenant_id = $1::uuid AND a."snapshotId" = o."snapshotId"
                   WHERE o.tenant_id = $1::uuid AND o.status = 'DEAD'
                   ORDER BY o."createdAt" DESC, o.id DESC LIMIT 100"#,
            )
            .bind(t)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    Ok(Json(Value::Array(
        rows.into_iter()
            .map(
                |(
                    id,
                    snapshot_id,
                    last_error,
                    created_at,
                    attempt_count,
                    event_id,
                    event_type,
                    versions,
                )| {
                    json!({"id": id, "snapshotId": snapshot_id, "eventId": event_id,
                    "eventType": event_type, "lastError": last_error,
                    "createdAt": created_at, "attemptCount": attempt_count,
                    "versions": versions})
                },
            )
            .collect(),
    )))
}

enum ReplayOutcome {
    Replayed,
    SkippedNotDead,
    NotFound(String),
}

async fn replay_one(
    s: &TrackingState,
    t: Uuid,
    snapshot_id: &str,
) -> Result<ReplayOutcome, ApiError> {
    let sid = snapshot_id.to_string();
    with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let outbox: Option<(String, String)> = sqlx::query_as(
                r#"SELECT id, status FROM "TrackingOutbox"
                   WHERE tenant_id = $1::uuid AND "snapshotId" = $2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&sid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let Some((outbox_id, status)) = outbox else {
                return Ok(ReplayOutcome::NotFound(format!(
                    "Tracking outbox for snapshot {sid} not found"
                )));
            };
            if status != "DEAD" {
                return Ok(ReplayOutcome::SkippedNotDead);
            }
            let archive: Option<(String,)> = sqlx::query_as(
                r#"SELECT "eventId" FROM "TrackingReplayArchive"
                   WHERE tenant_id = $1::uuid AND "snapshotId" = $2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&sid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            let snapshot: Option<(String, Option<String>, Option<String>)> = sqlx::query_as(
                r#"SELECT "eventId", "orderId", "ctxId" FROM "TrackingSnapshot"
                   WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
            )
            .bind(t)
            .bind(&sid)
            .fetch_optional(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if archive.is_none() && snapshot.is_none() {
                return Ok(ReplayOutcome::NotFound(format!(
                    "Replay source for snapshot {sid} not found (no archive, no live snapshot)"
                )));
            }
            // Status-guarded reset (Node re-checks DEAD; guard
            // makes the concurrent race count as skipped).
            let updated = sqlx::query(
                r#"UPDATE "TrackingOutbox" SET status = 'PENDING', "attemptCount" = 0,
                     "nextAttemptAt" = (now() AT TIME ZONE 'UTC'),
                     "lockedAt" = NULL, "lockedBy" = NULL
                   WHERE tenant_id = $1::uuid AND id = $2 AND status = 'DEAD'"#,
            )
            .bind(t)
            .bind(&outbox_id)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            if updated.rows_affected() == 0 {
                return Ok(ReplayOutcome::SkippedNotDead);
            }
            let event_id = archive
                .map(|a| a.0)
                .or_else(|| snapshot.as_ref().map(|sn| sn.0.clone()));
            sqlx::query(
                r#"INSERT INTO "TrackingDispatchEvent"
                     (tenant_id, id, "snapshotId", "eventId", "orderId", "ctxId",
                      provider, "queueJobId", "fromStatus", "toStatus", attempt,
                      message, "createdAt")
                   VALUES ($1::uuid, $2, $3, $4, $5, $6, NULL, $7, 'DEAD', 'PENDING',
                     0, 'replay', (now() AT TIME ZONE 'UTC'))"#,
            )
            .bind(t)
            .bind(Uuid::new_v4().to_string())
            .bind(&sid)
            .bind(&event_id)
            .bind(snapshot.as_ref().and_then(|sn| sn.1.clone()))
            .bind(snapshot.as_ref().and_then(|sn| sn.2.clone()))
            .bind(format!("{outbox_id}:replay:0"))
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(ReplayOutcome::Replayed)
        })
    })
    .await
}

pub async fn replay(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
    Path(snapshot_id): Path<String>,
) -> HandlerResult {
    let t = tenant_pub(&ctx)?;
    match replay_one(&s, t, &snapshot_id).await? {
        ReplayOutcome::NotFound(message) => Err(ApiError::not_found(message)),
        _ => Ok(Json(json!({"ok": true}))),
    }
}

pub async fn replay_bulk(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
    Query(q): Query<HashMap<String, String>>,
) -> HandlerResult {
    let t = tenant_pub(&ctx)?;
    let parsed = q
        .get("limit")
        .filter(|v| !v.is_empty())
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .unwrap_or(200.0);
    let limit = parsed.clamp(1.0, 500.0) as i64;
    let rows: Vec<(String, Option<Value>, Option<Value>)> = with_tenant(&s.db, t, ro(), |conn| {
        Box::pin(async move {
            let r = sqlx::query_as(
                r#"SELECT o."snapshotId", sn.payload, a."archivedPayload"
                       FROM "TrackingOutbox" o
                       LEFT JOIN "TrackingSnapshot" sn
                         ON sn.tenant_id = $1::uuid AND sn.id = o."snapshotId"
                       LEFT JOIN "TrackingReplayArchive" a
                         ON a.tenant_id = $1::uuid AND a."snapshotId" = o."snapshotId"
                       WHERE o.tenant_id = $1::uuid AND o.status = 'DEAD'
                       ORDER BY o."createdAt" ASC, o.id ASC LIMIT $2"#,
            )
            .bind(t)
            .bind(limit)
            .fetch_all(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(r)
        })
    })
    .await?;
    let scanned = rows.len();
    let (mut excluded, mut replayed, mut skipped) = (0usize, 0usize, 0usize);
    const IDENTITY_KEYS: [&str; 8] = [
        "email",
        "phone",
        "firstName",
        "lastName",
        "city",
        "state",
        "zip",
        "country",
    ];
    for (snapshot_id, payload, archived) in rows {
        // Archive payload overwrites live (Node map order).
        let payload = archived.or(payload);
        let customer = payload.as_ref().map(|p| &p["customer"]);
        let has_identity = customer.is_some_and(|c| {
            IDENTITY_KEYS.iter().any(|k| {
                !c[*k].is_null()
                    && c[*k] != json!(false)
                    && c[*k].as_str().is_none_or(|x| !x.is_empty())
                    && c[*k].as_f64().is_none_or(|x| x != 0.0)
            })
        });
        if !has_identity {
            excluded += 1;
            continue;
        }
        match replay_one(&s, t, &snapshot_id).await? {
            ReplayOutcome::Replayed => replayed += 1,
            ReplayOutcome::SkippedNotDead | ReplayOutcome::NotFound(_) => skipped += 1,
        }
    }
    Ok(Json(
        json!({"scanned": scanned, "excludedNoIdentity": excluded,
        "replayed": replayed, "skippedNotDead": skipped}),
    ))
}

pub async fn health(
    State(s): State<TrackingState>,
    ctx: Option<Extension<TenantContext>>,
) -> HandlerResult {
    let t = tenant_pub(&ctx)?;
    let map = settings_map(&s, t, &["tracking_relay_enabled"]).await;
    let relay_enabled = setting(
        &map,
        "tracking_relay_enabled",
        Some("TRACKING_RELAY_ENABLED"),
    )
    .as_deref()
        == Some("true");
    let (pending, claimed, oldest_age, sending): (i64, i64, Option<i64>, i64) =
        with_tenant(&s.db, t, ro(), |conn| {
            Box::pin(async move {
                let r = sqlx::query_as(
                    r#"SELECT
                         (SELECT count(*) FROM "TrackingOutbox"
                          WHERE tenant_id = $1::uuid AND status = 'PENDING'),
                         (SELECT count(*) FROM "TrackingOutbox"
                          WHERE tenant_id = $1::uuid AND status = 'CLAIMED'),
                         (SELECT CASE WHEN min("nextAttemptAt") < (now() AT TIME ZONE 'UTC')
                                 THEN GREATEST(0, floor(extract(epoch FROM
                                   ((now() AT TIME ZONE 'UTC') - min("nextAttemptAt"))))::bigint)
                                 END
                          FROM "TrackingOutbox"
                          WHERE tenant_id = $1::uuid AND status = 'PENDING'),
                         (SELECT count(*) FROM "TrackingDispatch"
                          WHERE tenant_id = $1::uuid AND status = 'SENDING')"#,
                )
                .bind(t)
                .fetch_one(&mut *conn)
                .await
                .map_err(repo::db_err)?;
                Ok::<_, ApiError>(r)
            })
        })
        .await?;
    Ok(Json(json!({
        "relayHealth": {"relayEnabled": relay_enabled, "pendingCount": pending,
            "claimedCount": claimed, "oldestPendingAgeSec": oldest_age},
        "redisHealth": {"connected": false},
        "queueHealth": {"waiting": -1, "active": -1, "delayed": -1,
            "failed": -1, "completed": -1, "reachable": false},
        "dispatcherHealth": {"sending": sending},
    })))
}
