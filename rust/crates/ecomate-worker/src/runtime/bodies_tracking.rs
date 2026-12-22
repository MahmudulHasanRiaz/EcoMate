//! Wave28 tracking dispatch body: claim TrackingOutbox row,
//! fan out to enabled providers from configSnapshot (Meta CAPI
//! per destination, GA4 Measurement Protocol, TikTok Events),
//! settle outbox SENT / PENDING+nextAttemptAt / DEAD and write
//! TrackingDispatchEvent audit rows. Secrets re-read from
//! SystemSetting at dispatch (snapshot strips them).
//! Google Ads server upload shape not in evidence: skipped
//! named in result, never fake-sent.

use std::sync::Arc;
use std::time::Duration;

use ecomate_db::DbPool;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::bodies_common::{db_retry, tenant_tx, tenant_uuid};
use super::processors::{BoxFuture, ProcessError, TrackingDispatchJob, TrackingDispatcher};

const MAX_ATTEMPTS: i64 = 8;

pub struct DbTrackingDispatcher {
    pub db: Arc<DbPool>,
    pub client: reqwest::Client,
}

fn sha256_hex(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

fn hashed(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str)
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .map(|s| sha256_hex(&s))
}

fn hashed_phone(v: Option<&Value>) -> Option<String> {
    let raw = v.and_then(Value::as_str)?;
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    // BD normalize: 01XXXXXXXXX -> 8801XXXXXXXXX.
    let normalized = if digits.len() == 11 && digits.starts_with('0') {
        format!("880{}", &digits[1..])
    } else {
        digits
    };
    Some(sha256_hex(&normalized))
}

impl DbTrackingDispatcher {
    async fn settings(
        &self,
        tenant: Uuid,
        keys: &[&str],
    ) -> Result<std::collections::HashMap<String, String>, ProcessError> {
        let keys: Vec<String> = keys.iter().map(|k| k.to_string()).collect();
        tenant_tx(&self.db, tenant, |conn| {
            Box::pin(async move {
                let rows: Vec<(String, String)> = sqlx::query_as(
                    r#"SELECT key, value FROM "SystemSetting"
                       WHERE tenant_id = $1::uuid AND key = ANY($2)"#,
                )
                .bind(tenant)
                .bind(&keys)
                .fetch_all(&mut *conn)
                .await
                .map_err(db_retry)?;
                Ok(rows.into_iter().collect())
            })
        })
        .await
    }

