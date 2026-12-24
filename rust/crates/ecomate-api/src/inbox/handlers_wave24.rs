//! Wave 24/28 inbox: disconnect connection, WhatsApp embedded
//! signup (validation + state + channel-apps config + Meta code
//! exchange, number resolution, encrypted save, binding claim,
//! webhook subscribe), staff chat-media upload. Node:
//! InboxChannelsService.disconnect / handleCallback / staffUpload.
//! Secrets never selected, returned, or logged; cipher absent =
//! named conditional 501 before the single-use code is burned.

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
use uuid::Uuid;

use super::chat_upload::{file_and_fields, store_chat_media};
use super::dto::InboxActor;
use super::handlers::{
    ApiErr, InboxState, assert_channel, channel_state, err_response, tenant_uuid,
};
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

struct WaConfig {
    app_id: String,
    app_secret: String,
    graph_version: String,
}

/// Node whatsappConfigured over platform channel-apps config.
/// Fetch failure / unconfigured = None (fail closed). The app
/// secret is carried only to the Graph token call, never logged.
async fn whatsapp_config() -> Option<WaConfig> {
    let (base, secret) = platform_env()?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .ok()?;
    let res = client
        .get(format!("{base}/internal/settings/inbox-channel-apps"))
        .header("x-platform-service-token", secret)
        .send()
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    let body = res.json::<Value>().await.ok()?;
    let nonempty = |v: &Value| {
        v.as_str()
            .map(str::trim)
            .filter(|x| !x.is_empty())
            .map(str::to_string)
    };
    let meta = &body["meta"];
    let wa = &body["whatsapp"];
    let graph_version = nonempty(&meta["graphVersion"]).filter(|v| {
        let mut parts = v.strip_prefix('v').unwrap_or("").split('.');
        matches!(
            (parts.next(), parts.next(), parts.next()),
            (Some(a), Some(b), None)
                if !a.is_empty()
                    && !b.is_empty()
                    && a.chars().all(|c| c.is_ascii_digit())
                    && b.chars().all(|c| c.is_ascii_digit())
        )
    })?;
    if meta["enabled"] != true
        || wa["enabled"] != true
        || nonempty(&meta["configId"]).is_none()
        || nonempty(&meta["verifyToken"]).is_none()
        || nonempty(&wa["configId"]).is_none()
    {
        return None;
    }
    Some(WaConfig {
        app_id: nonempty(&meta["appId"])?,
        app_secret: nonempty(&meta["appSecret"])?,
        graph_version,
    })
}

fn graph_base() -> String {
    std::env::var("META_GRAPH_BASE_URL")
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "https://graph.facebook.com".to_string())
}

