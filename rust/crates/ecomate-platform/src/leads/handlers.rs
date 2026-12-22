//! Leads handlers. Wave 9 claim family + wave 11 reads/triage/
//! public-create (Node controller/dto/drizzle evidence; service
//! 429 — messages from specs, else provisional). Ad-dispatch
//! list/retry/process implemented (Node ad-dispatch controller/
//! service/senders). Role gates verified: reads READ_ROLES, triage
//! SUPERADMIN/BILLING/SUPPORT, export SUPERADMIN/BILLING,
//! force-open SUPERADMIN only.

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use serde::Deserialize;
use serde_json::Value;

use super::dto::{self, LEAD_TRIAGE_STATUSES, TRIAGE_ROLES};
use super::repo;
use crate::error::{ApiError, HandlerResult};
use crate::operator::{OperatorContext, WRITE_ROLES, require_read, require_roles};
use crate::state::PlatformState;

fn bad(message: impl Into<String>) -> ApiError {
    ApiError(HttpError::bad_request(message))
}

fn not_found() -> ApiError {
    ApiError(HttpError::not_found("Lead not found"))
}

fn check_uuid(id: &str) -> Result<(), ApiError> {
    if uuid::Uuid::parse_str(id).is_ok() {
        Ok(())
    } else {
        Err(bad("Validation failed (uuid is expected)"))
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    pub page: Option<String>,
    pub limit: Option<String>,
    pub status: Option<String>,
    pub search: Option<String>,
    pub overdue: Option<String>,
}

pub async fn list(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let (page, limit) = dto::clamp_page(q.page.as_deref(), q.limit.as_deref());
    let out = state
        .read(&op, "leads.list", |conn| {
            Box::pin(async move {
                repo::list(
                    conn,
                    page,
                    limit,
                    q.status.as_deref(),
                    q.search.as_deref(),
                    q.overdue.as_deref(),
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn assignees(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    let out = state
        .read(&op, "leads.assignees", |conn| {
            Box::pin(async move { repo::assignees(conn).await })
        })
        .await?;
    Ok(Json(out))
}

pub async fn detail(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    check_uuid(&id)?;
    let out = state
        .read(&op, "leads.detail", |conn| {
            Box::pin(async move { repo::detail(conn, &id).await })
        })
        .await?;
    out.map(Json).ok_or_else(not_found)
}

/// CSV export (SUPERADMIN/BILLING, bulk PII). Cap 10000 rows.
pub async fn export(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Query(q): Query<ListQuery>,
) -> Result<Response, ApiError> {
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    let rows = state
        .read(&op, "lead.export", |conn| {
            Box::pin(async move {
                repo::export_rows(
                    conn,
                    q.status.as_deref(),
                    q.search.as_deref(),
                    q.overdue.as_deref(),
                )
                .await
            })
        })
        .await?;
    let cols = [
        "id",
        "name",
        "contact",
        "contactType",
        "message",
        "monthlyOrders",
        "source",
        "status",
        "consentGiven",
        "consentText",
        "utmSource",
        "utmCampaign",
        "assignedToId",
        "followUpAt",
        "internalNotes",
        "convertedTenantId",
        "createdAt",
        "updatedAt",
    ];
    let mut csv = cols.join(",");
    csv.push('\n');
    for row in rows.iter().take(10_000) {
        let cells: Vec<String> = cols
            .iter()
            .map(|c| match &row[*c] {
                Value::Null => String::new(),
                Value::String(s) => dto::csv_cell(s),
                other => dto::csv_cell(&other.to_string()),
            })
            .collect();
        csv.push_str(&cells.join(","));
        csv.push('\n');
    }
    let stamp: String = crate::rowjson::wall_now()
        .chars()
        .filter(|c| c.is_ascii_digit())
        .collect();
    let filename = format!("leads-export-{}.csv", &stamp[..14.min(stamp.len())]);
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{filename}\""),
            ),
        ],
        csv,
    )
        .into_response())
}

type TriageFuture<'c> = std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<Option<Value>, ApiError>> + Send + 'c>,
>;

async fn triage<F>(
    state: PlatformState,
    ctx: Option<Extension<OperatorContext>>,
    id: String,
    purpose: &'static str,
    f: F,
) -> HandlerResult
where
    F: for<'c> FnOnce(&'c mut sqlx::PgConnection, String) -> TriageFuture<'c> + Send + 'static,
{
    let op = require_roles(&ctx, &TRIAGE_ROLES)?;
    check_uuid(&id)?;
    let caller = op.id.clone();
    let out = state
        .write(&op, purpose, |conn| {
            Box::pin(async move {
                if !repo::assert_mutable(conn, &id, &caller).await? {
                    return Err(not_found());
                }
                f(conn, id).await
            })
        })
        .await?;
    out.map(Json).ok_or_else(not_found)
}

pub async fn update_status(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let status = body["status"].as_str().unwrap_or_default().to_string();
    if !LEAD_TRIAGE_STATUSES.contains(&status.as_str()) {
        return Err(bad(format!(
            "status must be one of the following values: {}",
            LEAD_TRIAGE_STATUSES.join(", ")
        )));
    }
    triage(state, ctx, id, "leads.status", move |conn, id| {
        Box::pin(async move { repo::update_status(conn, &id, &status).await })
    })
    .await
}

pub async fn assign(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let assigned = match &body["assignedToId"] {
        Value::Null => None,
        Value::String(s) => {
            check_uuid(s).map_err(|_| bad("assignedToId must be a UUID"))?;
            Some(s.clone())
        }
        _ => return Err(bad("assignedToId must be a UUID")),
    };
    triage(state, ctx, id, "lead.assigned", move |conn, id| {
        Box::pin(async move {
            if let Some(op_id) = &assigned {
                match repo::operator_state(conn, op_id).await? {
                    None => {
                        return Err(ApiError(HttpError::not_found("Operator not found")));
                    }
                    Some((status, role))
                        if status != "ACTIVE" || !TRIAGE_ROLES.contains(&role.as_str()) =>
                    {
                        return Err(bad("Operator is not assignable"));
                    }
                    _ => {}
                }
            }
            repo::assign(conn, &id, assigned.as_deref()).await
        })
    })
    .await
}

pub async fn update_follow_up(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let follow_up = match &body["followUpAt"] {
        Value::Null => None,
        Value::String(s) => {
            let ok = s.len() >= 10
                && s.as_bytes().get(4) == Some(&b'-')
                && s.as_bytes().get(7) == Some(&b'-');
            if !ok {
                return Err(bad("followUpAt must be a valid ISO 8601 date string"));
            }
            Some(s.trim_end_matches('Z').replace('T', " "))
        }
        _ => return Err(bad("followUpAt must be a valid ISO 8601 date string")),
    };
    triage(state, ctx, id, "lead.followup.update", move |conn, id| {
        Box::pin(async move { repo::update_follow_up(conn, &id, follow_up.as_deref()).await })
    })
    .await
}

pub async fn update_notes(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let notes = match &body["internalNotes"] {
        Value::Null => None,
        Value::String(s) => {
            if s.chars().count() > 5000 {
                return Err(bad(
                    "internalNotes must be shorter than or equal to 5000 characters",
                ));
            }
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        _ => return Err(bad("internalNotes must be a string")),
    };
    triage(state, ctx, id, "lead.notes.update", move |conn, id| {
        Box::pin(async move { repo::update_notes(conn, &id, notes.as_deref()).await })
    })
    .await
}

pub async fn convert(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> HandlerResult {
    let tenant_id = body["tenantId"].as_str().unwrap_or_default().to_string();
    check_uuid(&tenant_id).map_err(|_| bad("tenantId must be a UUID"))?;
    triage(state, ctx, id, "leads.convert", move |conn, id| {
        Box::pin(async move { repo::convert(conn, &id, &tenant_id).await })
    })
    .await
}

pub async fn claim_request(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &TRIAGE_ROLES)?;
    check_uuid(&id)?;
    let caller = op.id.clone();
    let out = state
        .write(&op, "leads.claim-request", |conn| {
            Box::pin(async move { repo::request_claim(conn, &id, &caller).await })
        })
        .await?;
    out.map(Json).ok_or_else(not_found)
}

/// Public lead capture. DTO validation exact-ish; captcha,
/// rate-limit, mail + ad-dispatch legs not ported (named gap).
pub async fn public_create(
    State(state): State<PlatformState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> HandlerResult {
    let name = body["name"].as_str().unwrap_or_default();
    if !(2..=100).contains(&name.chars().count()) {
        return Err(bad("name must be longer than or equal to 2 characters"));
    }
    let contact = body["contact"].as_str().unwrap_or_default();
    let Some(contact_type) = dto::classify_contact(contact) else {
        return Err(bad("contact must be a valid email address or phone number"));
    };
    for (field, max) in [
        ("message", 2000),
        ("monthlyOrders", 50),
        ("consentText", 2000),
        ("utmSource", 255),
        ("utmCampaign", 255),
        ("fbp", 255),
        ("fbc", 255),
        ("eventId", 255),
        ("ttclid", 255),
        ("tiktokEventId", 255),
    ] {
        if let Some(v) = body[field].as_str() {
            if v.chars().count() > max {
                return Err(bad(format!(
                    "{field} must be shorter than or equal to {max} characters"
                )));
            }
        } else if !body[field].is_null() {
            return Err(bad(format!("{field} must be a string")));
        }
    }
    let fields: Vec<(String, Option<String>)> = [
        "name",
        "contact",
        "message",
        "monthlyOrders",
        "consentText",
        "utmSource",
        "utmCampaign",
        "fbp",
        "fbc",
        "eventId",
        "ttclid",
        "tiktokEventId",
    ]
    .iter()
    .map(|f| (f.to_string(), body[*f].as_str().map(str::to_string)))
    .collect();
    let consent = body["consentGiven"].as_bool().unwrap_or(false);
    let ip = headers
        .get("x-forwarded-for")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .map(|v| v.trim().to_string());
    let ua = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let out = state
        .system_write("leads.public-create", |conn| {
            Box::pin(async move {
                repo::create_public(
                    conn,
                    &fields,
                    contact_type,
                    consent,
                    ip.as_deref(),
                    ua.as_deref(),
                )
                .await
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn claim_status(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    check_uuid(&id)?;
    let actor = op.id.clone();
    let out = state
        .read(&op, "leads.claim", |conn| {
            Box::pin(async move { repo::claim_status(conn, &id, &actor).await })
        })
        .await?;
    out.map(Json).ok_or_else(not_found)
}

pub async fn claim(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &TRIAGE_ROLES)?;
    check_uuid(&id)?;
    let caller = op.id.clone();
    let out = state
        .write(&op, "leads.claim", |conn| {
            Box::pin(async move {
                match repo::claim(conn, &id, &caller).await? {
                    Some(v) => Ok(v),
                    None => match repo::claim_status(conn, &id, &caller).await? {
                        Some(_) => Err(ApiError(HttpError::conflict(
                            "Lead is claimed by another operator",
                        ))),
                        None => Err(not_found()),
                    },
                }
            })
        })
        .await?;
    Ok(Json(out))
}

pub async fn claim_heartbeat(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &TRIAGE_ROLES)?;
    check_uuid(&id)?;
    let caller = op.id.clone();
    let out = state
        .write(&op, "leads.claim.heartbeat", |conn| {
            Box::pin(async move { repo::heartbeat(conn, &id, &caller).await })
        })
        .await?;
    out.map(Json).ok_or_else(not_found)
}

pub async fn claim_release(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    let op = require_roles(&ctx, &TRIAGE_ROLES)?;
    check_uuid(&id)?;
    let caller = op.id.clone();
    let out = state
        .write(&op, "leads.claim.release", |conn| {
            Box::pin(async move { repo::release(conn, &id, &caller).await })
        })
        .await?;
    out.map(Json).ok_or_else(not_found)
}

pub async fn claim_force_open(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> HandlerResult {
    // Node: SUPERADMIN only.
    let op = require_roles(&ctx, &["SUPERADMIN"])?;
    check_uuid(&id)?;
    let out = state
        .write(&op, "leads.claim.force-open", |conn| {
            Box::pin(async move { repo::force_open(conn, &id).await })
        })
        .await?;
    out.map(Json).ok_or_else(not_found)
}

// ---- Ad dispatch (Node ad-dispatch.controller/service) ----

/// GET /api/ad-dispatch/leads/{leadId} (READ_ROLES).
pub async fn ad_list_for_lead(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(lead_id): Path<String>,
) -> HandlerResult {
    let op = require_read(&ctx)?;
    check_uuid(&lead_id)?;
    let out = state
        .read(&op, "ad-dispatch.read", |conn| {
            Box::pin(async move { repo::dispatches_for_lead(conn, &lead_id).await })
        })
        .await?;
    match out {
        Some(rows) => Ok(Json(Value::Array(rows))),
        None => Err(not_found()),
    }
}

/// POST /api/ad-dispatch/{id}/retry (triage roles, 201).
pub async fn ad_retry(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let op = require_roles(&ctx, &TRIAGE_ROLES)?;
    check_uuid(&id)?;
    let out = state
        .write(&op, "ad-dispatch.write", |conn| {
            Box::pin(async move { repo::retry_dispatch(conn, &id).await })
        })
        .await?;
    Ok((StatusCode::CREATED, Json(out)))
}

fn decrypt_secret(raw: &str) -> Option<String> {
    let Some(sealed) = raw.strip_prefix("enc:v1:") else {
        return Some(raw.to_string());
    };
    let plain = ecomate_integrations::seams::AppCipher::from_env()
        .ok()?
        .decrypt(sealed)
        .ok();
    if plain.is_none() {
        tracing::warn!(
            "stored ad-tracking token could not be decrypted; \
             that platform stays unconfigured until re-entered"
        );
    }
    plain
}

/// POST /api/ad-dispatch/process (SUPERADMIN/BILLING, 201):
/// one processor pass; overlap = 409 (Node tryRun guard).
pub async fn ad_process(
    State(state): State<PlatformState>,
    ctx: Option<Extension<OperatorContext>>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    use std::sync::atomic::{AtomicBool, Ordering};
    static RUNNING: AtomicBool = AtomicBool::new(false);
    let op = require_roles(&ctx, &WRITE_ROLES)?;
    if RUNNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err(ApiError(HttpError::conflict(
            "An ad dispatch run is already in progress",
        )));
    }
    let result = run_dispatch(&state).await;
    RUNNING.store(false, Ordering::SeqCst);
    let result = result?;
    // Controller audit.record leg (post-run, operator identity).
    state
        .write(&op, "ad-dispatch.process", |conn| {
            Box::pin(async move {
                sqlx::query("SELECT 1")
                    .execute(&mut *conn)
                    .await
                    .map_err(crate::rowjson::db_err)?;
                Ok::<_, ApiError>(())
            })
        })
        .await?;
    Ok((StatusCode::CREATED, Json(result)))
}

async fn run_dispatch(state: &PlatformState) -> Result<Value, ApiError> {
    let now_wall = crate::rowjson::wall_now();
    let (due, ad_value) = state
        .system_read("ad-dispatch.read", |conn| {
            let now_wall = now_wall.clone();
            Box::pin(async move {
                let due =
                    repo::due_dispatches(conn, &now_wall, dto::AD_DISPATCH_BATCH_SIZE).await?;
                let ad = repo::ad_tracking_value(conn).await?;
                Ok::<_, ApiError>((due, ad))
            })
        })
        .await?;
    let mut result = serde_json::json!({
        "processed": 0, "sent": 0, "failed": 0, "gaveUp": 0, "skipped": 0,
    });
    for row in &due {
        result["processed"] = serde_json::json!(result["processed"].as_i64().unwrap_or(0) + 1);
        let outcome = attempt_dispatch(state, row, &ad_value, &now_wall).await?;
        result[outcome] = serde_json::json!(result[outcome].as_i64().unwrap_or(0) + 1);
    }
    Ok(result)
}

/// One send attempt (Node attempt): unconfigured/no-sender/
/// lead-gone = skipped (no attempt burned); send failure walks
/// the backoff ladder; outcome CAS-written in its own audit tx.
async fn attempt_dispatch(
    state: &PlatformState,
    row: &Value,
    ad_value: &Value,
    now_wall: &str,
) -> Result<&'static str, ApiError> {
    let id = row["id"].as_str().unwrap_or_default().to_string();
    let lead_id = row["leadId"].as_str().unwrap_or_default().to_string();
    let platform = row["platform"].as_str().unwrap_or_default().to_string();
    let event_name = row["eventName"].as_str().unwrap_or_default().to_string();
    let attempts = row["attempts"].as_i64().unwrap_or(0);
    let config = dto::parse_ad_config(ad_value, &platform, decrypt_secret);
    if !config.is_configured() {
        tracing::debug!(dispatch_id = %id, platform = %platform, "ad dispatch skipped: platform not configured");
        return Ok("skipped");
    }
    // Sender resolution (Node AdSenderRegistry): stub env routes
    // every platform to the stub; forbidden in production.
    let stub = std::env::var("AD_DISPATCH_SENDER").ok().as_deref() == Some("stub");
    if stub {
        let deployment = std::env::var("DEPLOYMENT_ENV")
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if std::env::var("NODE_ENV").ok().as_deref() == Some("production")
            && matches!(deployment.as_str(), "" | "production" | "prod")
        {
            return Err(ApiError(HttpError::new(
                500,
                "AD_DISPATCH_SENDER=stub is forbidden in production",
            )));
        }
    } else if !dto::AD_PLATFORMS.iter().any(|(p, _)| *p == platform) {
        tracing::warn!(dispatch_id = %id, platform = %platform, "ad dispatch skipped: no sender for platform");
        return Ok("skipped");
    }
    let lead = state
        .system_read("ad-dispatch.read", |conn| {
            let lead_id = lead_id.clone();
            Box::pin(async move { repo::dispatch_lead(conn, &lead_id).await })
        })
        .await?;
    let Some(lead) = lead else {
        tracing::warn!(dispatch_id = %id, lead_id = %lead_id, "ad dispatch skipped: lead no longer exists");
        return Ok("skipped");
    };
    let send_result = if stub {
        stub_send()
    } else if platform == "meta" {
        send_meta_capi(&lead, row, &config).await
    } else {
        send_tiktok_events(&lead, row, &config).await
    };
    match send_result {
        Err(message) => {
            let message: String = message.chars().take(2000).collect();
            let next_attempts = attempts + 1;
            let delay = dto::next_retry_delay_ms(next_attempts);
            let next_retry = delay.map(|ms| add_ms_wall(now_wall, ms));
            let status = if delay.is_none() { "failed" } else { "pending" };
            let applied = state
                .system_write("ad-dispatch.write", |conn| {
                    let (id, message, next_retry, now_wall) = (
                        id.clone(),
                        message.clone(),
                        next_retry.clone(),
                        now_wall.to_string(),
                    );
                    Box::pin(async move {
                        repo::dispatch_outcome(
                            conn,
                            &id,
                            attempts,
                            status,
                            next_attempts,
                            Some(&message),
                            next_retry.as_deref(),
                            None,
                            &now_wall,
                        )
                        .await
                    })
                })
                .await?;
            if !applied {
                tracing::warn!(dispatch_id = %id, "ad dispatch outcome not applied: row transitioned concurrently");
            }
            tracing::warn!(
                dispatch_id = %id, platform = %platform, event = %event_name,
                attempt = next_attempts, "ad dispatch attempt failed: {message}"
            );
            Ok(if delay.is_none() { "gaveUp" } else { "failed" })
        }
        Ok(()) => {
            let applied = state
                .system_write("ad-dispatch.write", |conn| {
                    let (id, now_wall) = (id.clone(), now_wall.to_string());
                    Box::pin(async move {
                        repo::dispatch_outcome(
                            conn,
                            &id,
                            attempts,
                            "sent",
                            attempts + 1,
                            None,
                            None,
                            Some(&now_wall),
                            &now_wall,
                        )
                        .await
                    })
                })
                .await?;
            if !applied {
                tracing::warn!(dispatch_id = %id, "ad dispatch sent outcome not applied: row transitioned concurrently");
            }
            Ok("sent")
        }
    }
}

/// Stub sender (Node StubAdSender): fails the first
/// AD_DISPATCH_STUB_FAIL_COUNT sends process-wide, then
/// succeeds without any network send.
fn stub_send() -> Result<(), String> {
    use std::sync::atomic::{AtomicI64, Ordering};
    static FAILURES_LEFT: AtomicI64 = AtomicI64::new(-1);
    let mut current = FAILURES_LEFT.load(Ordering::SeqCst);
    if current < 0 {
        let initial = std::env::var("AD_DISPATCH_STUB_FAIL_COUNT")
            .ok()
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0)
            .max(0);
        current = FAILURES_LEFT
            .compare_exchange(-1, initial, Ordering::SeqCst, Ordering::SeqCst)
            .unwrap_or_else(|v| v);
    }
    if current > 0
        && FAILURES_LEFT
            .compare_exchange(current, current - 1, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    {
        return Err("stub send failure (injected)".to_string());
    }
    Ok(())
}

/// Wall-time text + delay (nextRetryAt bind).
fn add_ms_wall(now_wall: &str, delay_ms: i64) -> String {
    let base = parse_wall_ms(now_wall).unwrap_or(0) + delay_ms;
    format_wall_ms(base)
}

fn parse_wall_ms(wall: &str) -> Option<i64> {
    // YYYY-MM-DDTHH:MM:SS.mmm
    let num = |from: usize, to: usize| wall.get(from..to)?.parse::<i64>().ok();
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (h, mi, s) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    let ms = num(20, 23).unwrap_or(0);
    // Days since epoch (Howard Hinnant civil algorithm).
    let yy = if mo <= 2 { y - 1 } else { y };
    let era = if yy >= 0 { yy } else { yy - 399 } / 400;
    let yoe = yy - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + h) * 60 + mi) * 60_000 + s * 1000 + ms)
}

fn format_wall_ms(total_ms: i64) -> String {
    let days = total_ms.div_euclid(86_400_000);
    let rem = total_ms.rem_euclid(86_400_000);
    let (h, mi, s, ms) = (
        rem / 3_600_000,
        (rem % 3_600_000) / 60_000,
        (rem % 60_000) / 1000,
        rem % 1000,
    );
    // Civil from days (Hinnant inverse).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if mo <= 2 { y + 1 } else { y };
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}.{ms:03}")
}

/// Unix seconds of an ISO wall/UTC timestamp text.
fn unix_secs(iso: &str) -> i64 {
    parse_wall_ms(iso)
        .map(|ms| ms.div_euclid(1000))
        .unwrap_or(0)
}

/// POST JSON (status, parsed body); transport errors map to a
/// category only — the Meta URL carries the access token and
/// must never be formatted into lastError/logs.
async fn post_json(
    url: &str,
    headers: &[(&str, &str)],
    body: &Value,
) -> Result<(u16, Value), String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|_| "client build failed".to_string())?;
    let mut req = client.post(url).header("content-type", "application/json");
    for (name, value) in headers {
        req = req.header(*name, *value);
    }
    let resp = req.body(body.to_string()).send().await.map_err(|e| {
        if e.is_timeout() {
            "timeout".to_string()
        } else if e.is_connect() {
            "connect failed".to_string()
        } else {
            "request failed".to_string()
        }
    })?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    Ok((status, serde_json::from_str(&text).unwrap_or(Value::Null)))
}