    async fn post_json(&self, url: &str, bearer: Option<&str>, body: Value) -> Result<(), String> {
        let mut req = self
            .client
            .post(url)
            .json(&body)
            .timeout(Duration::from_secs(15));
        if let Some(token) = bearer {
            req = req.bearer_auth(token);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("provider unavailable: {e}"))?;
        let status = resp.status().as_u16();
        if (200..300).contains(&status) {
            Ok(())
        } else {
            let text = resp.text().await.unwrap_or_default();
            Err(format!("HTTP {status}: {}", &text[..text.len().min(300)]))
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn audit(
        &self,
        tenant: Uuid,
        snapshot_id: &str,
        event_id: &str,
        provider: &str,
        job_id: &str,
        from: &str,
        to: &str,
        attempt: i64,
        message: &str,
    ) {
        let (sid, eid, prov, jid, from, to, msg) = (
            snapshot_id.to_string(),
            event_id.to_string(),
            provider.to_string(),
            job_id.to_string(),
            from.to_string(),
            to.to_string(),
            message.to_string(),
        );
        let _ = tenant_tx(&self.db, tenant, |conn| {
            Box::pin(async move {
                sqlx::query(
                    r#"INSERT INTO "TrackingDispatchEvent"
                         (tenant_id, id, "snapshotId", "eventId", provider,
                          "queueJobId", "fromStatus", "toStatus", attempt,
                          message, "createdAt")
                       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())"#,
                )
                .bind(tenant)
                .bind(Uuid::new_v4().to_string())
                .bind(&sid)
                .bind(&eid)
                .bind(&prov)
                .bind(&jid)
                .bind(&from)
                .bind(&to)
                .bind(attempt)
                .bind(&msg)
                .execute(&mut *conn)
                .await
                .map_err(db_retry)?;
                Ok::<(), ProcessError>(())
            })
        })
        .await;
    }
}

impl TrackingDispatcher for DbTrackingDispatcher {
    fn dispatch<'a>(
        &'a self,
        job: &'a TrackingDispatchJob,
        job_id: &'a str,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            let tenant = tenant_uuid(&job.tenant_id)?;
            // Claim: PENDING/CLAIMED -> CLAIMED, attemptCount+1.
            let outbox_id = job.outbox_id.clone();
            let job_id_owned = job_id.to_string();
            let claimed: Option<(Value, i64)> = tenant_tx(&self.db, tenant, |conn| {
                Box::pin(async move {
                    sqlx::query_as(
                        r#"UPDATE "TrackingOutbox"
                           SET status = 'CLAIMED', "lockedAt" = now(),
                               "lockedBy" = $3, "attemptCount" = "attemptCount" + 1
                           WHERE tenant_id = $1::uuid AND id = $2
                             AND status IN ('PENDING', 'CLAIMED')
                           RETURNING "configSnapshot", "attemptCount""#,
                    )
                    .bind(tenant)
                    .bind(&outbox_id)
                    .bind(&job_id_owned)
                    .fetch_optional(&mut *conn)
                    .await
                    .map_err(db_retry)
                })
            })
            .await?;
            let Some((config, attempt)) = claimed else {
                // DEAD / already SENT / missing: idempotent no-op
                // only if row exists; missing is Unrecoverable.
                let oid = job.outbox_id.clone();
                let exists: Option<String> = tenant_tx(&self.db, tenant, |conn| {
                    Box::pin(async move {
                        sqlx::query_scalar(
                            r#"SELECT status FROM "TrackingOutbox"
                               WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
                        )
                        .bind(tenant)
                        .bind(&oid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(db_retry)
                    })
                })
                .await?;
                return match exists {
                    Some(status) => Ok(json!({"ok": true, "skipped": status})),
                    None => Err(ProcessError::Unrecoverable(format!(
                        "tracking_outbox_missing: {}",
                        job.outbox_id
                    ))),
                };
            };

            // Load snapshot + context identifiers.
            let sid = job.snapshot_id.clone();
            let snapshot: Option<(String, String, i64, Value, Option<String>)> =
                tenant_tx(&self.db, tenant, |conn| {
                    Box::pin(async move {
                        sqlx::query_as(
                            r#"SELECT "eventId", "eventType", "eventTime",
                                      payload, "ctxId"
                               FROM "TrackingSnapshot"
                               WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1"#,
                        )
                        .bind(tenant)
                        .bind(&sid)
                        .fetch_optional(&mut *conn)
                        .await
                        .map_err(db_retry)
                    })
                })
                .await?;
            let Some((event_id, event_type, event_time, payload, ctx_id)) = snapshot else {
                return Err(ProcessError::Unrecoverable(format!(
                    "tracking_snapshot_missing: {}",
                    job.snapshot_id
                )));
            };
            let identifiers: Value = match &ctx_id {
                Some(ctx) => {
                    let ctx = ctx.clone();
                    tenant_tx(&self.db, tenant, |conn| {
                        Box::pin(async move {
                            let v: Option<Value> = sqlx::query_scalar(
                                r#"SELECT identifiers FROM "TrackingContext"
                                   WHERE tenant_id = $1::uuid AND "ctxId" = $2
                                   LIMIT 1"#,
                            )
                            .bind(tenant)
                            .bind(&ctx)
                            .fetch_optional(&mut *conn)
                            .await
                            .map_err(db_retry)?;
                            Ok::<Value, ProcessError>(v.unwrap_or(json!({})))
                        })
                    })
                    .await?
                }
                None => json!({}),
            };

            let settings = self
                .settings(
                    tenant,
                    &[
                        "tracking_meta_destinations",
                        "tracking_meta_pixel_id",
                        "tracking_meta_access_token",
                        "tracking_tiktok_pixel_code",
                        "tracking_tiktok_access_token",
                        "tracking_ga4_measurement_id",
                        "tracking_ga4_api_secret",
                    ],
                )
                .await?;

            let providers: Vec<String> = config["enabledProviders"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let customer = payload.get("customer").cloned().unwrap_or(json!({}));
            let mut user_data = json!({});
            if let Some(v) = hashed(customer.get("email")) {
                user_data["em"] = json!([v]);
            }
            if let Some(v) = hashed_phone(customer.get("phone")) {
                user_data["ph"] = json!([v]);
            }
            for (src, dst) in [
                ("firstName", "fn"),
                ("lastName", "ln"),
                ("city", "ct"),
                ("state", "st"),
                ("zip", "zp"),
                ("country", "country"),
            ] {
                if let Some(v) = hashed(customer.get(src)) {
                    user_data[dst] = json!([v]);
                }
            }
            if let Some(fbp) = identifiers.pointer("/meta/fbp").and_then(Value::as_str) {
                user_data["fbp"] = json!(fbp);
            }
            if let Some(fbc) = identifiers
                .pointer("/meta/fbc/value")
                .and_then(Value::as_str)
            {
                user_data["fbc"] = json!(fbc);
            }
            if let Some(ip) = config["ip"].as_str() {
                user_data["client_ip_address"] = json!(ip);
            }
            if let Some(ua) = config["userAgent"].as_str() {
                user_data["client_user_agent"] = json!(ua);
            }
            let mut custom = json!({});
            for k in [
                "value",
                "currency",
                "content_ids",
                "content_type",
                "content_name",
                "content_category",
                "contents",
                "num_items",
                "search_string",
                "orderId",
            ] {
                if let Some(v) = payload.get(k) {
                    custom[k] = v.clone();
                }
            }

            let mut results = Vec::new();
            let mut failures = Vec::new();
            for provider in &providers {
                let outcome: Result<(), String> = match provider.as_str() {
                    "meta" => {
                        // Per-destination tokens from settings array.
                        let destinations: Vec<Value> = settings
                            .get("tracking_meta_destinations")
                            .and_then(|raw| serde_json::from_str(raw).ok())
                            .unwrap_or_default();
                        let mut targets: Vec<(String, String)> = destinations
                            .iter()
                            .filter(|d| d["enabled"].as_bool() != Some(false))
                            .filter_map(|d| {
                                Some((
                                    d["pixelId"].as_str()?.to_string(),
                                    d["accessToken"].as_str()?.to_string(),
                                ))
                            })
                            .collect();
                        if targets.is_empty()
                            && let (Some(px), Some(tok)) = (
                                settings.get("tracking_meta_pixel_id"),
                                settings.get("tracking_meta_access_token"),
                            )
                        {
                            targets.push((px.clone(), tok.clone()));
                        }
                        if targets.is_empty() {
                            Err("meta destination token missing".into())
                        } else {
                            let mut last = Ok(());
                            for (pixel, token) in &targets {
                                last = self
                                    .post_json(
                                        &format!("https://graph.facebook.com/v21.0/{pixel}/events"),
                                        Some(token),
                                        json!({"data": [{
                                            "event_name": event_type,
                                            "event_time": event_time,
                                            "event_id": event_id,
                                            "action_source": "website",
                                            "user_data": user_data,
                                            "custom_data": custom,
                                        }]}),
                                    )
                                    .await;
                                if last.is_err() {
                                    break;
                                }
                            }
                            last
                        }
                    }
                    "ga4" => {
                        match (
                            settings.get("tracking_ga4_measurement_id"),
                            settings.get("tracking_ga4_api_secret"),
                        ) {
                            (Some(mid), Some(secret)) => {
                                self.post_json(
                                    &format!(
                                        "https://www.google-analytics.com/mp/collect?measurement_id={mid}&api_secret={secret}"
                                    ),
                                    None,
                                    json!({
                                        "client_id": ctx_id.clone().unwrap_or_else(|| event_id.clone()),
                                        "events": [{
                                            "name": event_type,
                                            "params": custom,
                                        }]
                                    }),
                                )
                                .await
                            }
                            _ => Err("ga4 measurement id/secret missing".into()),
                        }
                    }
                    "tiktok" => {
                        match (
                            settings.get("tracking_tiktok_pixel_code"),
                            settings.get("tracking_tiktok_access_token"),
                        ) {
                            (Some(pixel), Some(token)) => {
                                self.post_json(
                                    "https://business-api.tiktok.com/open_api/v1.3/event/track/",
                                    Some(token),
                                    json!({
                                        "event_source": "web",
                                        "event_source_id": pixel,
                                        "data": [{
                                            "event": event_type,
                                            "event_time": event_time,
                                            "event_id": event_id,
                                            "user": {
                                                "email": hashed(customer.get("email")),
                                                "phone": hashed_phone(customer.get("phone")),
                                            },
                                            "properties": custom,
                                        }]
                                    }),
                                )
                                .await
                            }
                            _ => Err("tiktok pixel/token missing".into()),
                        }
                    }
                    "google_ads" => {
                        results.push(json!({"provider": provider,
                            "skipped": "google_ads_server_upload_not_ported"}));
                        continue;
                    }
                    other => Err(format!("unknown tracking provider {other}")),
                };
                match outcome {
                    Ok(()) => {
                        self.audit(
                            tenant,
                            &job.snapshot_id,
                            &event_id,
                            provider,
                            job_id,
                            "CLAIMED",
                            "SENT",
                            attempt,
                            "dispatched",
                        )
                        .await;
                        results.push(json!({"provider": provider, "sent": true}));
                    }
                    Err(e) => {
                        self.audit(
                            tenant,
                            &job.snapshot_id,
                            &event_id,
                            provider,
                            job_id,
                            "CLAIMED",
                            "FAILED",
                            attempt,
                            &e,
                        )
                        .await;
                        failures.push(format!("{provider}: {e}"));
                        results.push(json!({"provider": provider, "sent": false,
                                            "error": e}));
                    }
                }
            }

            // Settle outbox.
            let oid = job.outbox_id.clone();
            if failures.is_empty() {
                tenant_tx(&self.db, tenant, |conn| {
                    Box::pin(async move {
                        sqlx::query(
                            r#"UPDATE "TrackingOutbox"
                               SET status = 'SENT', "lockedAt" = NULL,
                                   "lockedBy" = NULL, "lastError" = NULL
                               WHERE tenant_id = $1::uuid AND id = $2"#,
                        )
                        .bind(tenant)
                        .bind(&oid)
                        .execute(&mut *conn)
                        .await
                        .map_err(db_retry)?;
                        Ok::<(), ProcessError>(())
                    })
                })
                .await?;
                Ok(json!({"ok": true, "results": results}))
            } else {
                let dead = attempt >= MAX_ATTEMPTS;
                let err = failures.join("; ");
                let err2 = err.clone();
                tenant_tx(&self.db, tenant, |conn| {
                    Box::pin(async move {
                        if dead {
                            sqlx::query(
                                r#"UPDATE "TrackingOutbox"
                                   SET status = 'DEAD', "lockedAt" = NULL,
                                       "lockedBy" = NULL, "lastError" = $3
                                   WHERE tenant_id = $1::uuid AND id = $2"#,
                            )
                            .bind(tenant)
                            .bind(&oid)
                            .bind(&err2)
                            .execute(&mut *conn)
                            .await
                            .map_err(db_retry)?;
                        } else {
                            // Exponential reschedule: 2^attempt minutes cap 60.
                            let mins = (1i64 << attempt.min(6)).min(60);
                            sqlx::query(
                                r#"UPDATE "TrackingOutbox"
                                   SET status = 'PENDING', "lockedAt" = NULL,
                                       "lockedBy" = NULL, "lastError" = $3,
                                       "nextAttemptAt" = now() + ($4::bigint * interval '1 minute')
                                   WHERE tenant_id = $1::uuid AND id = $2"#,
                            )
                            .bind(tenant)
                            .bind(&oid)
                            .bind(&err2)
                            .bind(mins)
                            .execute(&mut *conn)
                            .await
                            .map_err(db_retry)?;
                        }
                        Ok::<(), ProcessError>(())
                    })
                })
                .await?;
                if dead {
                    Err(ProcessError::Unrecoverable(format!(
                        "tracking_dispatch_dead: {err}"
                    )))
                } else {
                    // Outbox rescheduled; relay re-enqueues. Job
                    // itself completes (no BullMQ burn).
                    Ok(json!({"ok": false, "rescheduled": true,
                              "attempt": attempt, "results": results}))
                }
            }
        })
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
mod tests {
    use super::*;

    #[test]
    fn phone_bd_normalize_hash() {
        let a = hashed_phone(Some(&json!("01712345678"))).unwrap();
        let b = hashed_phone(Some(&json!("+8801712345678"))).unwrap();
        assert_eq!(a, b);
        assert_eq!(a.len(), 64);
    }
}