fn urlencoding(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Graph JSON call; Meta error message surfaced truncated, the
/// request (secret/code/token) never echoed or logged.
async fn graph_json(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: String,
    bearer: Option<&str>,
    form: Option<Vec<(&str, String)>>,
) -> Result<Value, HttpError> {
    let mut req = client.request(method, url);
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    if let Some(form) = form {
        let body = form
            .iter()
            .map(|(k, v)| format!("{}={}", urlencoding(k), urlencoding(v)))
            .collect::<Vec<_>>()
            .join("&");
        req = req
            .header("content-type", "application/x-www-form-urlencoded")
            .body(body);
    }
    let res = req
        .send()
        .await
        .map_err(|_| HttpError::new(502, "WhatsApp connection failed: Meta Graph unreachable"))?;
    let status = res.status();
    let body = res.json::<Value>().await.unwrap_or(Value::Null);
    if !status.is_success() {
        let msg = body["error"]["message"]
            .as_str()
            .unwrap_or("Meta Graph request failed");
        let msg: String = msg.chars().take(300).collect();
        return Err(HttpError::bad_request(format!(
            "WhatsApp connection failed: {msg}"
        )));
    }
    Ok(body)
}

/// POST /api/inbox/channels/whatsapp/embedded-signup
/// DTO + signed state + code + channel-apps config exact, then
/// the provider exchange leg (whatsapp_exchange below).
pub async fn whatsapp_embedded_signup(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    actor: Option<Extension<InboxActor>>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/inbox/channels/whatsapp/embedded-signup";
    if let Err(e) = assert_channel(&ctx, Channel::WhatsApp) {
        return err_response(&e, path);
    }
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
    let Some(config) = whatsapp_config().await else {
        return err_response(
            &HttpError::conflict("Platform app for WHATSAPP is not configured"),
            path,
        );
    };
    let user_id = actor.and_then(|Extension(a)| a.user_id);
    match whatsapp_exchange(&state, &ctx, &body, &config, user_id.as_deref()).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => err_response(&e, path),
    }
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

/// Meta embedded-signup exchange: code -> token (long-lived when
/// Meta allows), debug_token app binding + WABA resolution,
/// phone-number resolution, webhook subscribe, platform binding
/// claim, encrypted connection save (one tenant tx) + audit +
/// publish. Cipher is checked BEFORE the exchange so a missing
/// key never burns the single-use code (named conditional 501).
async fn whatsapp_exchange(
    state: &Arc<InboxState>,
    ctx: &Arc<TenantContext>,
    body: &Value,
    config: &WaConfig,
    user_id: Option<&str>,
) -> Result<Value, HttpError> {
    let cipher = ecomate_integrations::seams::AppCipher::from_env().map_err(|_| {
        HttpError::new(
            501,
            "credential encrypt seam not wired: APP_ENCRYPTION_KEY absent or invalid, WhatsApp token cannot be stored encrypted",
        )
    })?;
    let tid = tenant_uuid(ctx)?;
    let tenant_id = tid.to_string();
    let code = body["code"].as_str().unwrap_or_default().trim().to_string();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| HttpError::internal())?;
    let graph = graph_base();
    let version = &config.graph_version;
    let token_body = graph_json(
        &client,
        reqwest::Method::POST,
        format!("{graph}/{version}/oauth/access_token"),
        None,
        Some(vec![
            ("client_id", config.app_id.clone()),
            ("client_secret", config.app_secret.clone()),
            ("code", code),
        ]),
    )
    .await?;
    let mut access_token = token_body["access_token"]
        .as_str()
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .ok_or_else(|| {
            HttpError::bad_request(
                "WhatsApp connection failed: Meta did not return an access token",
            )
        })?;
    let mut expires_in = token_body["expires_in"].as_i64();
    // Long-lived exchange; failure keeps the original token.
    if let Ok(long) = graph_json(
        &client,
        reqwest::Method::POST,
        format!("{graph}/{version}/oauth/access_token"),
        None,
        Some(vec![
            ("grant_type", "fb_exchange_token".to_string()),
            ("client_id", config.app_id.clone()),
            ("client_secret", config.app_secret.clone()),
            ("fb_exchange_token", access_token.clone()),
        ]),
    )
    .await
        && let Some(tok) = long["access_token"].as_str().filter(|v| !v.is_empty())
    {
        access_token = tok.to_string();
        expires_in = long["expires_in"].as_i64().or(expires_in);
    }
    // debug_token: app binding + granular WABA target.
    let mut waba_id = body["wabaId"]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let debug_url = format!(
        "{graph}/debug_token?input_token={}&access_token={}%7C{}",
        url_encode(&access_token),
        url_encode(&config.app_id),
        url_encode(&config.app_secret)
    );
    if let Ok(debug) = graph_json(&client, reqwest::Method::GET, debug_url, None, None).await {
        let data = &debug["data"];
        if let Some(app_id) = data["app_id"].as_str()
            && app_id != config.app_id
        {
            return Err(HttpError::bad_request(
                "WhatsApp connection failed: token was issued for a different app",
            ));
        }
        if waba_id.is_none()
            && let Some(scopes) = data["granular_scopes"].as_array()
        {
            for scope in scopes {
                let name = scope["scope"].as_str().unwrap_or("");
                if name.contains("whatsapp")
                    && let Some(target) = scope["target_ids"]
                        .as_array()
                        .and_then(|a| a.first())
                        .and_then(Value::as_str)
                {
                    waba_id = Some(target.to_string());
                    break;
                }
            }
        }
    }
    let mut phone_number_id = body["phoneNumberId"]
        .as_str()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    let mut display_name: Option<String> = None;
    if phone_number_id.is_none()
        && let Some(waba) = &waba_id
    {
        let numbers = graph_json(
            &client,
            reqwest::Method::GET,
            format!(
                "{graph}/{version}/{waba}/phone_numbers?fields=id,display_phone_number,verified_name"
            ),
            Some(&access_token),
            None,
        )
        .await?;
        if let Some(first) = numbers["data"].as_array().and_then(|a| a.first()) {
            phone_number_id = first["id"].as_str().map(str::to_string);
            display_name = first["verified_name"]
                .as_str()
                .or_else(|| first["display_phone_number"].as_str())
                .map(str::to_string);
        }
    }
    let Some(phone_number_id) = phone_number_id else {
        return Err(HttpError::bad_request(
            "WhatsApp connection failed: phone number could not be resolved from the embedded signup session",
        ));
    };
    if display_name.is_none()
        && let Ok(number) = graph_json(
            &client,
            reqwest::Method::GET,
            format!(
                "{graph}/{version}/{phone_number_id}?fields=id,display_phone_number,verified_name"
            ),
            Some(&access_token),
            None,
        )
        .await
    {
        display_name = number["verified_name"]
            .as_str()
            .or_else(|| number["display_phone_number"].as_str())
            .map(str::to_string);
    }
    let Some(waba_id) = waba_id else {
        return Err(HttpError::bad_request(
            "WhatsApp connection failed: WhatsApp Business Account could not be resolved from the embedded signup session",
        ));
    };
    // Webhook subscribe before save: a saved-but-unsubscribed
    // connection would silently receive nothing.
    graph_json(
        &client,
        reqwest::Method::POST,
        format!("{graph}/{version}/{waba_id}/subscribed_apps"),
        Some(&access_token),
        None,
    )
    .await?;
    let token_enc = cipher.encrypt(&access_token).map_err(|_| {
        HttpError::new(
            501,
            "credential encrypt seam not wired: token encryption failed",
        )
    })?;
    let expires_at = expires_in.filter(|v| *v > 0).map(|secs| {
        let dt = time::OffsetDateTime::now_utc() + time::Duration::seconds(secs);
        format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
            dt.year(),
            dt.month() as u8,
            dt.day(),
            dt.hour(),
            dt.minute(),
            dt.second()
        )
    });
    // Existing row id (reconnect) or a fresh one for the claim.
    let existing_id: Option<String> = {
        let (tid2, phone2) = (tenant_id.clone(), phone_number_id.clone());
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move {
                let r: Option<(String,)> = sqlx::query_as(
                    "SELECT id FROM \"InboxChannelConnection\" \
                     WHERE tenant_id=$1::uuid AND channel='WHATSAPP' \
                       AND \"externalAccountId\"=$2 LIMIT 1",
                )
                .bind(&tid2)
                .bind(&phone2)
                .fetch_optional(&mut *conn)
                .await
                .map_err(|e| ApiErr(repo::db_err(e)))?;
                Ok::<_, ApiErr>(r.map(|x| x.0))
            })
        })
        .await
        .map_err(|ApiErr(e)| e)?
    };
    let connection_id = existing_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    claim_binding(&phone_number_id, &tenant_id, &connection_id).await?;
    let save = {
        let (tid2, phone2, name2, enc2, exp2, cid2) = (
            tenant_id.clone(),
            phone_number_id.clone(),
            display_name
                .clone()
                .unwrap_or_else(|| "WhatsApp".to_string()),
            token_enc,
            expires_at,
            connection_id.clone(),
        );
        let actor = user_id.map(str::to_string);
        with_tenant(&state.db, tid, TxOptions::default(), |conn| {
            Box::pin(async move {
                let row: Value = sqlx::query_scalar(
                    "INSERT INTO \"InboxChannelConnection\" AS conn \
                       (tenant_id,id,channel,status,\"externalAccountId\",\"displayName\", \
                        \"accessTokenEnc\",\"tokenExpiresAt\",\"lastError\",\"connectedAt\", \
                        \"createdAt\",\"updatedAt\") \
                     VALUES ($1::uuid,$2,'WHATSAPP','CONNECTED',$3,$4,$5, \
                       $6::timestamp,NULL,(now() AT TIME ZONE 'UTC'), \
                       (now() AT TIME ZONE 'UTC'),(now() AT TIME ZONE 'UTC')) \
                     ON CONFLICT (tenant_id,channel,\"externalAccountId\") \
                     DO UPDATE SET status='CONNECTED',\"displayName\"=EXCLUDED.\"displayName\", \
                       \"accessTokenEnc\"=EXCLUDED.\"accessTokenEnc\", \
                       \"refreshTokenEnc\"=NULL, \
                       \"tokenExpiresAt\"=EXCLUDED.\"tokenExpiresAt\",\"lastError\"=NULL, \
                       \"connectedAt\"=(now() AT TIME ZONE 'UTC'), \
                       \"updatedAt\"=(now() AT TIME ZONE 'UTC') \
                     RETURNING jsonb_build_object('id',conn.id,'channel',conn.channel, \
                       'status',conn.status,'externalAccountId',conn.\"externalAccountId\", \
                       'displayName',conn.\"displayName\",'lastError',conn.\"lastError\", \
                       'connectedAt',to_char(conn.\"connectedAt\" AT TIME ZONE 'UTC', \
                         'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
                       'salesChannelEntityId',conn.\"salesChannelEntityId\", \
                       'salesChannelEntity',NULL)",
                )
                .bind(&tid2)
                .bind(&cid2)
                .bind(&phone2)
                .bind(&name2)
                .bind(&enc2)
                .bind(&exp2)
                .fetch_one(&mut *conn)
                .await
                .map_err(|e| ApiErr(repo::db_err(e)))?;
                let _ = sqlx::query("SAVEPOINT wave28_audit")
                    .execute(&mut *conn)
                    .await;
                if repo_write::audit(
                    conn,
                    &tid2,
                    "channel.connect",
                    Some("WHATSAPP"),
                    row["id"].as_str(),
                    actor.as_deref(),
                )
                .await
                .is_err()
                {
                    let _ = sqlx::query("ROLLBACK TO SAVEPOINT wave28_audit")
                        .execute(&mut *conn)
                        .await;
                }
                Ok::<_, ApiErr>(row)
            })
        })
        .await
    };
    let row = match save {
        Ok(row) => row,
        Err(ApiErr(e)) => {
            // Binding claimed but save failed: release best-effort.
            release_binding("WHATSAPP", &phone_number_id, &tenant_id).await;
            return Err(e);
        }
    };
    state.publish(json!({
        "type": "inbox.updated", "tenantId": tenant_id, "channel": "WHATSAPP",
    }));
    Ok(channel_state(Channel::WhatsApp, Some(&row)))
}

/// Platform binding claim; 409 = another store owns the number.
async fn claim_binding(
    external_id: &str,
    tenant_id: &str,
    connection_id: &str,
) -> Result<(), HttpError> {
    let Some((base, secret)) = platform_env() else {
        return Err(HttpError::conflict(
            "Platform app for WHATSAPP is not configured",
        ));
    };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|_| HttpError::internal())?;
    let res = client
        .post(format!("{base}/internal/inbox-bindings/claim"))
        .header("x-platform-service-token", secret)
        .json(&json!({
            "channel": "WHATSAPP",
            "externalAccountId": external_id,
            "tenantId": tenant_id,
            "connectionId": connection_id,
        }))
        .send()
        .await
        .map_err(|_| {
            HttpError::new(
                502,
                "WhatsApp connection failed: binding service unreachable",
            )
        })?;
    if res.status().is_success() {
        return Ok(());
    }
    if res.status().as_u16() == 409 {
        return Err(HttpError::conflict(
            "This account is already connected to another store",
        ));
    }
    Err(HttpError::new(
        502,
        "WhatsApp connection failed: binding claim was rejected",
    ))
}

fn url_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}
