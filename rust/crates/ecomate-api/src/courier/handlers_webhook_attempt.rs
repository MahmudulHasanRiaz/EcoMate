//! WebhookAttempt persistence (Node webhook-attempt.service):
//! start (idempotency claim), complete, duplicate diagnostics.

use std::time::Instant;

use ecomate_db::with_tenant;
use uuid::Uuid;

use super::dto::ApiError;
use super::handlers::{CourierState, rw};
use super::repo;

#[derive(Default, Clone)]
pub(super) struct Meta {
    pub(super) notification_type: Option<String>,
    pub(super) consignment_id: Option<String>,
    pub(super) invoice: Option<String>,
}

pub(super) struct Ctx {
    pub(super) correlation_id: String,
    pub(super) source_ip: String,
    pub(super) path: String,
    pub(super) idempotency_key: Option<String>,
    pub(super) started: Instant,
}

pub(super) enum Start {
    Started(String),
    Duplicate,
    Failed,
}

/// startAttempt insert; unique (tenant,courier,idempotencyKey)
/// violation surfaces as Duplicate (Node P2002).
pub(super) async fn start_attempt(
    s: &CourierState,
    t: Uuid,
    courier: &str,
    ctx: &Ctx,
    idempotency_key: Option<&str>,
) -> Start {
    let courier = courier.to_string();
    let path = ctx.path.clone();
    let correlation = ctx.correlation_id.clone();
    let ip = ctx.source_ip.clone();
    let key = idempotency_key.map(str::to_string);
    let result = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            let row: Result<(String,), sqlx::Error> = sqlx::query_as(
                r#"INSERT INTO "WebhookAttempt" (tenant_id, id, courier,
                     "receivedAt", method, path, outcome,
                     "correlationId", "sourceIp", "isDuplicate",
                     "idempotencyKey")
                   VALUES ($1::uuid, gen_random_uuid()::text, $2, now(),
                     'POST', $3, 'UNKNOWN_ERROR'::"WebhookAttemptOutcome",
                     $4, $5, false, $6)
                   RETURNING id"#,
            )
            .bind(t)
            .bind(&courier)
            .bind(&path)
            .bind(&correlation)
            .bind(if ip.is_empty() {
                None
            } else {
                Some(ip.as_str())
            })
            .bind(&key)
            .fetch_one(&mut *conn)
            .await;
            match row {
                Ok((id,)) => Ok::<_, ApiError>(Ok(id)),
                Err(e) => {
                    let unique = e
                        .as_database_error()
                        .and_then(|d| d.code())
                        .is_some_and(|c| c == "23505");
                    if unique {
                        Ok(Err(()))
                    } else {
                        Err(repo::db_err(e))
                    }
                }
            }
        })
    })
    .await;
    match result {
        Ok(Ok(id)) => Start::Started(id),
        Ok(Err(())) => Start::Duplicate,
        Err(_) => Start::Failed,
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn complete_attempt(
    s: &CourierState,
    t: Uuid,
    id: Option<&str>,
    status: u16,
    outcome: &str,
    stage: Option<&str>,
    auth_result: &str,
    meta: &Meta,
    message: Option<&str>,
    ctx: &Ctx,
) {
    let Some(id) = id else { return };
    let id = id.to_string();
    let outcome = outcome.to_string();
    let stage = stage.map(str::to_string);
    let auth_result = auth_result.to_string();
    let meta = meta.clone();
    let message = message.map(str::to_string);
    let duration = ctx.started.elapsed().as_millis() as i64;
    let result = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"UPDATE "WebhookAttempt" SET "responseStatus"=$3,
                     outcome=$4::"WebhookAttemptOutcome",
                     "failureStage"=$5::"WebhookAttemptStage",
                     "authResult"=$6, "notificationType"=$7,
                     "consignmentId"=$8, invoice=$9, message=$10,
                     "isDuplicate"=false, "completedAt"=now(),
                     "durationMs"=$11
                   WHERE tenant_id=$1::uuid AND id=$2"#,
            )
            .bind(t)
            .bind(&id)
            .bind(i32::from(status))
            .bind(&outcome)
            .bind(&stage)
            .bind(&auth_result)
            .bind(&meta.notification_type)
            .bind(&meta.consignment_id)
            .bind(&meta.invoice)
            .bind(&message)
            .bind(duration)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
    if result.is_err() {
        tracing::warn!("webhook attempt completion failed");
    }
}

/// Duplicate replay diagnostics row (Node logAttempt; failure
/// never breaks the 2xx contract).
pub(super) async fn log_duplicate(
    s: &CourierState,
    t: Uuid,
    courier: &str,
    status: u16,
    meta: &Meta,
    ctx: &Ctx,
) {
    let courier = courier.to_string();
    let path = ctx.path.clone();
    let correlation = ctx.correlation_id.clone();
    let ip = ctx.source_ip.clone();
    let meta = meta.clone();
    let duration = ctx.started.elapsed().as_millis() as i64;
    let _ = with_tenant(&s.db, t, rw(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "WebhookAttempt" (tenant_id, id, courier,
                     "receivedAt", "completedAt", "durationMs", method,
                     path, "responseStatus", outcome, "correlationId",
                     "sourceIp", "authResult", "notificationType",
                     "consignmentId", invoice, message, "isDuplicate")
                   VALUES ($1::uuid, gen_random_uuid()::text, $2, now(),
                     now(), $3, 'POST', $4, $5,
                     'SUCCESS'::"WebhookAttemptOutcome", $6, $7,
                     'MATCHED', $8, $9, $10,
                     'Duplicate Idempotency-Key — replay ignored, original processing kept',
                     true)"#,
            )
            .bind(t)
            .bind(&courier)
            .bind(duration)
            .bind(&path)
            .bind(i32::from(status))
            .bind(&correlation)
            .bind(if ip.is_empty() {
                None
            } else {
                Some(ip.as_str())
            })
            .bind(&meta.notification_type)
            .bind(&meta.consignment_id)
            .bind(&meta.invoice)
            .execute(&mut *conn)
            .await
            .map_err(repo::db_err)?;
            Ok::<_, ApiError>(())
        })
    })
    .await;
}
