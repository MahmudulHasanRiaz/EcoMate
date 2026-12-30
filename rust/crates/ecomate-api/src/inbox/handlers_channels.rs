//! Channel entity / connect / start-conversation handlers
//! (split from handlers_config.rs).

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{AccessMode, TxOptions, with_tenant};
use ecomate_domain::inbox::{Channel, normalize_start_phone};
use serde::Deserialize;
use serde_json::{Value, json};

use super::dto::{InboxActor, StartConversationDto};
use super::handlers::{
    ApiErr, InboxState, assert_channel, channel_state, err_response, tenant_uuid,
};
use super::repo;
use super::repo_config;
use super::repo_list;
use super::repo_write;
use crate::tenant_middleware::TenantContext;

fn validation(errors: Vec<String>, path: &str) -> Response {
    err_response(&HttpError::validation(errors), path)
}

/// GET /api/inbox/channels/entities?channel=
pub async fn list_channel_entities(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let path = "/api/inbox/channels/entities";
    let platform = match q.get("channel") {
        Some(raw) => match Channel::parse(raw) {
            Ok(c) => c.entity_platform().map(str::to_string),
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
            repo_list::list_entities(conn, &tenant_id, platform.as_deref())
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

/// Create-entity body (Node CreateInboxEntityDto).
#[derive(Debug, Deserialize, Default)]
pub struct CreateEntityDto {
    /// Inbox channel.
    pub channel: Option<String>,
    /// Entity name.
    pub name: Option<String>,
    /// Username/handle.
    pub username: Option<String>,
    /// Profile link.
    pub link: Option<String>,
    /// Phone.
    pub phone: Option<String>,
}

/// POST /api/inbox/channels/entities
pub async fn create_channel_entity(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(dto): Json<CreateEntityDto>,
) -> Response {
    let path = "/api/inbox/channels/entities";
    let channel = match dto.channel.as_deref().map(Channel::parse) {
        Some(Ok(c)) => c,
        _ => {
            return validation(
                vec![
                    "channel must be one of the following values: MESSENGER, INSTAGRAM, WHATSAPP, TIKTOK, WEBSITE"
                        .into(),
                ],
                path,
            );
        }
    };
    if let Err(e) = assert_channel(&ctx, channel) {
        return err_response(&e, path);
    }
    let Some(platform) = channel.entity_platform() else {
        return err_response(
            &HttpError::bad_request("Website chat has no messaging entity"),
            path,
        );
    };
    let name = dto.name.as_deref().map(str::trim).unwrap_or("");
    if name.is_empty() {
        return validation(vec!["name should not be empty".into()], path);
    }
    let name = name.to_string();
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_config::create_entity(
                conn,
                &tenant_id,
                platform,
                &name,
                dto.username.as_deref(),
                dto.link.as_deref(),
                dto.phone.as_deref(),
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

/// Link-entity body.
#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LinkEntityDto {
    /// Entity id or null to unlink; omit invalid (service enforces).
    #[serde(default, deserialize_with = "super::dto::present_option_pub")]
    pub sales_channel_entity_id: Option<Option<String>>,
}

/// PATCH /api/inbox/channels/connections/:id/entity
pub async fn link_connection_entity(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(dto): Json<LinkEntityDto>,
) -> Response {
    let path = "/api/inbox/channels/connections/entity";
    let Some(entity_owned) = dto.sales_channel_entity_id.clone() else {
        return err_response(
            &HttpError::bad_request("salesChannelEntityId is required"),
            path,
        );
    };
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo_config::link_connection_entity(conn, &tenant_id, &id, entity_owned.as_deref())
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(Some(row)) => Json(row).into_response(),
        Ok(None) => err_response(&HttpError::not_found("Connection not found"), path),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// POST /api/inbox/channels/:channel/connect-intent — honest
/// not-configured shape until the channels/OAuth lane lands
/// (Node fallback when platform OAuth is unconfigured).
pub async fn connect_intent(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(channel_raw): Path<String>,
    Json(dto): Json<Value>,
) -> Response {
    let path = "/api/inbox/channels/connect-intent";
    let channel = match Channel::parse(&channel_raw) {
        Ok(c) => c,
        Err(e) => return err_response(&HttpError::new(e.status, e.message), path),
    };
    if channel == Channel::Website {
        return err_response(
            &HttpError::bad_request(
                "Website chat does not use OAuth; use POST inbox/channels/website/enable",
            ),
            path,
        );
    }
    if let Err(e) = assert_channel(&ctx, channel) {
        return err_response(&e, path);
    }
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
            repo::list_connections(conn, &tenant_id)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    let rows = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    let accounts: Vec<Value> = rows
        .iter()
        .filter(|r| r["channel"] == channel.as_str())
        .map(|r| channel_state(channel, Some(r)))
        .collect();
    let mut out = accounts
        .first()
        .cloned()
        .unwrap_or_else(|| channel_state(channel, None));
    out["connectedCount"] = json!(accounts.iter().filter(|a| a["isConnected"] == true).count());
    out["accounts"] = json!(accounts);
    out["salesChannelEntityId"] = dto
        .get("salesChannelEntityId")
        .cloned()
        .unwrap_or(Value::Null);
    out["oauthConfigured"] = json!(false);
    out["connectUrl"] = Value::Null;
    out["message"] = json!(format!(
        "Platform OAuth for {} is not configured yet; the channel cannot be connected from here until EcoMate enables it.",
        channel.as_str()
    ));
    Json(out).into_response()
}

/// POST /api/inbox/conversations/start — WhatsApp template first
/// message. Connection resolve + find-or-create/reopen, then the
/// same postMessage legs (template QUEUED + enqueue seam).
pub async fn start_conversation(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Json(dto): Json<StartConversationDto>,
) -> Response {
    let path = "/api/inbox/conversations/start";
    if let Err(e) = assert_channel(&ctx, Channel::WhatsApp) {
        return err_response(&e, path);
    }
    let errors = dto.validate();
    if !errors.is_empty() {
        return validation(errors, path);
    }
    let digits = match normalize_start_phone(dto.phone.as_deref().unwrap_or("")) {
        Ok(d) => d,
        Err(e) => return err_response(&HttpError::new(e.status, e.message), path),
    };
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    let template_name = dto
        .template_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("hello_world")
        .to_string();
    let template_language = dto
        .template_language
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("en_US")
        .to_string();
    let customer_name = dto
        .customer_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            // Connected WhatsApp connection (specific or first).
            let connection: Option<(String, String)> = sqlx::query_as(
                r#"SELECT id, status FROM "InboxChannelConnection"
                   WHERE tenant_id = $1::uuid AND channel = 'WHATSAPP'
                     AND ($2::text IS NULL OR id = $2)
                   ORDER BY "createdAt" ASC LIMIT 1"#,
            )
            .bind(&tenant_id)
            .bind(dto.connection_id.as_deref())
            .fetch_optional(&mut *conn)
            .await
            .map_err(|e| ApiErr(super::repo::db_err(e)))?;
            let Some((connection_id, _status)) = connection.filter(|(_, s)| s == "CONNECTED")
            else {
                return Err(ApiErr(HttpError::conflict(
                    "WhatsApp is not connected for this tenant; connect it first.",
                )));
            };
            // Find-or-create/reopen by external thread = digits.
            let existing: Option<String> = sqlx::query_scalar(
                r#"SELECT id FROM "InboxConversation"
                   WHERE tenant_id = $1::uuid AND "connectionId" = $2
                     AND "externalThreadId" = $3 LIMIT 1"#,
            )
            .bind(&tenant_id)
            .bind(&connection_id)
            .bind(&digits)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|e| ApiErr(super::repo::db_err(e)))?;
            let conversation_id = match existing {
                Some(id) => {
                    // Reopen clears resolver attribution too
                    // (schema-guarded until the column lands).
                    let clear_resolver =
                        if repo_write::resolved_by_column_exists(&mut *conn).await? {
                            r#""resolvedByUserId" = NULL,"#
                        } else {
                            ""
                        };
                    let sql = format!(
                        r#"UPDATE "InboxConversation" SET status = 'OPEN',
                             "resolvedAt" = NULL, {clear_resolver}
                             "assignedToUserId" = COALESCE("assignedToUserId", $3),
                             "updatedAt" = (now() AT TIME ZONE 'UTC')
                           WHERE tenant_id = $1::uuid AND id = $2"#
                    );
                    sqlx::query(sqlx::AssertSqlSafe(sql.as_str()))
                        .bind(&tenant_id)
                        .bind(&id)
                        .bind(user_id.as_deref())
                        .execute(&mut *conn)
                        .await
                        .map_err(|e| ApiErr(super::repo::db_err(e)))?;
                    id
                }
                None => {
                    let id = uuid::Uuid::new_v4().to_string();
                    sqlx::query(
                        r#"INSERT INTO "InboxConversation"
                             (tenant_id, id, "connectionId", channel,
                              "externalThreadId", "customerName",
                              "customerPhone", status, "assignedToUserId",
                              "unreadCount", "createdAt", "updatedAt")
                           VALUES ($1::uuid, $2, $3, 'WHATSAPP', $4, $5, $6,
                                   'OPEN', $7, 0,
                                   (now() AT TIME ZONE 'UTC'),
                                   (now() AT TIME ZONE 'UTC'))"#,
                    )
                    .bind(&tenant_id)
                    .bind(&id)
                    .bind(&connection_id)
                    .bind(&digits)
                    .bind(customer_name.as_deref())
                    .bind(format!("+{digits}"))
                    .bind(user_id.as_deref())
                    .execute(&mut *conn)
                    .await
                    .map_err(|e| ApiErr(super::repo::db_err(e)))?;
                    id
                }
            };
            let template = json!({"name": template_name, "language": template_language});
            let metadata = ecomate_domain::inbox::content_metadata(
                None,
                None,
                None,
                None,
                Some(&template),
                None,
            );
            let preview = ecomate_domain::inbox::rich_preview("", None, None, Some(&template));
            let message = repo_write::insert_message(
                conn,
                &tenant_id,
                &conversation_id,
                "OUTBOUND",
                "",
                user_id.as_deref(),
                "QUEUED",
                None,
                None,
                metadata.as_ref(),
                &preview,
            )
            .await?;
            let enriched =
                super::handlers::enrich_messages(conn, &tenant_id, vec![message], None).await?;
            Ok::<_, ApiErr>((conversation_id, enriched[0].clone()))
        })
    })
    .await;
    let (conversation_id, message) = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    if let (Some(enqueue_fn), Some(mid)) = (&state.enqueue_send, message["id"].as_str()) {
        enqueue_fn(
            ctx.tenant_id.clone(),
            mid.to_string(),
            repo_list::queued_generation(&message),
        );
    }
    let wire = super::handlers::realtime_message(&message);
    state.publish(json!({
        "type": "inbox.message", "tenantId": ctx.tenant_id,
        "conversationId": conversation_id, "channel": "WHATSAPP",
        "message": wire,
    }));
    Json(json!({"conversationId": conversation_id, "message": wire})).into_response()
}

