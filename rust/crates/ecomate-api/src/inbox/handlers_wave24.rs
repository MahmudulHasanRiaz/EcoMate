//! Wave 24 inbox: disconnect connection, WhatsApp embedded
//! signup (validation + state + channel-apps config legs; Meta
//! provider exchange is a named conditional 501 seam), staff
//! chat-media upload. Node: InboxChannelsService.disconnect /
//! handleCallback / staffUpload. Secrets never selected,
//! returned, or logged.

use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::body::Bytes;
use axum::extract::{Extension, Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{TxOptions, with_tenant};
use ecomate_domain::inbox::{Channel, base64url_decode, base64url_encode};
use serde_json::{Value, json};

use super::chat_upload::{file_and_fields, store_chat_media};
use super::dto::InboxActor;
use super::handlers::{ApiErr, InboxState, channel_state, err_response, tenant_uuid};
use super::repo;
use super::repo_write;
use crate::tenant_middleware::TenantContext;

fn platform_env() -> Option<(String, String)> {
    let base = std::env::var("PLATFORM_API_URL").ok()?;
    let base = base.trim_end_matches('/').to_string();
    let secret = std::env::var("INTERNAL_SERVICE_SECRET").ok()?;
    if base.is_empty() || secret.is_empty() {
        return None;
    }
    Some((base, secret))
}

/// Best-effort binding release (Node bindingCall): failures are
/// swallowed, never turn a successful disconnect into an error.
async fn release_binding(channel: &str, external_id: &str, tenant_id: &str) {
    let Some((base, secret)) = platform_env() else {
        return;
    };
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
    else {
        return;
    };
    let _ = client
        .post(format!("{base}/internal/inbox-bindings/release"))
        .header("x-platform-service-token", secret)
        .json(&json!({
            "channel": channel,
            "externalAccountId": external_id,
            "tenantId": tenant_id,
        }))
        .send()
        .await;
}

/// DELETE /api/inbox/channels/connections/{id}
pub async fn disconnect_connection(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    actor: Option<Extension<InboxActor>>,
) -> Response {
    let path = "/api/inbox/channels/connections";
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let conn_id = id.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let row: Option<(String, Option<String>)> = sqlx::query_as(
                "SELECT channel, \"externalAccountId\" FROM \"InboxChannelConnection\" \
                 WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
            )
            .bind(&tenant_id)
            .bind(&conn_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|e| ApiErr(repo::db_err(e)))?;
            let Some((channel, external_id)) = row else {
                return Err(ApiErr(HttpError::not_found("Connection not found")));
            };
            if channel == "WEBSITE" {
                let row = repo::upsert_website_connection(conn, &tenant_id, "DISCONNECTED")
                    .await
                    .map_err(ApiErr::from)?;
                return Ok::<_, ApiErr>((
                    channel,
                    external_id,
                    Some(channel_state(Channel::Website, Some(&row))),
                ));
            }
            sqlx::query(
                "UPDATE \"InboxChannelConnection\" SET status = 'DISCONNECTED', \
                 \"accessTokenEnc\" = NULL, \"refreshTokenEnc\" = NULL, \
                 \"tokenExpiresAt\" = NULL, \"connectedAt\" = NULL, \
                 \"updatedAt\" = (now() AT TIME ZONE 'UTC') \
                 WHERE tenant_id = $1::uuid AND id = $2",
            )
            .bind(&tenant_id)
            .bind(&conn_id)
            .execute(&mut *conn)
            .await
            .map_err(|e| ApiErr(repo::db_err(e)))?;
            // Audit best-effort: savepoint so a failure cannot
            // abort the disconnect (Node warn-only audit).
            let _ = sqlx::query("SAVEPOINT wave24_audit")
                .execute(&mut *conn)
                .await;
            if repo_write::audit(
                conn,
                &tenant_id,
                "channel.disconnect",
                Some(&channel),
                Some(&conn_id),
                user_id.as_deref(),
            )
            .await
            .is_err()
            {
                let _ = sqlx::query("ROLLBACK TO SAVEPOINT wave24_audit")
                    .execute(&mut *conn)
                    .await;
            }
            Ok((channel, external_id, None))
        })
    })
    .await;
    let (channel, external_id, website_state) = match result {
        Ok(v) => v,
        Err(ApiErr(e)) => return err_response(&e, path),
    };
    if channel != "WEBSITE"
        && let Some(ext) = external_id.as_deref().filter(|s| !s.is_empty())
    {
        release_binding(&channel, ext, &ctx.tenant_id).await;
    }
    state.publish(json!({
        "type": "inbox.updated",
        "tenantId": ctx.tenant_id,
        "channel": channel,
    }));
    match website_state {
        Some(v) => Json(v).into_response(),
        None => Json(json!({"disconnected": true, "connectionId": id})).into_response(),
    }
}

