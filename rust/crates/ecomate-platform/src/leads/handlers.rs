//! Leads handlers. Wave 9 claim family + wave 11 reads/triage/
//! public-create (Node controller/dto/drizzle evidence; service
//! 429 — messages from specs, else provisional). Ad-dispatch
//! honest 501. Role gates verified: reads READ_ROLES, triage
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

pub async fn read_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &TRIAGE_ROLES)?;
    Err(ApiError::not_ported("This leads operation"))
}

pub async fn write_np(ctx: Option<Extension<OperatorContext>>) -> HandlerResult {
    require_roles(&ctx, &WRITE_ROLES)?;
    Err(ApiError::not_ported("This leads operation"))
}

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
