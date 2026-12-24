//! Tags / saved replies / auto-reply / staff / channel-entity
//! handlers (split from handlers.rs).

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use ecomate_domain::inbox::{Channel, clean_keywords, validate_auto_reply};
use serde_json::{Value, json};

use super::dto::{AddTagDto, AutoReplyDto, InboxActor, SavedReplyDto};
use super::handlers::{ApiErr, InboxState, assert_channel, err_response, tenant_uuid};
use super::repo;
use super::repo_config;
use super::repo_list;
use super::repo_write;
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

/// GET /api/inbox/staff-performance
pub async fn staff_performance(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    let path = "/api/inbox/staff-performance";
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
            let (counts, responded) = repo_list::staff_performance(conn, &tenant_id).await?;
            let mut by_user: HashMap<String, Value> = HashMap::new();
            for (uid, status, n) in counts {
                let entry = by_user.entry(uid.clone()).or_insert_with(|| {
                    json!({"userId": uid, "assigned": 0, "open": 0, "pending": 0,
                           "resolved": 0, "avgFirstResponseMs": null,
                           "firstResponseCount": 0})
                });
                entry["assigned"] = json!(entry["assigned"].as_i64().unwrap_or(0) + n);
                let key = match status.as_str() {
                    "OPEN" => "open",
                    "PENDING" => "pending",
                    "RESOLVED" => "resolved",
                    _ => continue,
                };
                entry[key] = json!(entry[key].as_i64().unwrap_or(0) + n);
            }
            for (uid, n, avg) in responded {
                let entry = by_user.entry(uid.clone()).or_insert_with(|| {
                    json!({"userId": uid, "assigned": 0, "open": 0, "pending": 0,
                           "resolved": 0, "avgFirstResponseMs": null,
                           "firstResponseCount": 0})
                });
                entry["avgFirstResponseMs"] = json!(avg);
                entry["firstResponseCount"] = json!(n);
            }
            let ids: Vec<String> = by_user.keys().cloned().collect();
            let names = repo::staff_names(conn, &tenant_id, &ids).await?;
            let name_map: HashMap<String, String> = names
                .into_iter()
                .map(|(id, f, l)| (id, format!("{f} {l}").trim().to_string()))
                .collect();
            let mut out: Vec<Value> = by_user
                .into_values()
                .map(|e| {
                    let count = e["firstResponseCount"].as_i64().unwrap_or(0);
                    let avg_ms = e["avgFirstResponseMs"].as_f64();
                    json!({
                        "userId": e["userId"],
                        "name": e["userId"].as_str().and_then(|id| name_map.get(id)),
                        "assigned": e["assigned"], "open": e["open"],
                        "pending": e["pending"], "resolved": e["resolved"],
                        "avgFirstResponseMinutes": if count > 0 {
                            avg_ms.map(|ms| ((ms / 60000.0) * 10.0).round() / 10.0)
                        } else { None },
                        "firstResponseSampleSize": count,
                    })
                })
                .collect();
            out.sort_by(|a, b| {
                b["resolved"]
                    .as_i64()
                    .cmp(&a["resolved"].as_i64())
                    .then(b["assigned"].as_i64().cmp(&a["assigned"].as_i64()))
            });
            Ok::<_, ApiErr>(out)
        })
    })
    .await;
    match result {
        Ok(rows) => Json(rows).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}
