//! Conversation/message handlers (split from handlers.rs).

use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use ecomate_domain::inbox::{
    Channel, ConversationStatus, Direction, ListSort, QueueFilter, THREAD_MESSAGE_LIMIT,
    decode_cursor, encode_cursor, parse_queue, parse_unread, response_time_stats,
};
use serde_json::{Value, json};

use super::customer_profile::spawn_meta_profile_enrichment;
use super::dto::{InboxActor, ListConversationsQuery};
use super::handlers::{
    ApiErr, InboxState, assert_channel, conversation_view, enrich_messages,
    entitled_channel_values, err_response, realtime_message, tenant_uuid,
};
use super::repo;
use super::repo_list;
use super::repo_list::ListPlan;
use crate::tenant_middleware::TenantContext;


/// Wire shape shared by list badge, thread detail and the
/// customer-profile response section.
fn response_stats_json(
    s: &ecomate_domain::inbox::ResponseTimeStats,
) -> Value {
    json!({
        "count": s.count, "averageMs": s.average_ms,
        "fastestMs": s.fastest_ms, "slowestMs": s.slowest_ms,
        "firstMs": s.first_ms, "pendingMs": s.pending_ms,
    })
}

/// GET /api/inbox/conversations — validated plan + keyset cursor.
pub async fn list_conversations(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Query(q): Query<ListConversationsQuery>,
) -> Response {
    let path = "/api/inbox/conversations";
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    let limit = q.limit();

    let mut plan = ListPlan {
        channels_in: Some(entitled_channel_values(&ctx)),
        ..ListPlan::default()
    };
    if let Some(raw) = q.channel.as_deref().filter(|s| !s.is_empty()) {
        match Channel::parse(raw) {
            Ok(c) => plan.channel = Some(c.as_str().to_string()),
            Err(e) => return err_response(&HttpError::new(e.status, e.message), path),
        }
    }
    if let Some(raw) = q.status.as_deref().filter(|s| !s.is_empty()) {
        match ConversationStatus::parse_filter(raw) {
            Ok(s) => plan.status = Some(s.as_str().to_string()),
            Err(e) => return err_response(&HttpError::new(e.status, e.message), path),
        }
    }
    let queue = match parse_queue(q.queue.as_deref(), user_id.is_some()) {
        Ok(v) => v,
        Err(e) => return err_response(&HttpError::new(e.status, e.message), path),
    };
    match queue {
        QueueFilter::All => {}
        QueueFilter::Unread => plan.unread = Some(true),
        QueueFilter::Waiting => {
            // ONE waiting definition (overview count = list):
            // customer awaiting a human reply, read or unread.
            plan.status = None;
            plan.status_in = Some(vec!["OPEN".into(), "PENDING".into()]);
            plan.waiting = true;
        }
        QueueFilter::Unassigned => {
            plan.assigned = Some(None);
            plan.status = None;
            plan.status_in = Some(vec!["OPEN".into(), "PENDING".into()]);
        }
        QueueFilter::Mine => {
            plan.assigned = Some(user_id.clone());
            plan.status = None;
            plan.status_in = Some(vec!["OPEN".into(), "PENDING".into()]);
        }
        QueueFilter::Status(s) => {
            plan.status = Some(s.as_str().to_string());
            plan.status_in = None;
        }
    }
    if let Some(assigned) = q.assigned.as_deref().filter(|s| !s.is_empty()) {
        if assigned == "me" {
            if user_id.is_none() {
                return err_response(
                    &HttpError::bad_request("assigned=me needs a signed-in user"),
                    path,
                );
            }
            plan.assigned = Some(user_id.clone());
        } else if assigned == "unassigned" {
            plan.assigned = Some(None);
        } else {
            plan.assigned = Some(Some(assigned.to_string()));
        }
    }
    match parse_unread(q.unread.as_deref()) {
        Ok(Some(v)) => plan.unread = Some(v),
        Ok(None) => {}
        Err(e) => return err_response(&HttpError::new(e.status, e.message), path),
    }
    if let Some(tag_id) = q.tag_id.as_deref().filter(|s| !s.is_empty()) {
        plan.tag_id = Some(tag_id.to_string());
    } else if let Some(tag) = q.tag.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        plan.tag_name = Some(repo_list::escape_like(tag));
    }
    let from_raw = q.activity_from.as_deref().or(q.date_from.as_deref());
    let to_raw = q.activity_to.as_deref().or(q.date_to.as_deref());
    if let Some(raw) = from_raw {
        match parse_activity_date(raw, false) {
            Some(iso) => plan.activity_from = Some(iso),
            None => return err_response(&HttpError::bad_request("Invalid activity date"), path),
        }
    }
    if let Some(raw) = to_raw {
        match parse_activity_date(raw, true) {
            Some(iso) => plan.activity_to = Some(iso),
            None => return err_response(&HttpError::bad_request("Invalid activity date"), path),
        }
    }
    if let Some(cs) = q.customer_state.as_deref().filter(|s| !s.is_empty()) {
        if !["matched", "unmatched"].contains(&cs) {
            return err_response(
                &HttpError::bad_request("customerState must be matched or unmatched"),
                path,
            );
        }
        plan.customer_state = Some(cs.to_string());
    }
    if let Some(os) = q.order_state.as_deref().filter(|s| !s.is_empty()) {
        if !["has_orders", "no_orders"].contains(&os) {
            return err_response(
                &HttpError::bad_request("orderState must be has_orders or no_orders"),
                path,
            );
        }
        plan.order_state = Some(os.to_string());
    }
    if let Some(search) = q.search.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        plan.search_pattern = Some(format!("%{}%", repo_list::escape_like(search)));
    }
    let sort = match ListSort::parse(q.sort.as_deref()) {
        Ok(s) => s,
        Err(e) => return err_response(&HttpError::new(e.status, e.message), path),
    };
    plan.order_sql = match sort {
        ListSort::Oldest => "c.\"createdAt\" ASC NULLS LAST, c.id ASC",
        ListSort::Unread => {
            "c.\"unreadCount\" DESC NULLS FIRST, c.\"updatedAt\" DESC NULLS FIRST, c.id DESC"
        }
        ListSort::Waiting => "c.\"updatedAt\" ASC NULLS LAST, c.id ASC",
        ListSort::Newest => "c.\"updatedAt\" DESC NULLS FIRST, c.id DESC",
    };
    if let Some(cursor_raw) = q.cursor.as_deref().filter(|s| !s.is_empty()) {
        let cursor = match decode_cursor(cursor_raw) {
            Ok(c) => c,
            Err(e) => return err_response(&HttpError::new(e.status, e.message), path),
        };
        if cursor.sort.as_deref().is_some_and(|s| s != sort.as_str()) {
            return err_response(
                &HttpError::bad_request("Cursor does not match the selected sort"),
                path,
            );
        }
        plan.cursor_sql = match sort {
            ListSort::Oldest => {
                "AND (c.\"createdAt\" > ($17::timestamptz AT TIME ZONE 'UTC') \
                 OR (c.\"createdAt\" = ($17::timestamptz AT TIME ZONE 'UTC') AND c.id > $18))"
            }
            ListSort::Waiting => {
                "AND (c.\"updatedAt\" > ($17::timestamptz AT TIME ZONE 'UTC') \
                 OR (c.\"updatedAt\" = ($17::timestamptz AT TIME ZONE 'UTC') AND c.id > $18))"
            }
            ListSort::Unread => {
                "AND (c.\"unreadCount\" < $19 \
                 OR (c.\"unreadCount\" = $19 AND c.\"updatedAt\" < ($17::timestamptz AT TIME ZONE 'UTC')) \
                 OR (c.\"unreadCount\" = $19 AND c.\"updatedAt\" = ($17::timestamptz AT TIME ZONE 'UTC') AND c.id < $18))"
            }
            ListSort::Newest => {
                "AND (c.\"updatedAt\" < ($17::timestamptz AT TIME ZONE 'UTC') \
                 OR (c.\"updatedAt\" = ($17::timestamptz AT TIME ZONE 'UTC') AND c.id < $18))"
            }
        };
        plan.cursor_at = Some(cursor.at_iso);
        plan.cursor_id = Some(cursor.id);
        plan.cursor_unread = Some(cursor.unread_count);
    }
    plan.connection_id = q.connection_id.clone().filter(|s| !s.is_empty());
    // Phase 7 source-website filter (dark = ignored).
    match crate::website_commerce::parse_website_filter(
        q.website_id.as_deref(),
        crate::website_commerce::enabled(),
    ) {
        Ok(id) => plan.website_id = id.map(|u| u.to_string()),
        Err(m) => return err_response(&HttpError::bad_request(&m), path),
    }
    let entity_id = q
        .sales_channel_entity_id
        .clone()
        .or_else(|| q.entity_id.clone())
        .filter(|s| !s.is_empty());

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
            // Entity/connection validation reads (Node order).
            if let Some(eid) = &entity_id {
                let entity = repo_list::entity_for_list(conn, &tenant_id, eid).await?;
                let Some((_, echannel, platform)) = entity else {
                    return Err(ApiErr(HttpError::not_found(
                        "Sales channel entity not found",
                    )));
                };
                let entity_channel = platform.as_deref().and_then(Channel::from_entity_platform);
                if echannel != "MESSAGING" || entity_channel.is_none() {
                    return Err(ApiErr(HttpError::bad_request(
                        "Entity is not a messaging entity",
                    )));
                }
                let entity_channel = entity_channel.map(|c| c.as_str().to_string());
                if plan.channel.is_some() && plan.channel != entity_channel {
                    return Err(ApiErr(HttpError::bad_request(
                        "Selected entity does not belong to the selected channel",
                    )));
                }
                plan.channel = entity_channel;
                plan.entity_id = Some(eid.clone());
            }
            if let Some(cid) = &plan.connection_id {
                let connection = repo_list::connection_row(conn, &tenant_id, cid).await?;
                let Some((_, cchannel, _)) = connection else {
                    return Err(ApiErr(HttpError::not_found("Connection not found")));
                };
                if plan.channel.as_deref().is_some_and(|c| c != cchannel) {
                    return Err(ApiErr(HttpError::bad_request(
                        "Selected account does not belong to the selected channel",
                    )));
                }
            }
            let (rows, total) =
                repo_list::list_conversations(conn, &tenant_id, &plan, limit).await?;
            // Per-conversation response stats for the list badge
            // (Boss 2027-01-01: minimal avg badge in the message
            // list). One query for the whole page, same human-only
            // segment definition as the thread detail below.
            let ids: Vec<String> = rows
                .iter()
                .take(limit as usize)
                .filter_map(|r| r["id"].as_str().map(str::to_string))
                .collect();
            let mut stats_by_id: std::collections::HashMap<String, Value> =
                std::collections::HashMap::new();
            if !ids.is_empty() {
                let msgs: Vec<(String, String, i64, Option<String>, Option<String>)> =
                    sqlx::query_as(
                        r#"SELECT "conversationId", direction::text,
                                  (extract(epoch FROM "createdAt") * 1000)::bigint,
                                  to_jsonb(m)->>'actor_kind', m."senderUserId"
                             FROM "InboxMessage" m
                            WHERE m.tenant_id = $1::uuid
                              AND m."conversationId" = ANY($2::text[])
                              AND m.status::text <> 'FAILED'
                              AND m."deletedAt" IS NULL
                            ORDER BY m."conversationId", m."createdAt", m.id"#,
                    )
                    .bind(&tenant_id)
                    .bind(&ids)
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|_| ApiErr(HttpError::internal()))?;
                let mut by_conv: std::collections::HashMap<
                    String,
                    Vec<(Direction, i64)>,
                > = std::collections::HashMap::new();
                for (cid, dir, at, actor, sender) in msgs {
                    let Some(dir) = Direction::parse(&dir) else {
                        continue;
                    };
                    match dir {
                        Direction::Inbound
                            if actor.as_deref().is_some_and(|a| a != "customer") =>
                        {
                            continue;
                        }
                        Direction::Outbound
                            if actor.as_deref().is_some_and(|a| a != "human_agent")
                                || (actor.is_none() && sender.is_none()) =>
                        {
                            continue;
                        }
                        _ => {}
                    }
                    by_conv.entry(cid).or_default().push((dir, at));
                }
                let now_ms = time::OffsetDateTime::now_utc().unix_timestamp() * 1000;
                for (cid, input) in by_conv {
                    if let Some(s) = response_time_stats(&input, now_ms) {
                        stats_by_id.insert(cid, response_stats_json(&s));
                    }
                }
            }
            Ok::<_, ApiErr>((rows, total, stats_by_id))
        })
    })
    .await;
    let (rows, total, stats_by_id) = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    let has_more = rows.len() as i64 > limit;
    let page: Vec<Value> = rows.into_iter().take(limit as usize).collect();
    let next_cursor = if has_more {
        page.last().map(|last| {
            let at = if sort == ListSort::Oldest {
                last["createdAt"].as_str().unwrap_or_default()
            } else {
                last["updatedAt"].as_str().unwrap_or_default()
            };
            encode_cursor(
                sort,
                at,
                last["id"].as_str().unwrap_or_default(),
                last["unreadCount"].as_i64().unwrap_or(0),
            )
        })
    } else {
        None
    };
    // viewer presence is realtime-lane state (null here);
    // responseTime is the real per-conversation aggregate above.
    spawn_meta_profile_enrichment(state.clone(), tid, page.clone());
    let data: Vec<Value> = page
        .into_iter()
        .map(|row| {
            let id = row["id"].as_str().unwrap_or_default().to_string();
            let mut view = conversation_view(row);
            view["responseTime"] = stats_by_id.get(&id).cloned().unwrap_or(Value::Null);
            view["viewer"] = Value::Null;
            view
        })
        .collect();
    Json(json!({"data": data, "total": total, "nextCursor": next_cursor, "limit": limit}))
        .into_response()
}