/// Verify Node inbox-oauth signed state (HMAC, kind, exp ms).
fn verify_oauth_state(token: &str) -> Option<Value> {
    use hmac::{Hmac, KeyInit, Mac};
    let (body, mac) = token.split_once('.')?;
    if body.is_empty() || mac.is_empty() {
        return None;
    }
    let secret = [
        "OAUTH_STATE_SECRET",
        "APP_ENCRYPTION_KEY",
        "LICENSE_ENCRYPTION_KEY",
    ]
    .into_iter()
    .filter_map(|k| std::env::var(k).ok())
    .find(|v| !v.trim().is_empty())?;
    let mut h = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes()).ok()?;
    h.update(body.as_bytes());
    let expected = base64url_encode(&h.finalize().into_bytes());
    // Constant-time compare.
    let (a, b) = (mac.as_bytes(), expected.as_bytes());
    if a.len() != b.len() {
        return None;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    if diff != 0 {
        return None;
    }
    let payload: Value = serde_json::from_slice(&base64url_decode(body)?).ok()?;
    if payload["kind"] != "inbox-oauth" {
        return None;
    }
    let exp = payload["exp"].as_i64()?;
    if exp < time::OffsetDateTime::now_utc().unix_timestamp() * 1000 {
        return None;
    }
    Some(payload)
}

/// Node whatsappConfigured over platform channel-apps config.
/// Fetch failure / unconfigured = false (fail closed). The
/// app secret is checked for presence only, never logged.
async fn whatsapp_configured() -> bool {
    let Some((base, secret)) = platform_env() else {
        return false;
    };
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
    else {
        return false;
    };
    let Ok(res) = client
        .get(format!("{base}/internal/settings/inbox-channel-apps"))
        .header("x-platform-service-token", secret)
        .send()
        .await
    else {
        return false;
    };
    if !res.status().is_success() {
        return false;
    }
    let Ok(body) = res.json::<Value>().await else {
        return false;
    };
    let nonempty = |v: &Value| v.as_str().is_some_and(|s| !s.trim().is_empty());
    let meta = &body["meta"];
    let wa = &body["whatsapp"];
    let graph_ok = meta["graphVersion"].as_str().is_some_and(|v| {
        let mut parts = v.strip_prefix('v').unwrap_or("").split('.');
        matches!(
            (parts.next(), parts.next(), parts.next()),
            (Some(a), Some(b), None)
                if !a.is_empty()
                    && !b.is_empty()
                    && a.chars().all(|c| c.is_ascii_digit())
                    && b.chars().all(|c| c.is_ascii_digit())
        )
    });
    meta["enabled"] == true
        && nonempty(&meta["appId"])
        && nonempty(&meta["appSecret"])
        && nonempty(&meta["configId"])
        && nonempty(&meta["verifyToken"])
        && graph_ok
        && wa["enabled"] == true
        && nonempty(&wa["configId"])
}