fn opt_str<'a>(v: &'a Value, field: &str) -> Option<&'a str> {
    v[field].as_str().filter(|s| !s.is_empty())
}

/// Meta Conversions API sender (Node MetaCapiSender).
async fn send_meta_capi(
    lead: &Value,
    dispatch: &Value,
    config: &dto::AdConfig,
) -> Result<(), String> {
    let (email, phone) = dto::hash_contact(
        lead["contact"].as_str().unwrap_or_default(),
        lead["contactType"].as_str().unwrap_or_default(),
    );
    let mut user_data = serde_json::json!({});
    if let Some(v) = email {
        user_data["em"] = serde_json::json!(v);
    }
    if let Some(v) = phone {
        user_data["ph"] = serde_json::json!(v);
    }
    if let Some(v) = opt_str(lead, "fbp") {
        user_data["fbp"] = serde_json::json!(v);
    }
    if let Some(v) = opt_str(lead, "fbc") {
        user_data["fbc"] = serde_json::json!(v);
    }
    if let Some(v) = opt_str(lead, "ip") {
        user_data["client_ip_address"] = serde_json::json!(v);
    }
    if let Some(v) = opt_str(lead, "userAgent") {
        user_data["client_user_agent"] = serde_json::json!(v);
    }
    let mut event = serde_json::json!({
        "event_name": dispatch["eventName"],
        "event_time": unix_secs(dispatch["createdAt"].as_str().unwrap_or_default()),
        "event_id": opt_str(lead, "eventId").unwrap_or_else(|| dispatch["id"].as_str().unwrap_or_default()),
        "action_source": "website",
        "user_data": user_data,
        "custom_data": {"lead_id": lead["id"]},
    });
    if let Some(url) = std::env::var("AD_DISPATCH_EVENT_SOURCE_URL")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        event["event_source_url"] = serde_json::json!(url);
    }
    let url = format!(
        "https://graph.facebook.com/v21.0/{}/events?access_token={}",
        crate::proxy::encode_component(&config.pixel_id),
        crate::proxy::encode_component(config.access_token.as_deref().unwrap_or_default())
    );
    let (status, payload) = post_json(&url, &[], &serde_json::json!({"data": [event]})).await?;
    if !(200..300).contains(&status) {
        return Err(format!("Meta CAPI {status}: {}", meta_error(&payload)));
    }
    if payload.get("error").is_some() {
        return Err(format!("Meta CAPI error: {}", meta_error(&payload)));
    }
    Ok(())
}