/// Node `parseActivityDate`: date-only upper bound inclusive.
fn parse_activity_date(raw: &str, end_exclusive: bool) -> Option<String> {
    let value = raw.trim();
    let date_only = value.len() == 10
        && value.as_bytes()[4] == b'-'
        && value.as_bytes()[7] == b'-'
        && value.chars().filter(|c| c.is_ascii_digit()).count() == 8;
    if date_only {
        let parsed = time::Date::parse(
            value,
            &time::macros::format_description!("[year]-[month]-[day]"),
        )
        .ok()?;
        let date = if end_exclusive {
            parsed.checked_add(time::Duration::days(1))?
        } else {
            parsed
        };
        return Some(format!("{date}T00:00:00.000Z"));
    }
    time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339)
        .ok()
        .map(|t| {
            t.format(&time::format_description::well_known::Rfc3339)
                .unwrap_or_default()
        })
}

/// GET /api/inbox/conversations/:id — detail + thread + summary legs.
pub async fn get_conversation(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
) -> Response {
    let path = "/api/inbox/conversations";
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let entitled = entitled_channel_values(&ctx);
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            let Some(conversation) = repo::conversation_by_id(conn, &tenant_id, &id).await? else {
                return Err(ApiErr(HttpError::not_found("Conversation not found")));
            };
            let mut messages =
                repo::thread_messages(conn, &tenant_id, &id, THREAD_MESSAGE_LIMIT, None).await?;
            messages.reverse();
            let count = repo::message_count(conn, &tenant_id, &id).await?;
            let customer = conversation["customerName"].as_str().map(str::to_string);
            let enriched = enrich_messages(conn, &tenant_id, messages, customer.as_deref()).await?;
            // Organized customer identity: same profile + report
            // + every linked account from any of the customer's
            // conversations (customer_identity module).
            let summary =
                super::customer_identity::identity_payload(conn, &tenant_id, &id, &entitled)
                    .await?;
            Ok::<_, ApiErr>((conversation, enriched, count, summary))
        })
    })
    .await;
    let (conversation, messages, count, summary) = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    if let Some(channel) = conversation["channel"]
        .as_str()
        .and_then(|c| Channel::parse(c).ok())
        && let Err(e) = assert_channel(&ctx, channel)
    {
        return err_response(&e, path);
    }
    let stats_input: Vec<(Direction, i64)> = messages
        .iter()
        .filter_map(|m| {
            // Human-only anchors, same definition as staff
            // report: bot/echo/failed/deleted never close a
            // waiting segment; non-customer inbound never opens.
            if m["status"].as_str() == Some("FAILED") || !m["deletedAt"].is_null() {
                return None;
            }
            let dir = Direction::parse(m["direction"].as_str()?)?;
            let actor = m["actorKind"].as_str();
            match dir {
                Direction::Inbound if actor.is_some_and(|a| a != "customer") => {
                    return None;
                }
                Direction::Outbound
                    if actor.is_some_and(|a| a != "human_agent")
                        || (actor.is_none() && m["senderUserId"].is_null()) =>
                {
                    return None;
                }
                _ => {}
            }
            let at = m["createdAt"].as_str()?;
            let parsed =
                time::OffsetDateTime::parse(at, &time::format_description::well_known::Rfc3339)
                    .ok()?;
            Some((dir, parsed.unix_timestamp() * 1000))
        })
        .collect();
    let stats = response_time_stats(
        &stats_input,
        time::OffsetDateTime::now_utc().unix_timestamp() * 1000,
    );
    spawn_meta_profile_enrichment(state.clone(), tid, vec![conversation.clone()]);
    let mut view = conversation_view(conversation);
    view["messages"] = json!(messages.iter().map(realtime_message).collect::<Vec<_>>());
    view["messageCount"] = json!(count);
    view["customerSummary"] = summary;
    view["responseTime"] = match stats {
        Some(s) => response_stats_json(&s),
        None => Value::Null,
    };
    view["viewer"] = Value::Null;
    Json(view).into_response()
}