/// POST /api/inbox/channels/whatsapp/embedded-signup
/// Local legs exact (DTO, signed state, code, channel-apps
/// config); Meta code exchange + number resolution + encrypted
/// save + binding claim + webhook subscribe = named seam.
pub async fn whatsapp_embedded_signup(
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/inbox/channels/whatsapp/embedded-signup";
    let mut errors = Vec::new();
    let check = |errors: &mut Vec<String>, field: &str, max: usize, required: bool| match body
        [field]
        .as_str()
    {
        Some(v) if v.chars().count() <= max => {}
        Some(_) => errors.push(format!(
            "{field} must be shorter than or equal to {max} characters"
        )),
        None if required => errors.push(format!("{field} must be a string")),
        None => {}
    };
    check(&mut errors, "code", 2000, true);
    check(&mut errors, "state", 2000, true);
    check(&mut errors, "wabaId", 64, false);
    check(&mut errors, "phoneNumberId", 64, false);
    check(&mut errors, "businessId", 64, false);
    if !errors.is_empty() {
        return err_response(&HttpError::validation(errors), path);
    }
    let state_token = body["state"].as_str().unwrap_or_default();
    let Some(payload) = verify_oauth_state(state_token) else {
        return err_response(
            &HttpError::unauthorized("Invalid or expired connect state"),
            path,
        );
    };
    if payload["channel"] != "WHATSAPP" {
        return err_response(
            &HttpError::unauthorized("Invalid or expired connect state"),
            path,
        );
    }
    // State tenant must be this tenant; never write cross-tenant.
    if payload["tenantId"].as_str() != Some(ctx.tenant_id.as_str()) {
        return err_response(
            &HttpError::unauthorized("Invalid or expired connect state"),
            path,
        );
    }
    if body["code"].as_str().unwrap_or_default().trim().is_empty() {
        return err_response(&HttpError::bad_request("Missing authorization code"), path);
    }
    if !whatsapp_configured().await {
        return err_response(
            &HttpError::conflict("Platform app for WHATSAPP is not configured"),
            path,
        );
    }
    err_response(
        &HttpError::new(
            501,
            "not yet ported: WhatsApp embedded-signup provider exchange seam \
             (Meta code exchange, WhatsApp number resolution, encrypted \
             connection save, binding claim, webhook subscribe)",
        ),
        path,
    )
}

/// POST /api/inbox/conversations/{id}/upload (staff)
pub async fn staff_upload(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    actor: Option<Extension<InboxActor>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = "/api/inbox/conversations/upload";
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let Some((file, _fields)) = file_and_fields(&content_type, &body) else {
        return err_response(&HttpError::bad_request("No file uploaded"), path);
    };
    let tid = match tenant_uuid(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let tenant_id = tid.to_string();
    let conv_id = id.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let row: Option<(String,)> = sqlx::query_as(
                "SELECT channel FROM \"InboxConversation\" \
                 WHERE tenant_id = $1::uuid AND id = $2 LIMIT 1",
            )
            .bind(&tenant_id)
            .bind(&conv_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(|e| ApiErr(repo::db_err(e)))?;
            let Some((channel,)) = row else {
                return Err(ApiErr(HttpError::not_found("Conversation not found")));
            };
            if channel == "WEBSITE" {
                let status: Option<String> = sqlx::query_scalar(
                    "SELECT status FROM \"InboxChannelConnection\" \
                     WHERE tenant_id = $1::uuid AND channel = 'WEBSITE' \
                     ORDER BY \"createdAt\" ASC LIMIT 1",
                )
                .bind(&tenant_id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|e| ApiErr(repo::db_err(e)))?;
                if status.as_deref() == Some("DISCONNECTED") {
                    return Err(ApiErr(HttpError::forbidden(
                        "Website live chat is not available for this store",
                    )));
                }
            }
            Ok::<_, ApiErr>(())
        })
    })
    .await;
    if let Err(ApiErr(e)) = result {
        return err_response(&e, path);
    }
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    let uploaded_by = match user_id {
        Some(u) if !u.is_empty() => format!("staff:{u}"),
        _ => "staff".to_string(),
    };
    match store_chat_media(&state, tid, &id, file, &uploaded_by).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => err_response(&e, path),
    }
}