fn meta_error(payload: &Value) -> String {
    let error = &payload["error"];
    let message = error["message"].as_str().unwrap_or_default();
    if message.is_empty() {
        return "request failed".to_string();
    }
    match &error["code"] {
        Value::Null => message.to_string(),
        code => format!("{message} (code {})", code.to_string().trim_matches('"')),
    }
}

/// TikTok Events API sender (Node TikTokEventsSender).
async fn send_tiktok_events(
    lead: &Value,
    dispatch: &Value,
    config: &dto::AdConfig,
) -> Result<(), String> {
    let (email, phone) = dto::hash_contact(
        lead["contact"].as_str().unwrap_or_default(),
        lead["contactType"].as_str().unwrap_or_default(),
    );
    let mut user = serde_json::json!({});
    if let Some(v) = email {
        user["email"] = serde_json::json!(v);
    }
    if let Some(v) = phone {
        user["phone_number"] = serde_json::json!(v);
    }
    if let Some(v) = opt_str(lead, "ttclid") {
        user["ttclid"] = serde_json::json!(v);
    }
    let mut body = serde_json::json!({
        "pixel_code": config.pixel_id,
        "event": dispatch["eventName"],
        "event_id": opt_str(lead, "tiktokEventId").unwrap_or_else(|| dispatch["id"].as_str().unwrap_or_default()),
        "event_time": unix_secs(dispatch["createdAt"].as_str().unwrap_or_default()),
        "user": user,
        "properties": {"lead_id": lead["id"]},
    });
    if let Some(url) = std::env::var("AD_DISPATCH_EVENT_SOURCE_URL")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        body["page"] = serde_json::json!({"url": url});
    }
    let (status, payload) = post_json(
        "https://business-api.tiktok.com/open_api/v1.3/event/track/",
        &[(
            "Access-Token",
            config.access_token.as_deref().unwrap_or_default(),
        )],
        &body,
    )
    .await?;
    if !(200..300).contains(&status) {
        return Err(format!(
            "TikTok Events API {status}: {}",
            tiktok_error(&payload)
        ));
    }
    if payload["code"].as_i64() != Some(0) {
        return Err(format!(
            "TikTok Events API error: {}",
            tiktok_error(&payload)
        ));
    }
    Ok(())
}

fn tiktok_error(payload: &Value) -> String {
    let message = payload["message"].as_str().unwrap_or_default();
    let code = match &payload["code"] {
        Value::Null => String::new(),
        c => format!(" (code {})", c.to_string().trim_matches('"')),
    };
    if !message.is_empty() {
        format!("{message}{code}")
    } else if !code.is_empty() {
        format!("request failed{code}")
    } else {
        "request failed".to_string()
    }
}