/// GET /api/inbox/staff-candidates — assignable tenant staff
/// (non-suspended User rows). Guard chain (feature/roles) runs in
/// middleware; when the actor carries permissions, assign/edit
/// inbox permission is required to enumerate staff.
pub async fn staff_candidates(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
) -> Response {
    let path = "/api/inbox/staff-candidates";
    if let Some(Extension(actor)) = &actor
        && !actor.permissions.is_empty()
        && !actor
            .permissions
            .iter()
            .any(|p| p == "assign_inbox" || p == "edit_inbox")
    {
        return err_response(
            &HttpError::forbidden("Missing assign_inbox permission"),
            path,
        );
    }
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    // Staff = central org membership in THIS tenant, fail closed
    // (orders staff/list precedent). Profile rows alone include
    // customers / console / other-tenant people.
    let roles = match crate::users::member_roles(&tenant_id).await {
        Ok(r) => r,
        Err(e) => return err_response(&e.0, path),
    };
    let opts = TxOptions {
        access_mode: AccessMode::ReadOnly,
        ..TxOptions::default()
    };
    // Fetch by member central ids so the repo LIMIT applies
    // after the membership filter, not before it.
    let member_ids: Vec<String> = roles
        .iter()
        .filter(|(_, role)| crate::guard::map_org_role(role.as_str()).is_some())
        .map(|(id, _)| id.clone())
        .collect();
    let result = with_tenant(&state.db, tid, opts, |conn| {
        Box::pin(async move {
            repo::staff_candidates(conn, &tenant_id, &member_ids)
                .await
                .map_err(ApiErr)
        })
    })
    .await;
    match result {
        Ok(staff) => Json(json!(repo::merge_staff_candidates(staff, &roles))).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}
