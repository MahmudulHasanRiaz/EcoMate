//! Tags / saved replies / auto-reply / staff / channel-entity
//! handlers (split from handlers.rs).

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Json as JsonBody, Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use ecomate_domain::inbox::{Channel, clean_keywords, validate_auto_reply};
use serde_json::json;

use super::dto::{AddTagDto, AutoReplyDto, InboxActor, SavedReplyDto};
use super::handlers::{
    ApiErr, InboxState, assert_channel, entitled_channel_values, err_response, tenant_uuid,
};
use super::repo;
use super::repo_config;
use super::repo_list;
use super::repo_write;
use crate::guard::{AuthUser, UserRole};
use crate::tenant_middleware::TenantContext;

fn validation(errors: Vec<String>, path: &str) -> Response {
    err_response(&HttpError::validation(errors), path)
}

/// GET /api/inbox/tags
pub async fn list_tags(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    let path = "/api/inbox/tags";
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            repo_list::list_tags(conn, &tenant_id)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(rows) => Json(rows).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// POST /api/inbox/conversations/:id/tags
pub async fn add_conversation_tag(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<AddTagDto>,
) -> Response {
    let path = "/api/inbox/conversations/tags";
    let name = dto.name.as_deref().map(str::trim).unwrap_or("");
    if name.is_empty() {
        return err_response(&HttpError::bad_request("name must not be empty"), path);
    }
    if ecomate_domain::inbox::js_len(name) > 60 {
        return validation(
            vec!["name must be shorter than or equal to 60 characters".into()],
            path,
        );
    }
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let name = name.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            if repo::conversation_guard(conn, &tenant_id, &id)
                .await?
                .is_none()
            {
                return Err(ApiErr(HttpError::not_found("Conversation not found")));
            }
            repo_write::add_conversation_tag(conn, &tenant_id, &id, &name, dto.color.as_deref())
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(tag) => (StatusCode::CREATED, Json(tag)).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// DELETE /api/inbox/conversations/:id/tags/:tagId
pub async fn remove_conversation_tag(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path((id, tag_id)): Path<(String, String)>,
) -> Response {
    let path = "/api/inbox/conversations/tags";
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_write::remove_conversation_tag(conn, &tenant_id, &id, &tag_id)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(0) => err_response(
            &HttpError::not_found("Tag is not on this conversation"),
            path,
        ),
        Ok(_) => Json(json!({"removed": true})).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// GET /api/inbox/saved-replies?channel=
pub async fn list_saved_replies(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let path = "/api/inbox/saved-replies";
    let channel = match q.get("channel") {
        Some(raw) => match Channel::parse(raw) {
            Ok(c) => Some(c.as_str().to_string()),
            Err(e) => return err_response(&HttpError::new(e.status, e.message), path),
        },
        None => None,
    };
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            repo_list::list_saved_replies(conn, &tenant_id, channel.as_deref())
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(rows) => Json(rows).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// POST /api/inbox/saved-replies
pub async fn create_saved_reply(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Json(dto): Json<SavedReplyDto>,
) -> Response {
    let path = "/api/inbox/saved-replies";
    let errors = dto.validate(true);
    if !errors.is_empty() {
        return validation(errors, path);
    }
    let title = dto.title.as_deref().map(str::trim).unwrap_or("");
    let body = dto.body.as_deref().map(str::trim).unwrap_or("");
    if title.is_empty() {
        return err_response(&HttpError::bad_request("title must not be empty"), path);
    }
    if body.is_empty() {
        return err_response(&HttpError::bad_request("body must not be empty"), path);
    }
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    let channel = dto
        .channel
        .as_ref()
        .and_then(|c| c.as_deref())
        .map(str::to_string);
    let title = title.to_string();
    let body = body.to_string();
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_config::create_saved_reply(
                conn,
                &tenant_id,
                &title,
                &body,
                channel.as_deref(),
                dto.is_active.unwrap_or(true),
                user_id.as_deref(),
            )
            .await
            .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(row) => (StatusCode::CREATED, Json(row)).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// PATCH /api/inbox/saved-replies/:id
pub async fn update_saved_reply(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<SavedReplyDto>,
) -> Response {
    let path = "/api/inbox/saved-replies";
    let errors = dto.validate(false);
    if !errors.is_empty() {
        return validation(errors, path);
    }
    if let Some(title) = &dto.title
        && title.trim().is_empty()
    {
        return err_response(&HttpError::bad_request("title must not be empty"), path);
    }
    if let Some(body) = &dto.body
        && body.trim().is_empty()
    {
        return err_response(&HttpError::bad_request("body must not be empty"), path);
    }
    if dto.title.is_none() && dto.body.is_none() && dto.channel.is_none() && dto.is_active.is_none()
    {
        return err_response(&HttpError::bad_request("Nothing to update"), path);
    }
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let title = dto.title.as_deref().map(|s| s.trim().to_string());
    let body = dto.body.as_deref().map(|s| s.trim().to_string());
    let channel_owned: Option<Option<String>> = dto.channel.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let channel = channel_owned.as_ref().map(|c| c.as_deref());
            repo_config::update_saved_reply(
                conn,
                &tenant_id,
                &id,
                title.as_deref(),
                body.as_deref(),
                channel,
                dto.is_active,
            )
            .await
            .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(Some(row)) => Json(row).into_response(),
        Ok(None) => err_response(&HttpError::not_found("Saved reply not found"), path),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// DELETE /api/inbox/saved-replies/:id
pub async fn delete_saved_reply(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    let path = "/api/inbox/saved-replies";
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_config::delete_saved_reply(conn, &tenant_id, &id)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(0) => err_response(&HttpError::not_found("Saved reply not found"), path),
        Ok(_) => Json(json!({"removed": true})).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// GET /api/inbox/auto-reply-rules
pub async fn list_auto_reply_rules(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    let path = "/api/inbox/auto-reply-rules";
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            repo_list::list_auto_reply_rules(conn, &tenant_id)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(rows) => Json(rows).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// POST /api/inbox/auto-reply-rules
pub async fn create_auto_reply_rule(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(dto): Json<AutoReplyDto>,
) -> Response {
    let path = "/api/inbox/auto-reply-rules";
    let errors = dto.validate(true);
    if !errors.is_empty() {
        return validation(errors, path);
    }
    let name = dto.name.as_deref().map(str::trim).unwrap_or("");
    let reply = dto.reply_body.as_deref().map(str::trim).unwrap_or("");
    if name.is_empty() {
        return err_response(&HttpError::bad_request("name must not be empty"), path);
    }
    if reply.is_empty() {
        return err_response(&HttpError::bad_request("replyBody must not be empty"), path);
    }
    let keywords = clean_keywords(dto.trigger_keywords.as_deref());
    let enabled = dto.is_enabled.unwrap_or(false);
    if let Err(e) = validate_auto_reply(enabled, &keywords) {
        return err_response(&HttpError::new(e.status, e.message), path);
    }
    let channel = dto
        .channel
        .as_ref()
        .and_then(|c| c.as_deref())
        .map(str::to_string);
    if let Some(c) = channel.as_deref().and_then(|c| Channel::parse(c).ok())
        && let Err(e) = assert_channel(&ctx, c)
    {
        return err_response(&e, path);
    }
    let name = name.to_string();
    let reply = reply.to_string();
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_config::create_auto_reply(
                conn,
                &tenant_id,
                &name,
                &keywords,
                &reply,
                channel.as_deref(),
                enabled,
            )
            .await
            .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(row) => (StatusCode::CREATED, Json(row)).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// PATCH /api/inbox/auto-reply-rules/:id
pub async fn update_auto_reply_rule(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<AutoReplyDto>,
) -> Response {
    let path = "/api/inbox/auto-reply-rules";
    let errors = dto.validate(false);
    if !errors.is_empty() {
        return validation(errors, path);
    }
    if dto.name.is_none()
        && dto.reply_body.is_none()
        && dto.trigger_keywords.is_none()
        && dto.channel.is_none()
        && dto.is_enabled.is_none()
    {
        // Node checks existence first; empty-update after assert.
    }
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let Some(existing) = repo_config::auto_reply_by_id(conn, &tenant_id, &id).await? else {
                return Err(ApiErr(HttpError::not_found("Auto-reply rule not found")));
            };
            if let Some(name) = &dto.name
                && name.trim().is_empty()
            {
                return Err(ApiErr(HttpError::bad_request("name must not be empty")));
            }
            if let Some(reply) = &dto.reply_body
                && reply.trim().is_empty()
            {
                return Err(ApiErr(HttpError::bad_request(
                    "replyBody must not be empty",
                )));
            }
            let keywords = dto
                .trigger_keywords
                .as_ref()
                .map(|k| clean_keywords(Some(k)));
            let nothing = dto.name.is_none()
                && dto.reply_body.is_none()
                && keywords.is_none()
                && dto.channel.is_none()
                && dto.is_enabled.is_none();
            if nothing {
                return Err(ApiErr(HttpError::bad_request("Nothing to update")));
            }
            let next_enabled = dto
                .is_enabled
                .unwrap_or_else(|| existing["isEnabled"].as_bool().unwrap_or(false));
            let existing_keywords: Vec<String> = existing["triggerKeywords"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let next_keywords = keywords.clone().unwrap_or(existing_keywords);
            validate_auto_reply(next_enabled, &next_keywords).map_err(ApiErr::from)?;
            let name = dto.name.as_deref().map(|s| s.trim().to_string());
            let reply = dto.reply_body.as_deref().map(|s| s.trim().to_string());
            let channel = dto.channel.as_ref().map(|c| c.as_deref());
            repo_config::update_auto_reply(
                conn,
                &tenant_id,
                &id,
                repo_config::AutoReplyPatch {
                    name: name.as_deref(),
                    keywords: keywords.as_deref(),
                    reply_body: reply.as_deref(),
                    channel,
                    is_enabled: dto.is_enabled,
                },
            )
            .await
            .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(Some(row)) => Json(row).into_response(),
        Ok(None) => err_response(&HttpError::not_found("Auto-reply rule not found"), path),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// DELETE /api/inbox/auto-reply-rules/:id
pub async fn delete_auto_reply_rule(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    let path = "/api/inbox/auto-reply-rules";
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_config::delete_auto_reply(conn, &tenant_id, &id)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(0) => err_response(&HttpError::not_found("Auto-reply rule not found"), path),
        Ok(_) => Json(json!({"removed": true})).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// Days-from-civil (Howard Hinnant algorithm): proleptic
/// Gregorian day number, epoch 1970-01-01 = 0.
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = ((m + 9) % 12) as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn fmt_date(days: i64) -> String {
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Strict YYYY-MM-DD with a real calendar day; returns day number.
fn parse_date(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> { s.get(r)?.parse().ok() };
    let (y, m, d) = (num(0..4)?, num(5..7)? as u32, num(8..10)? as u32);
    if !(1..=12).contains(&m) || d == 0 || d > 31 {
        return None;
    }
    let days = days_from_civil(y, m, d);
    // Round-trip rejects 2026-02-30 and friends.
    (civil_from_days(days) == (y, m, d)).then_some(days)
}

/// Today on the Dhaka calendar (UTC+6, no DST).
fn dhaka_today() -> i64 {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    (secs + 6 * 3600).div_euclid(86400)
}

/// Resolve ?from=&to= (Dhaka dates). Default: last 7 days
/// including today. One side given anchors the other to a 7-day
/// window. Span capped at 366 days.
fn resolve_range(
    from: Option<&str>,
    to: Option<&str>,
    today: i64,
) -> Result<(String, String), String> {
    let parse = |s: Option<&str>, name: &str| -> Result<Option<i64>, String> {
        match s {
            None => Ok(None),
            Some(v) => parse_date(v)
                .map(Some)
                .ok_or_else(|| format!("{name} must be a YYYY-MM-DD date")),
        }
    };
    let from_d = parse(from, "from")?;
    let to_d = parse(to, "to")?;
    let (from_d, to_d) = match (from_d, to_d) {
        (Some(f), Some(t)) => (f, t),
        (Some(f), None) => (f, today),
        (None, Some(t)) => (t - 6, t),
        (None, None) => (today - 6, today),
    };
    if from_d > to_d {
        return Err("from must not be after to".into());
    }
    if to_d - from_d > 365 {
        return Err("date range must not exceed 366 days".into());
    }
    Ok((fmt_date(from_d), fmt_date(to_d)))
}

/// Boss 2027-01-01: admin panel sees everyone's response
/// analytics; each staff member must ALSO see their own in
/// their own inbox to self-monitor. Owner/admin = team scope;
/// every other staff role = self scope, backend-enforced (the
/// Flutter entry was owner/admin-only so staff saw nothing,
/// while web showed everyone the whole team).
fn analytics_team_view(actor: Option<&AuthUser>) -> bool {
    match actor {
        None => true,
        Some(user) => matches!(user.role, UserRole::Superadmin | UserRole::Admin),
    }
}

/// Zero-activity own row so a staff member with no replies in
/// range still sees their own analytics page, not "no staff".
fn own_zero_row(user: &AuthUser) -> serde_json::Value {
    let name = format!("{} {}", user.first_name, user.last_name)
        .trim()
        .to_string();
    json!({
        "userId": user.user_id,
        "id": user.user_id,
        "name": if name.is_empty() { serde_json::Value::Null } else { json!(name) },
        "handled": 0, "replies": 0, "resolved": 0,
        "medianFirstReplySeconds": null, "medianHandlingSeconds": null,
        "avgFirstResponseMinutes": null, "firstResponseSampleSize": 0,
        "waitingNow": 0, "assigned": 0, "open": 0, "pending": 0,
        "avgReplySeconds": null, "fastestReplySeconds": null,
        "slowestReplySeconds": null, "replySamples": 0,
        "slaBreachPct": null, "p90FirstReplySeconds": null,
        "medianReplySeconds": null, "p90ReplySeconds": null,
        "medianWaitingSeconds": null, "p90WaitingSeconds": null,
    })
}

/// Team-strip shape derived from the viewer's own row (self
/// scope): same fields clients already render, own numbers only.
fn own_team_strip(row: &serde_json::Value) -> serde_json::Value {
    json!({
        "handled": row["handled"], "replies": row["replies"],
        "resolved": row["resolved"],
        "medianFirstReplySeconds": row["medianFirstReplySeconds"],
        "medianHandlingSeconds": row["medianHandlingSeconds"],
        "waitingNow": row["waitingNow"],
        "longestWaitingSeconds": null, "waitingUnassigned": 0,
        "avgReplySeconds": row["avgReplySeconds"],
        "fastestReplySeconds": row["fastestReplySeconds"],
        "slowestReplySeconds": row["slowestReplySeconds"],
        "replySamples": row["replySamples"],
        "p90FirstReplySeconds": row["p90FirstReplySeconds"],
        "medianReplySeconds": row["medianReplySeconds"],
        "p90ReplySeconds": row["p90ReplySeconds"],
        "firstReplySamples": row["firstResponseSampleSize"],
        "slaBreachPct": row["slaBreachPct"],
        "resolutionSlaBreachPct": null, "waitingSlaBreach": 0,
        "medianWaitingSeconds": row["medianWaitingSeconds"],
        "p90WaitingSeconds": row["p90WaitingSeconds"],
    })
}

/// GET /api/inbox/analytics-config — effective per-tenant
/// business hours / idle / timezone / SLA config (defaults
/// when never saved; `configured` says whether a row exists).
pub async fn get_analytics_config(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    let path = "/api/inbox/analytics-config";
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            let config = repo_list::analytics_config(conn, &tenant_id)
                .await
                .map_err(ApiErr::from)?;
            let configured: bool = sqlx::query_scalar(
                r#"SELECT EXISTS (SELECT 1 FROM "SystemSetting"
                    WHERE tenant_id = $1::uuid AND key = $2)"#,
            )
            .bind(&tenant_id)
            .bind(ecomate_domain::inbox::ANALYTICS_CONFIG_KEY)
            .fetch_one(conn)
            .await
            .map_err(|_| ApiErr(HttpError::internal()))?;
            Ok::<_, ApiErr>(json!({"config": config, "configured": configured}))
        })
    })
    .await;
    match result {
        Ok(body) => Json(body).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// PUT /api/inbox/analytics-config — strict validation in the
/// domain; stored tenant-scoped in SystemSetting.
pub async fn put_analytics_config(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<AuthUser>>,
    JsonBody(input): JsonBody<serde_json::Value>,
) -> Response {
    let path = "/api/inbox/analytics-config";
    // Business-hours/SLA config is an owner/admin decision; a
    // staff member viewing their own analytics must not edit it.
    if !analytics_team_view(actor.as_ref().map(|Extension(u)| u)) {
        return err_response(
            &HttpError::forbidden("Only owner/admin can change analytics config"),
            path,
        );
    }
    let config = match ecomate_domain::inbox::normalize_analytics_config(&input) {
        Ok(c) => c,
        Err(errors) => return validation(errors, path),
    };
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let stored = config.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            sqlx::query(
                r#"INSERT INTO "SystemSetting" (tenant_id, key, value, "updatedAt")
                   VALUES ($1::uuid, $2, $3, (now() AT TIME ZONE 'UTC'))
                   ON CONFLICT (tenant_id, key)
                   DO UPDATE SET value = $3,
                                 "updatedAt" = (now() AT TIME ZONE 'UTC')"#,
            )
            .bind(&tenant_id)
            .bind(ecomate_domain::inbox::ANALYTICS_CONFIG_KEY)
            .bind(&stored)
            .execute(conn)
            .await
            .map_err(|_| ApiErr(HttpError::internal()))?;
            Ok::<_, ApiErr>(json!({"config": config.clone(), "configured": true}))
        })
    })
    .await;
    match result {
        Ok(body) => Json(body).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// GET /api/inbox/staff-performance?from=YYYY-MM-DD&to=YYYY-MM-DD
/// Team strip + per-staff rows (sender/resolver attributed,
/// medians, entitled channels only). Legacy per-row fields kept
/// one release; top level is {range, team, staff}.
pub async fn staff_performance(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<AuthUser>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let path = "/api/inbox/staff-performance";
    let (from, to) = match resolve_range(
        q.get("from").map(String::as_str),
        q.get("to").map(String::as_str),
        dhaka_today(),
    ) {
        Ok(r) => r,
        Err(e) => return err_response(&HttpError::bad_request(e), path),
    };
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let entitled = entitled_channel_values(&ctx);
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let (from_q, to_q) = (from.clone(), to.clone());
    let viewer = actor.map(|Extension(u)| u);
    let team_view = analytics_team_view(viewer.as_ref());
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            let (team, mut staff, config) =
                repo_list::staff_performance(conn, &tenant_id, &entitled, &from_q, &to_q).await?;
            let ids: Vec<String> = staff
                .iter()
                .filter_map(|r| r["userId"].as_str().map(str::to_string))
                .collect();
            let names = repo::staff_names(conn, &tenant_id, &ids).await?;
            let name_map: HashMap<String, String> = names
                .into_iter()
                .map(|(id, f, l)| (id, format!("{f} {l}").trim().to_string()))
                .collect();
            for row in &mut staff {
                let name = row["userId"]
                    .as_str()
                    .and_then(|id| name_map.get(id))
                    .filter(|n| !n.is_empty());
                row["name"] = json!(name);
                // Legacy id alias for older clients.
                row["id"] = row["userId"].clone();
            }
            // Self scope: only the viewer's own row (profile id
            // or legacy central id), team strip = own numbers.
            let (team, staff, scope) = if team_view || viewer.is_none() {
                (team, staff, "team")
            } else if let Some(user) = viewer.as_ref() {
                let own = staff
                    .into_iter()
                    .find(|r| {
                        r["userId"].as_str() == Some(user.user_id.as_str())
                            || r["userId"].as_str() == Some(user.central_user_id.as_str())
                    })
                    .unwrap_or_else(|| own_zero_row(user));
                let strip = own_team_strip(&own);
                (strip, vec![own], "self")
            } else {
                (team, staff, "team")
            };
            Ok::<_, ApiErr>(json!({
                "range": {"from": from_q, "to": to_q},
                "scope": scope,
                "viewerUserId": viewer.as_ref().map(|u| u.user_id.clone()),
                "team": team,
                "staff": staff,
                "config": config,
            }))
        })
    })
    .await;
    match result {
        Ok(body) => Json(body).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// GET /api/inbox/staff-performance/conversations?userId=&from=&to=&cursor=
/// One staff member's conversations in range (cap 50/page).
pub async fn staff_performance_conversations(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<AuthUser>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let path = "/api/inbox/staff-performance/conversations";
    let Some(user_id) = q.get("userId").filter(|v| !v.trim().is_empty()) else {
        return err_response(&HttpError::bad_request("userId is required"), path);
    };
    let mut user_id = user_id.clone();
    // Self scope drilldown: own conversations only, normalised
    // to the tenant profile id the report attributes by.
    if !analytics_team_view(actor.as_ref().map(|Extension(u)| u))
        && let Some(user) = actor.as_ref().map(|Extension(u)| u)
    {
        if user_id != user.user_id && user_id != user.central_user_id {
            return err_response(
                &HttpError::forbidden("Staff can only view their own performance"),
                path,
            );
        }
        user_id = user.user_id.clone();
    }
    let (from, to) = match resolve_range(
        q.get("from").map(String::as_str),
        q.get("to").map(String::as_str),
        dhaka_today(),
    ) {
        Ok(r) => r,
        Err(e) => return err_response(&HttpError::bad_request(e), path),
    };
    // Cursor: "<YYYY-MM-DD HH24:MI:SS.MS>|<conversation id>".
    let cursor = match q.get("cursor").filter(|v| !v.is_empty()) {
        None => None,
        Some(raw) => {
            let Some((at, id)) = raw.split_once('|') else {
                return err_response(&HttpError::bad_request("cursor is invalid"), path);
            };
            let shape_ok = at.len() == 23
                && at.is_ascii()
                && at.as_bytes()[4] == b'-'
                && at.as_bytes()[10] == b' '
                && parse_date(&at[..10]).is_some()
                && !id.is_empty();
            if !shape_ok {
                return err_response(&HttpError::bad_request("cursor is invalid"), path);
            }
            Some((at.to_string(), id.to_string()))
        }
    };
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let entitled = entitled_channel_values(&ctx);
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            let mut rows = repo_list::staff_conversations(
                conn,
                &tenant_id,
                &entitled,
                &from,
                &to,
                &user_id,
                cursor.as_ref().map(|c| c.0.as_str()),
                cursor.as_ref().map(|c| c.1.as_str()),
                51,
            )
            .await?;
            let next_cursor = if rows.len() > 50 {
                rows.truncate(50);
                rows.last().and_then(|r| {
                    Some(format!("{}|{}", r["cursorAt"].as_str()?, r["id"].as_str()?))
                })
            } else {
                None
            };
            for row in &mut rows {
                if let Some(obj) = row.as_object_mut() {
                    obj.remove("cursorAt");
                }
            }
            Ok::<_, ApiErr>(json!({
                "range": {"from": from, "to": to},
                "rows": rows,
                "nextCursor": next_cursor,
            }))
        })
    })
    .await;
    match result {
        Ok(body) => Json(body).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod staff_perf_range_tests {
    use super::{civil_from_days, days_from_civil, fmt_date, parse_date, resolve_range};

    #[test]
    fn civil_round_trip() {
        for (y, m, d) in [(1970, 1, 1), (2026, 12, 30), (2024, 2, 29), (2000, 3, 1)] {
            assert_eq!(civil_from_days(days_from_civil(y, m, d)), (y, m, d));
        }
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(fmt_date(days_from_civil(2026, 12, 30)), "2026-12-30");
    }

    #[test]
    fn parse_date_strict() {
        assert!(parse_date("2026-12-30").is_some());
        assert!(parse_date("2024-02-29").is_some());
        assert!(parse_date("2026-02-29").is_none());
        assert!(parse_date("2026-02-30").is_none());
        assert!(parse_date("2026-13-01").is_none());
        assert!(parse_date("30-12-2026").is_none());
        assert!(parse_date("2026/12/30").is_none());
        assert!(parse_date("").is_none());
    }

    #[test]
    fn range_defaults_last_7_dhaka_days() {
        let today = days_from_civil(2026, 12, 30);
        assert_eq!(
            resolve_range(None, None, today).unwrap(),
            ("2026-12-24".into(), "2026-12-30".into())
        );
        assert_eq!(
            resolve_range(Some("2026-12-30"), None, today).unwrap(),
            ("2026-12-30".into(), "2026-12-30".into())
        );
        assert_eq!(
            resolve_range(None, Some("2026-12-01"), today).unwrap(),
            ("2026-11-25".into(), "2026-12-01".into())
        );
        assert!(resolve_range(Some("2026-12-31"), Some("2026-12-30"), today).is_err());
        assert!(resolve_range(Some("2025-01-01"), Some("2026-12-30"), today).is_err());
        assert!(resolve_range(Some("nope"), None, today).is_err());
    }
}