/// GET /api/inbox/conversations/:id/messages — cursor page.
pub async fn list_messages(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<std::collections::HashMap<String, String>>,
) -> Response {
    let path = "/api/inbox/conversations/messages";
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|n| *n != 0)
        .unwrap_or(50)
        .clamp(1, 100);
    let cursor = q.get("cursor").cloned().filter(|s| !s.is_empty());
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    let entitled = entitled_channel_values(&ctx);
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            let Some(guard) = repo::conversation_guard(conn, &tenant_id, &id).await? else {
                return Err(ApiErr(HttpError::not_found("Conversation not found")));
            };
            if !entitled.iter().any(|c| c == &guard.1) {
                return Err(ApiErr(HttpError::forbidden(
                    "Feature is not included in your plan",
                )));
            }
            let conversation = repo::conversation_by_id(conn, &tenant_id, &id).await?;
            let customer = conversation
                .as_ref()
                .and_then(|c| c["customerName"].as_str().map(str::to_string));
            let rows =
                repo::thread_messages(conn, &tenant_id, &id, limit + 1, cursor.as_deref()).await?;
            let enriched = enrich_messages(conn, &tenant_id, rows, customer.as_deref()).await?;
            Ok::<_, ApiErr>(enriched)
        })
    })
    .await;
    let rows = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    let has_more = rows.len() as i64 > limit;
    let page: Vec<Value> = rows.into_iter().take(limit as usize).collect();
    let next_cursor = if has_more {
        page.last()
            .and_then(|m| m["id"].as_str().map(str::to_string))
    } else {
        None
    };
    Json(json!({
        "items": page.iter().map(realtime_message).collect::<Vec<_>>(),
        "nextCursor": next_cursor,
    }))
    .into_response()
}
