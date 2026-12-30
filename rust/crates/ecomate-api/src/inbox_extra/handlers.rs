//! Internal console-inbox + public website chat handlers (wave 8).
//! Internal routes reuse the admin inbox handlers with a fabricated
//! system-tenant context + mapped operator profile, exactly as Node
//! InboxInternalController reuses InboxService. Public routes port
//! InboxChannelsService visitor legs.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Extension, Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use ecomate_core::error::HttpError;
use ecomate_db::{DbError, TxOptions, with_tenant};
use ecomate_domain::inbox::{
    base64url_decode, base64url_encode, content_metadata, parse_attachment, rich_preview,
};
use ecomate_domain::orders::{normalize_phone, phone_variants};
use ecomate_domain::tenancy::TenantRecord;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::dto;
use super::repo;
use crate::inbox::bridge;
use crate::inbox::{InboxActor, InboxState, visitor_profile_picture, website_chat_entitled};
use crate::tenant_middleware::TenantContext;

pub const SYSTEM_TENANT_SLUG: &str = "ecomate-support";
const OPERATOR_USERNAME_PREFIX: &str = "console-operator-";
const OPERATOR_EMAIL_DOMAIN: &str = "ecomate-support.invalid";

pub struct ApiErr(pub HttpError);
impl From<DbError> for ApiErr {
    fn from(_: DbError) -> Self {
        Self(HttpError::internal())
    }
}
impl From<HttpError> for ApiErr {
    fn from(e: HttpError) -> Self {
        Self(e)
    }
}

pub fn err_response(e: &HttpError, path: &str) -> Response {
    let ts = time::OffsetDateTime::now_utc()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default();
    let status = StatusCode::from_u16(e.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(e.body(path, &ts))).into_response()
}

fn header(headers: &HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_string()
}

/// PlatformServiceTokenGuard: INTERNAL_SERVICE_SECRET timing-safe +
/// no proxy-forwarded headers. Direct-peer IP leg needs ConnectInfo
/// wiring in the bin (named gap); forwarded-header leg enforced here.
fn assert_service_token(headers: &HeaderMap) -> Result<(), HttpError> {
    let expected = std::env::var("INTERNAL_SERVICE_SECRET").unwrap_or_default();
    let provided = header(headers, "x-platform-service-token");
    let forwarded = headers.keys().any(|k| {
        let k = k.as_str();
        k.starts_with("x-forwarded-") || k == "forwarded"
    });
    let ok = !expected.is_empty()
        && !forwarded
        && provided.len() == expected.len()
        && provided
            .bytes()
            .zip(expected.bytes())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0;
    if ok {
        Ok(())
    } else {
        Err(HttpError::unauthorized("Invalid platform service token"))
    }
}

fn system_tenant_id(headers: &HeaderMap) -> Result<Uuid, HttpError> {
    let raw = header(headers, "x-system-tenant-id");
    Uuid::parse_str(&raw).map_err(|_| {
        HttpError::bad_request("x-system-tenant-id header (system tenant uuid) is required")
    })
}

pub fn tenant_ctx(tenant_id: Uuid, slug: &str, is_system: bool) -> Arc<TenantContext> {
    Arc::new(TenantContext {
        tenant_id: tenant_id.to_string(),
        slug: slug.to_string(),
        status: "ACTIVE".to_string(),
        base_domain: None,
        canonical_host: None,
        is_alias: false,
        is_system,
        record: Arc::new(TenantRecord {
            id: tenant_id.to_string(),
            slug: slug.to_string(),
            name: None,
            status: "ACTIVE".to_string(),
            hosts: Vec::new(),
            main_host: None,
            redirect_hosts: Vec::new(),
            is_system,
            features: None,
            subscription_status: None,
            plan_name: None,
            grace_ends_at_ms: None,
            valid_until_ms: None,
            blocked_areas: Vec::new(),
            limits: Vec::new(),
            quota: None,
            websites: Vec::new(),
        }),
        website_id: None,
        website_slug: None,
        website_name: None,
        website_status: None,
        website_role: None,
        website_canonical_host: None,
        template_id: None,
        template_version: None,
        is_default_website: true,
    })
}

pub struct Operator {
    pub operator_id: String,
    pub role: String,
    pub profile_id: String,
}

/// runOperator: token + system tenant + operator profile mapping.
async fn run_operator(
    state: &Arc<InboxState>,
    headers: &HeaderMap,
) -> Result<(Uuid, Operator), HttpError> {
    assert_service_token(headers)?;
    let tenant_id = system_tenant_id(headers)?;
    let operator_id = header(headers, "x-operator-id");
    if operator_id.is_empty() || operator_id.len() > 200 {
        return Err(HttpError::bad_request("x-operator-id header is required"));
    }
    let name = {
        let n = dto::slice_chars(
            &dto::decode_header_text(&header(headers, "x-operator-name")),
            160,
        );
        if n.is_empty() {
            "Operator".to_string()
        } else {
            n
        }
    };
    let role = {
        let r = dto::slice_chars(
            &dto::decode_header_text(&header(headers, "x-operator-role")),
            60,
        );
        if r.is_empty() {
            "operator".to_string()
        } else {
            r
        }
    };
    let email_raw = header(headers, "x-operator-email").to_lowercase();
    let email = if !email_raw.is_empty() && email_raw.len() <= 254 && email_raw.contains('@') {
        Some(email_raw)
    } else {
        None
    };
    let tid_str = tenant_id.to_string();
    let profile_id =
        ensure_operator_profile(state, tenant_id, &tid_str, &operator_id, &name, email).await?;
    Ok((
        tenant_id,
        Operator {
            operator_id,
            role,
            profile_id,
        },
    ))
}

async fn ensure_operator_profile(
    state: &Arc<InboxState>,
    tenant_id: Uuid,
    tid_str: &str,
    operator_id: &str,
    name: &str,
    email: Option<String>,
) -> Result<String, HttpError> {
    let (first, last) = dto::split_name(name);
    let tid = tid_str.to_string();
    let op = operator_id.to_string();
    let existing = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        let (tid, op) = (tid.clone(), op.clone());
        Box::pin(async move {
            repo::operator_profile(conn, &tid, &op)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await
    .map_err(|ApiErr(e)| e)?;
    if let Some((id, ef, el, status)) = existing {
        if ef != first || el != last || status != "active" {
            let (tid, id2, f, l) = (tid_str.to_string(), id.clone(), first, last);
            with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
                Box::pin(async move {
                    repo::heal_operator_profile(conn, &tid, &id2, &f, &l)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await
            .map_err(|ApiErr(e)| e)?;
        }
        return Ok(id);
    }
    let digest = {
        let mut h = Sha256::new();
        h.update(operator_id.as_bytes());
        let bytes = h.finalize();
        bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()[..24].to_string()
    };
    let username = format!("{OPERATOR_USERNAME_PREFIX}{digest}");
    let placeholder = format!("{username}@{OPERATOR_EMAIL_DOMAIN}");
    let create = |mail: String| {
        let (tid, f, l, u, op) = (
            tid_str.to_string(),
            first.clone(),
            last.clone(),
            username.clone(),
            operator_id.to_string(),
        );
        let db = Arc::clone(&state.db);
        async move {
            with_tenant(&db, tenant_id, TxOptions::default(), |conn| {
                Box::pin(async move {
                    repo::create_operator_profile(conn, &tid, &f, &l, &u, &mail, &op)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await
            .map_err(|ApiErr(e)| e)
        }
    };
    match create(email.clone().unwrap_or_else(|| placeholder.clone())).await {
        Ok(id) => Ok(id),
        Err(_) => {
            // Race re-read, then placeholder fallback (Node exact).
            let (tid, op) = (tid_str.to_string(), operator_id.to_string());
            let raced = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
                Box::pin(async move {
                    repo::operator_profile(conn, &tid, &op)
                        .await
                        .map_err(ApiErr::from)
                })
            })
            .await
            .map_err(|ApiErr(e)| e)?;
            if let Some((id, _, _, _)) = raced {
                return Ok(id);
            }
            if email.is_some() {
                return create(placeholder).await;
            }
            Err(HttpError::conflict("Failed to create operator profile"))
        }
    }
}

async fn translate_assignee(state: &Arc<InboxState>, tenant_id: Uuid, value: &str) -> String {
    let (tid, v) = (tenant_id.to_string(), value.to_string());
    let found = with_tenant(&state.db, tenant_id, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::operator_profile(conn, &tid, &v)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await
    .ok()
    .flatten();
    found
        .map(|(id, _, _, _)| id)
        .unwrap_or_else(|| value.to_string())
}

fn actor(profile_id: &str) -> Option<Extension<InboxActor>> {
    Some(Extension(InboxActor {
        user_id: Some(profile_id.to_string()),
        permissions: Vec::new(),
    }))
}

macro_rules! op_ctx {
    ($state:expr, $headers:expr, $path:expr) => {
        match run_operator($state, $headers).await {
            Ok(v) => v,
            Err(e) => return err_response(&e, $path),
        }
    };
}

// ── Internal operator routes ────────────────────────────────────────

pub async fn internal_overview(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
) -> Response {
    let (tid, op) = op_ctx!(&state, &headers, "/api/internal/console-inbox/overview");
    bridge::overview(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        actor(&op.profile_id),
    )
    .await
}

pub async fn internal_channels(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
) -> Response {
    let (tid, _op) = op_ctx!(&state, &headers, "/api/internal/console-inbox/channels");
    bridge::list_channels(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
    )
    .await
}

pub async fn internal_enable_website(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
) -> Response {
    let (tid, _op) = op_ctx!(
        &state,
        &headers,
        "/api/internal/console-inbox/channels/website/enable"
    );
    bridge::set_website(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        true,
    )
    .await
}

pub async fn internal_disable_website(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
) -> Response {
    let (tid, _op) = op_ctx!(
        &state,
        &headers,
        "/api/internal/console-inbox/channels/website/disable"
    );
    bridge::set_website(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        false,
    )
    .await
}

pub async fn internal_connect_intent(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Path(channel): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let (tid, _op) = op_ctx!(
        &state,
        &headers,
        "/api/internal/console-inbox/channels/connect-intent"
    );
    bridge::connect_intent(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        Path(channel),
        Json(body),
    )
    .await
}

pub async fn internal_disconnect(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let path = "/api/internal/console-inbox/channels/connections";
    let (tid, _op) = op_ctx!(&state, &headers, path);
    let tid_str = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::disconnect_connection(conn, &tid_str, &id)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => err_response(&HttpError::not_found("Connection not found"), path),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

pub async fn internal_list_conversations(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Query(mut q): Query<bridge::ListConversationsQuery>,
) -> Response {
    let (tid, op) = op_ctx!(
        &state,
        &headers,
        "/api/internal/console-inbox/conversations"
    );
    if let Some(assigned) = q.assigned.clone()
        && assigned != "me"
        && assigned != "unassigned"
    {
        q.assigned = Some(translate_assignee(&state, tid, &assigned).await);
    }
    bridge::list_conversations(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        actor(&op.profile_id),
        Query(q),
    )
    .await
}

pub async fn internal_get_conversation(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let (tid, _op) = op_ctx!(
        &state,
        &headers,
        "/api/internal/console-inbox/conversations"
    );
    bridge::get_conversation(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        Path(id),
    )
    .await
}

pub async fn internal_update_conversation(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(mut dto): Json<bridge::UpdateConversationDto>,
) -> Response {
    let (tid, _op) = op_ctx!(
        &state,
        &headers,
        "/api/internal/console-inbox/conversations"
    );
    if let Some(Some(assigned)) = dto.assigned_to_user_id.clone()
        && !assigned.is_empty()
    {
        dto.assigned_to_user_id = Some(Some(translate_assignee(&state, tid, &assigned).await));
    }
    bridge::update_conversation(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        None,
        Path(id),
        Json(dto),
    )
    .await
}

pub async fn internal_list_messages(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let (tid, _op) = op_ctx!(
        &state,
        &headers,
        "/api/internal/console-inbox/conversations/messages"
    );
    bridge::list_messages(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        Path(id),
        Query(q),
    )
    .await
}

pub async fn internal_post_message(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(mut dto): Json<bridge::PostMessageDto>,
) -> Response {
    let (tid, op) = op_ctx!(
        &state,
        &headers,
        "/api/internal/console-inbox/conversations/messages"
    );
    // Support replies never carry a catalog (Node strips the field).
    dto.catalog_product_ids = None;
    bridge::post_message(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        actor(&op.profile_id),
        Path(id),
        Json(dto),
    )
    .await
}

pub async fn internal_start_conversation(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/internal/console-inbox/conversations/start";
    let (tid, op) = op_ctx!(&state, &headers, path);
    let channel = body["channel"]
        .as_str()
        .unwrap_or("WHATSAPP")
        .to_uppercase();
    if channel != "WHATSAPP" {
        return err_response(
            &HttpError::bad_request(
                "Only WhatsApp conversations can be started by an operator; website chat is visitor-initiated",
            ),
            path,
        );
    }
    if body["templateName"]
        .as_str()
        .is_some_and(|t| !t.trim().is_empty())
    {
        return err_response(
            &HttpError::bad_request(
                "WhatsApp template sending is not supported yet; start the conversation without a template and reply in the thread",
            ),
            path,
        );
    }
    let raw_phone = body["phone"].as_str().unwrap_or("");
    let (e164, digits) = match start_phone(raw_phone) {
        Some(v) => v,
        None => {
            return err_response(
                &HttpError::bad_request("A valid phone number is required"),
                path,
            );
        }
    };
    let connection_id = body["connectionId"].as_str().map(str::to_string);
    let name = body["name"]
        .as_str()
        .map(|n| dto::slice_chars(n.trim(), 120))
        .filter(|n| !n.is_empty());
    let tid_str = tid.to_string();
    let profile = op.profile_id.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let conn_id =
                repo::connected_whatsapp(conn, &tid_str, connection_id.as_deref())
                    .await
                    .map_err(ApiErr::from)?;
            let Some(conn_id) = conn_id else {
                return Err(ApiErr(HttpError::conflict(
                    "WhatsApp is not connected for EcoMate Support; connect it in channel settings before starting a chat",
                )));
            };
            let (row, created) = repo::start_operator_conversation(
                conn,
                &tid_str,
                &conn_id,
                &digits,
                &e164,
                name.as_deref(),
                &profile,
            )
            .await
            .map_err(ApiErr::from)?;
            Ok::<Value, ApiErr>(json!({
                "id": row["id"],
                "conversationId": row["id"],
                "channel": "WHATSAPP",
                "status": row["status"],
                "connectionId": conn_id,
                "assignedToUserId": row["assignedToUserId"],
                "created": created,
            }))
        })
    })
    .await;
    match result {
        Ok(v) => Json(v).into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

/// BD via shared normaliser; other E.164 accepted as-is (Node).
fn start_phone(raw: &str) -> Option<(String, String)> {
    if let Some(bd) = normalize_phone(raw) {
        let digits = bd.trim_start_matches('+').to_string();
        return Some((bd, digits));
    }
    let cleaned: String = ecomate_core::phone::fold_bangla_digits(raw)
        .chars()
        .filter(|c| !matches!(c, ' ' | '(' | ')' | '-'))
        .collect();
    let digits = cleaned.strip_prefix('+')?;
    if (7..=15).contains(&digits.len())
        && digits.chars().all(|c| c.is_ascii_digit())
        && !digits.starts_with('0')
    {
        return Some((cleaned.clone(), digits.to_string()));
    }
    None
}

pub async fn internal_tags(State(state): State<Arc<InboxState>>, headers: HeaderMap) -> Response {
    let (tid, _op) = op_ctx!(&state, &headers, "/api/internal/console-inbox/tags");
    bridge::list_tags(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
    )
    .await
}

pub async fn internal_list_saved_replies(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let (tid, _op) = op_ctx!(
        &state,
        &headers,
        "/api/internal/console-inbox/saved-replies"
    );
    bridge::list_saved_replies(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        Query(q),
    )
    .await
}

pub async fn internal_create_saved_reply(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Json(dto): Json<bridge::SavedReplyDto>,
) -> Response {
    let (tid, op) = op_ctx!(
        &state,
        &headers,
        "/api/internal/console-inbox/saved-replies"
    );
    bridge::create_saved_reply(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        actor(&op.profile_id),
        Json(dto),
    )
    .await
}

pub async fn internal_update_saved_reply(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(dto): Json<bridge::SavedReplyDto>,
) -> Response {
    let (tid, _op) = op_ctx!(
        &state,
        &headers,
        "/api/internal/console-inbox/saved-replies"
    );
    bridge::update_saved_reply(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        Path(id),
        Json(dto),
    )
    .await
}

pub async fn internal_delete_saved_reply(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let (tid, _op) = op_ctx!(
        &state,
        &headers,
        "/api/internal/console-inbox/saved-replies"
    );
    bridge::delete_saved_reply(
        State(state),
        Extension(tenant_ctx(tid, SYSTEM_TENANT_SLUG, true)),
        Path(id),
    )
    .await
}

pub async fn internal_staff_candidates(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
) -> Response {
    let path = "/api/internal/console-inbox/staff-candidates";
    let (tid, op) = op_ctx!(&state, &headers, path);
    let tid_str = tid.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::operator_profiles(conn, &tid_str, OPERATOR_USERNAME_PREFIX)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(rows) => {
            let out: Vec<Value> = rows
                .iter()
                .map(|p| {
                    let name = format!(
                        "{} {}",
                        p["firstName"].as_str().unwrap_or(""),
                        p["lastName"].as_str().unwrap_or("")
                    )
                    .trim()
                    .to_string();
                    let email = p["email"].as_str().unwrap_or("");
                    json!({
                        "id": p["id"],
                        "name": name,
                        "role": if p["betterAuthUserId"].as_str() == Some(op.operator_id.as_str()) {
                            op.role.clone()
                        } else {
                            "operator".to_string()
                        },
                        "operatorId": p["betterAuthUserId"],
                        "email": if email.ends_with(&format!("@{OPERATOR_EMAIL_DOMAIN}")) {
                            Value::Null
                        } else {
                            json!(email)
                        },
                    })
                })
                .collect();
            Json(json!(out)).into_response()
        }
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

// ── Public website chat (tenant host + internal visitor proxy) ─────

pub(super) fn public_tenant(ctx: &TenantContext) -> Result<Uuid, HttpError> {
    Uuid::parse_str(&ctx.tenant_id).map_err(|_| HttpError::internal())
}

pub(super) async fn website_enabled(
    state: &Arc<InboxState>,
    tid: Uuid,
    entitled: bool,
) -> Result<bool, HttpError> {
    // Entitlement leg (inbox_website_chat + storefront_live_chat);
    // internal console proxy passes entitled=true (system tenant).
    if !entitled {
        return Ok(false);
    }
    let tid_str = tid.to_string();
    let status = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::website_connection_status(conn, &tid_str)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await
    .map_err(|ApiErr(e)| e)?;
    Ok(status.as_deref() != Some("DISCONNECTED"))
}

pub async fn public_status(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
) -> Response {
    let path = "/api/inbox/public/website/status";
    let tid = match public_tenant(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    match website_enabled(&state, tid, website_chat_entitled(&ctx)).await {
        Ok(enabled) => Json(json!({ "enabled": enabled })).into_response(),
        Err(e) => err_response(&e, path),
    }
}

pub async fn internal_public_status(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
) -> Response {
    let path = "/api/internal/console-inbox/public/status";
    if let Err(e) = assert_service_token(&headers) {
        return err_response(&e, path);
    }
    let tid = match system_tenant_id(&headers) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    match website_enabled(&state, tid, true).await {
        Ok(enabled) => Json(json!({ "enabled": enabled })).into_response(),
        Err(e) => err_response(&e, path),
    }
}

async fn start_visitor(
    state: &Arc<InboxState>,
    tid: Uuid,
    body: &Value,
    path: &str,
    entitled: bool,
    // Phase 7 resolved source website (public host only).
    website: Option<(Uuid, Option<String>)>,
) -> Response {
    let phone_raw = body["phone"].as_str().unwrap_or("");
    let Some(phone) = normalize_phone(phone_raw).filter(|p| {
        p.len() == 14
            && p.starts_with("+8801")
            && p[5..].chars().all(|c| c.is_ascii_digit())
            && ('3'..='9').contains(&p.chars().nth(5).unwrap_or('0'))
    }) else {
        return err_response(
            &HttpError::bad_request("A valid Bangladeshi mobile number is required"),
            path,
        );
    };
    match website_enabled(state, tid, entitled).await {
        Ok(true) => {}
        Ok(false) => {
            return err_response(
                &HttpError::forbidden("Website live chat is not available for this store"),
                path,
            );
        }
        Err(e) => return err_response(&e, path),
    }
    let tid_str = tid.to_string();
    let variants = phone_variants(&phone);
    let name_input = body["name"]
        .as_str()
        .map(|n| dto::slice_chars(n.trim(), 120))
        .filter(|n| !n.is_empty());
    let profile_picture = visitor_profile_picture(body);
    let visitor_id = Uuid::new_v4().to_string();
    let visitor_id_tx = visitor_id.clone();
    let website_tx = website.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let connection_id = repo::ensure_website_connection(conn, &tid_str)
                .await
                .map_err(ApiErr::from)?;
            let known = repo::known_visitor(conn, &tid_str, &variants)
                .await
                .map_err(ApiErr::from)?;
            let customer_name = name_input
                .clone()
                .or_else(|| known.as_ref().map(|(_, n)| n.clone()));
            let conversation_id = repo::create_visitor_conversation(
                conn,
                &tid_str,
                &connection_id,
                &visitor_id_tx,
                known.as_ref().and_then(|(id, _)| id.as_deref()),
                customer_name.as_deref(),
                &phone,
                profile_picture.as_deref(),
                website_tx,
            )
            .await
            .map_err(ApiErr::from)?;
            Ok::<(String, Option<String>), ApiErr>((
                conversation_id,
                known.map(|(_, n)| n.split_whitespace().next().unwrap_or("").to_string()),
            ))
        })
    })
    .await;
    match result {
        Ok((conversation_id, known_name)) => {
            match dto::sign_visitor_token(
                &tid.to_string(),
                &conversation_id,
                &visitor_id,
                website.as_ref().map(|(id, _)| id.to_string()).as_deref(),
            ) {
                Ok(token) => Json(json!({
                    "conversationId": conversation_id,
                    "visitorToken": token,
                    "knownName": known_name,
                }))
                .into_response(),
                Err(m) => err_response(&HttpError::new(500, m), path),
            }
        }
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

pub async fn public_start(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/inbox/public/website/conversations";
    match public_tenant(&ctx) {
        Ok(tid) => {
            // Server-side host resolution only; a websiteId in
            // the body is never read (forge-proof tag).
            let website = crate::website_commerce::resolve_context(Some(&*ctx))
                .map(|w| (w.website_id, w.website_name));
            start_visitor(
                &state,
                tid,
                &body,
                path,
                website_chat_entitled(&ctx),
                website,
            )
            .await
        }
        Err(e) => err_response(&e, path),
    }
}

pub async fn internal_public_start(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/internal/console-inbox/public/conversations";
    if let Err(e) = assert_service_token(&headers) {
        return err_response(&e, path);
    }
    match system_tenant_id(&headers) {
        Ok(tid) => start_visitor(&state, tid, &body, path, true, None).await,
        Err(e) => err_response(&e, path),
    }
}

/// Verify visitor token + conversation row (Node visitorConversation).
pub(super) async fn visitor_conversation(
    state: &Arc<InboxState>,
    tid: Uuid,
    conversation_id: &str,
    token: &str,
) -> Result<(String, Option<String>), HttpError> {
    let payload = dto::verify_visitor_token(token);
    let ok = payload.as_ref().is_some_and(|p| {
        p["tenantId"].as_str() == Some(tid.to_string().as_str())
            && p["conversationId"].as_str() == Some(conversation_id)
    });
    if !ok {
        return Err(HttpError::unauthorized("Invalid visitor token"));
    }
    let claim = payload
        .as_ref()
        .and_then(|p| p["websiteId"].as_str())
        .and_then(|s| Uuid::parse_str(s).ok());
    let (tid_str, cid) = (tid.to_string(), conversation_id.to_string());
    let row = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::visitor_conversation(conn, &tid_str, &cid)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await
    .map_err(|ApiErr(e)| e)?;
    let (id, name, website_id) =
        row.ok_or_else(|| HttpError::not_found("Conversation not found"))?;
    // Phase 7 isolation: claimed website must own the
    // conversation (legacy claimless tokens unchanged).
    if !crate::website_commerce::visitor_website_allowed(claim, website_id) {
        return Err(HttpError::unauthorized("Invalid visitor token"));
    }
    Ok((id, name))
}

async fn visitor_profile(
    state: &Arc<InboxState>,
    tid: Uuid,
    id: &str,
    body: &Value,
    path: &str,
) -> Response {
    let token = body["visitorToken"].as_str().unwrap_or("");
    let conversation = match visitor_conversation(state, tid, id, token).await {
        Ok(c) => c,
        Err(e) => return err_response(&e, path),
    };
    let name = body["name"]
        .as_str()
        .map(|n| dto::slice_chars(n.trim(), 120))
        .filter(|n| !n.is_empty());
    let profile_picture = visitor_profile_picture(body);
    if name.is_none() && profile_picture.is_none() {
        return Json(json!({ "ok": true, "customerName": conversation.1 })).into_response();
    }
    let (tid_str, cid) = (tid.to_string(), conversation.0.clone());
    let profile_picture_tx = profile_picture.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            repo::update_customer_profile(
                conn,
                &tid_str,
                &cid,
                name.as_deref(),
                profile_picture_tx.as_deref(),
            )
            .await
            .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(updated) => Json(json!({
            "ok": true,
            "customerName": updated.unwrap_or_else(|| {
                body["name"].as_str().unwrap_or("").trim().to_string()
            }),
            "customerProfilePictureUrl": profile_picture,
        }))
        .into_response(),
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

pub async fn public_profile(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/inbox/public/website/conversations/profile";
    if !website_chat_entitled(&ctx) {
        return err_response(
            &HttpError::forbidden("Website live chat is not available for this store"),
            path,
        );
    }
    match public_tenant(&ctx) {
        Ok(tid) => visitor_profile(&state, tid, &id, &body, path).await,
        Err(e) => err_response(&e, path),
    }
}

pub async fn internal_public_profile(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/internal/console-inbox/public/conversations/profile";
    if let Err(e) = assert_service_token(&headers) {
        return err_response(&e, path);
    }
    match system_tenant_id(&headers) {
        Ok(tid) => visitor_profile(&state, tid, &id, &body, path).await,
        Err(e) => err_response(&e, path),
    }
}

fn realtime_wire(row: &Value, reactions: Vec<Value>) -> Value {
    let metadata = if row["metadata"].is_object() {
        row["metadata"].clone()
    } else {
        json!({})
    };
    let deleted = !row["deletedAt"].is_null();
    json!({
        "id": row["id"], "conversationId": row["conversationId"],
        "direction": row["direction"],
        "body": if deleted { json!("") } else { row["body"].clone() },
        "editedAt": row["editedAt"], "deletedAt": row["deletedAt"],
        "reactions": reactions,
        "quickReplies": metadata.get("quickReplies").cloned().unwrap_or(Value::Null),
        "template": metadata.get("template").cloned().unwrap_or(Value::Null),
        "status": row["status"], "lastError": row["lastError"],
        "mediaStatus": if row["mediaStatus"].is_null() { json!("ACTIVE") } else { row["mediaStatus"].clone() },
        "mediaExpiredAt": row["mediaExpiredAt"],
        "senderUserId": row["senderUserId"],
        "senderName": Value::Null, "senderRole": Value::Null,
        "clientMessageId": metadata.get("clientMessageId").cloned().unwrap_or(Value::Null),
        "replyToMessageId": row["replyToMessageId"],
        "quoted": if !deleted && !row["replyToMessageId"].is_null()
            && row["quotedBody"].as_str().is_some_and(|s| !s.is_empty()) {
            json!({"messageId": row["replyToMessageId"], "body": row["quotedBody"],
                   "direction": row["quotedDirection"], "senderLabel": row["quotedSenderLabel"]})
        } else { Value::Null },
        "attachment": if deleted { Value::Null }
            else { metadata.get("attachment").cloned().unwrap_or(Value::Null) },
        "attachments": bridge::wire_attachments(&metadata, deleted),
        "catalog": if deleted { Value::Null }
            else { metadata.get("catalog").cloned().unwrap_or(Value::Null) },
        "catalogOrder": metadata.get("catalogOrder").cloned().unwrap_or(Value::Null),
        "createdAt": row["createdAt"],
        "updatedAt": row["updatedAt"],
    })
}

async fn visitor_send(
    state: &Arc<InboxState>,
    tid: Uuid,
    id: &str,
    body: &Value,
    path: &str,
    entitled: bool,
) -> Response {
    let token = body["visitorToken"].as_str().unwrap_or("");
    let text = body["body"].as_str().unwrap_or("").trim().to_string();
    let attachment = match parse_attachment(body.get("attachment")) {
        Ok(a) => a,
        Err(e) => return err_response(&HttpError::new(e.status, e.message), path),
    };
    if text.is_empty() && attachment.is_none() {
        return err_response(&HttpError::bad_request("body must not be empty"), path);
    }
    if text.chars().count() > 4000 {
        return err_response(&HttpError::bad_request("Message too long"), path);
    }
    let conversation = match visitor_conversation(state, tid, id, token).await {
        Ok(c) => c,
        Err(e) => return err_response(&e, path),
    };
    match website_enabled(state, tid, entitled).await {
        Ok(true) => {}
        Ok(false) => {
            return err_response(
                &HttpError::forbidden("Website live chat is not available for this store"),
                path,
            );
        }
        Err(e) => return err_response(&e, path),
    }
    let client_message_id = body["clientMessageId"]
        .as_str()
        .map(|s| dto::slice_chars(s.trim(), 100))
        .filter(|s| !s.is_empty());
    let reply_to = body["replyToMessageId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let metadata = content_metadata(
        client_message_id.as_deref(),
        attachment.as_ref(),
        None,
        None,
        None,
        None,
    );
    let preview = rich_preview(&text, attachment.as_ref(), None, None);
    let (tid_str, cid) = (tid.to_string(), conversation.0.clone());
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            // Same clientMessageId lock as the staff send path:
            // visitor socket + HTTP race one key, and the
            // check-then-insert below must not double-insert.
            if let Some(cmid) = &client_message_id {
                bridge::lock_client_message(conn, &tid_str, &cid, cmid)
                    .await
                    .map_err(ApiErr::from)?;
            }
            if let Some(cmid) = &client_message_id
                && let Some(existing) = repo::message_by_client_id(conn, &tid_str, &cid, cmid)
                    .await
                    .map_err(ApiErr::from)?
            {
                return Ok::<Value, ApiErr>(existing);
            }
            let quote = match &reply_to {
                Some(r) => repo::resolve_quote(conn, &tid_str, &cid, r)
                    .await
                    .map_err(ApiErr::from)?,
                None => None,
            };
            repo::insert_inbound_message(
                conn,
                &tid_str,
                &cid,
                &text,
                if quote.is_some() {
                    reply_to.as_deref()
                } else {
                    None
                },
                quote.as_ref(),
                metadata.as_ref(),
                &preview,
            )
            .await
            .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(row) => {
            if let Some(publish) = &state.publish {
                publish(json!({
                    "type": "inbox.message", "tenantId": tid.to_string(),
                    "conversationId": conversation.0, "channel": "WEBSITE",
                    "message": realtime_wire(&row, Vec::new()),
                }));
                publish(json!({
                    "type": "inbox.updated", "tenantId": tid.to_string(),
                    "conversationId": conversation.0, "channel": "WEBSITE",
                }));
            }
            Json(row).into_response()
        }
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

pub async fn public_send(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/inbox/public/website/conversations/messages";
    if !website_chat_entitled(&ctx) {
        return err_response(
            &HttpError::forbidden("Website live chat is not available for this store"),
            path,
        );
    }
    match public_tenant(&ctx) {
        Ok(tid) => visitor_send(&state, tid, &id, &body, path, website_chat_entitled(&ctx)).await,
        Err(e) => err_response(&e, path),
    }
}

pub async fn internal_public_send(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/internal/console-inbox/public/conversations/messages";
    if let Err(e) = assert_service_token(&headers) {
        return err_response(&e, path);
    }
    match system_tenant_id(&headers) {
        Ok(tid) => visitor_send(&state, tid, &id, &body, path, true).await,
        Err(e) => err_response(&e, path),
    }
}

async fn visitor_messages(
    state: &Arc<InboxState>,
    tid: Uuid,
    id: &str,
    q: &HashMap<String, String>,
    path: &str,
) -> Response {
    let token = q.get("visitorToken").map(String::as_str).unwrap_or("");
    if let Err(e) = visitor_conversation(state, tid, id, token).await {
        return err_response(&e, path);
    }
    let limit = q
        .get("limit")
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|n| *n != 0)
        .unwrap_or(50)
        .clamp(1, 100);
    let cursor = q.get("cursor").and_then(|c| {
        let raw = base64url_decode(c)?;
        let text = String::from_utf8(raw).ok()?;
        let (at, mid) = text.split_once('|')?;
        Some((at.to_string(), mid.to_string()))
    });
    let (tid_str, cid) = (tid.to_string(), id.to_string());
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let cursor_ref = cursor.as_ref().map(|(a, b)| (a.as_str(), b.as_str()));
            repo::visitor_message_page(conn, &tid_str, &cid, cursor_ref, limit)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok((rows, customer_wm, staff_wm)) => {
            let has_more = rows.len() as i64 > limit;
            let page: Vec<Value> = rows.into_iter().take(limit as usize).collect();
            let next_cursor = if has_more {
                page.last().map(|last| {
                    base64url_encode(
                        format!(
                            "{}|{}",
                            last["createdAt"].as_str().unwrap_or(""),
                            last["id"].as_str().unwrap_or("")
                        )
                        .as_bytes(),
                    )
                })
            } else {
                None
            };
            let items: Vec<Value> = page.iter().map(|r| realtime_wire(r, Vec::new())).collect();
            Json(json!({
                "items": items,
                "nextCursor": next_cursor,
                "readThrough": staff_wm,
                "customerReadThrough": customer_wm,
                "staffReadThrough": staff_wm,
                "customerReadThroughAt": customer_wm,
                "staffReadThroughAt": staff_wm,
            }))
            .into_response()
        }
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

pub async fn public_messages(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let path = "/api/inbox/public/website/conversations/messages";
    if !website_chat_entitled(&ctx) {
        return err_response(
            &HttpError::forbidden("Website live chat is not available for this store"),
            path,
        );
    }
    match public_tenant(&ctx) {
        Ok(tid) => visitor_messages(&state, tid, &id, &q, path).await,
        Err(e) => err_response(&e, path),
    }
}

pub async fn internal_public_messages(
    State(state): State<Arc<InboxState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let path = "/api/internal/console-inbox/public/conversations/messages";
    if let Err(e) = assert_service_token(&headers) {
        return err_response(&e, path);
    }
    match system_tenant_id(&headers) {
        Ok(tid) => visitor_messages(&state, tid, &id, &q, path).await,
        Err(e) => err_response(&e, path),
    }
}

pub async fn public_react(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path((id, message_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/inbox/public/website/conversations/messages/reactions";
    if !website_chat_entitled(&ctx) {
        return err_response(
            &HttpError::forbidden("Website live chat is not available for this store"),
            path,
        );
    }
    let tid = match public_tenant(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let emoji = body["emoji"].as_str().unwrap_or("").trim().to_string();
    if !emoji.is_empty() && (emoji.chars().count() > 32 || emoji.chars().any(char::is_whitespace)) {
        return err_response(
            &HttpError::bad_request("emoji must be a single emoji"),
            path,
        );
    }
    let token = body["visitorToken"].as_str().unwrap_or("");
    let conversation = match visitor_conversation(&state, tid, &id, token).await {
        Ok(c) => c,
        Err(e) => return err_response(&e, path),
    };
    let (tid_str, cid) = (tid.to_string(), conversation.0.clone());
    let mid = message_id.clone();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let guard = repo::visitor_message_guard(conn, &tid_str, &cid, &mid)
                .await
                .map_err(ApiErr::from)?;
            let Some((_, deleted_at)) = guard else {
                return Err(ApiErr(HttpError::not_found("Message not found")));
            };
            if deleted_at.is_some() {
                return Err(ApiErr(HttpError::bad_request(
                    "Cannot react to a deleted message",
                )));
            }
            repo::record_visitor_reaction(conn, &tid_str, &mid, &emoji)
                .await
                .map_err(ApiErr::from)?;
            repo::reactions_for_message(conn, &tid_str, &mid)
                .await
                .map_err(ApiErr::from)
        })
    })
    .await;
    match result {
        Ok(reactions) => {
            let emoji_out = body["emoji"].as_str().unwrap_or("").trim();
            if let Some(publish) = &state.publish {
                publish(json!({
                    "type": "inbox.reaction", "tenantId": tid.to_string(),
                    "conversationId": conversation.0, "channel": "WEBSITE",
                    "actor": "visitor", "messageId": message_id,
                    "reaction": {
                        "emoji": emoji_out, "actorType": "CUSTOMER",
                        "actorKey": "customer:visitor", "actorUserId": null,
                        "removed": emoji_out.is_empty(),
                    },
                    "reactions": reactions,
                }));
            }
            Json(json!({
                "messageId": message_id,
                "emoji": if emoji_out.is_empty() { Value::Null } else { json!(emoji_out) },
                "reactions": reactions,
            }))
            .into_response()
        }
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

async fn visitor_mutate(
    state: &Arc<InboxState>,
    tid: Uuid,
    id: &str,
    message_id: &str,
    body: &Value,
    kind: &str,
    path: &str,
) -> Response {
    let token = body["visitorToken"].as_str().unwrap_or("");
    let text = body["body"].as_str().unwrap_or("").trim().to_string();
    if kind == "edit" {
        if text.is_empty() {
            return err_response(&HttpError::bad_request("body must not be empty"), path);
        }
        if text.chars().count() > 4000 {
            return err_response(&HttpError::bad_request("Message too long"), path);
        }
    }
    let conversation = match visitor_conversation(state, tid, id, token).await {
        Ok(c) => c,
        Err(e) => return err_response(&e, path),
    };
    let (tid_str, cid) = (tid.to_string(), conversation.0.clone());
    let mid = message_id.to_string();
    let kind_owned = kind.to_string();
    let result = with_tenant(&state.db, tid, TxOptions::default(), |conn| {
        Box::pin(async move {
            let guard = repo::visitor_message_guard(conn, &tid_str, &cid, &mid)
                .await
                .map_err(ApiErr::from)?;
            let Some((direction, deleted_at)) = guard else {
                return Err(ApiErr(HttpError::not_found("Message not found")));
            };
            if direction == "INTERNAL_NOTE" {
                return Err(ApiErr(HttpError::not_found("Message not found")));
            }
            if direction != "INBOUND" {
                return Err(ApiErr(HttpError::forbidden(
                    "Only your own messages can be changed",
                )));
            }
            if deleted_at.is_some() {
                if kind_owned == "edit" {
                    return Err(ApiErr(HttpError::bad_request(
                        "Deleted messages cannot be edited",
                    )));
                }
                // Idempotent delete tombstone (Node shape).
                return Ok::<Value, ApiErr>(json!({
                    "messageId": mid, "body": "", "deletedAt": deleted_at,
                }));
            }
            let (new_body, preview) = if kind_owned == "edit" {
                (text.clone(), text.clone())
            } else {
                (String::new(), "Message deleted".to_string())
            };
            let row = repo::mutate_visitor_message(
                conn,
                &tid_str,
                &cid,
                &mid,
                &kind_owned,
                &new_body,
                &preview,
            )
            .await
            .map_err(ApiErr::from)?;
            let reactions = repo::reactions_for_message(conn, &tid_str, &mid)
                .await
                .map_err(ApiErr::from)?;
            Ok(realtime_wire(&row, reactions))
        })
    })
    .await;
    match result {
        Ok(wire) => {
            if let Some(publish) = &state.publish
                && wire.get("direction").is_some()
            {
                publish(json!({
                    "type": "inbox.message-updated", "tenantId": tid.to_string(),
                    "conversationId": conversation.0, "channel": "WEBSITE",
                    "actor": "visitor", "messageId": message_id,
                    "message": wire,
                }));
                publish(json!({
                    "type": "inbox.updated", "tenantId": tid.to_string(),
                    "conversationId": conversation.0, "channel": "WEBSITE",
                }));
            }
            Json(wire).into_response()
        }
        Err(ApiErr(e)) => err_response(&e, path),
    }
}

pub async fn public_edit(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path((id, message_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/inbox/public/website/conversations/messages";
    if !website_chat_entitled(&ctx) {
        return err_response(
            &HttpError::forbidden("Website live chat is not available for this store"),
            path,
        );
    }
    match public_tenant(&ctx) {
        Ok(tid) => visitor_mutate(&state, tid, &id, &message_id, &body, "edit", path).await,
        Err(e) => err_response(&e, path),
    }
}

pub async fn public_delete(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path((id, message_id)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/inbox/public/website/conversations/messages";
    if !website_chat_entitled(&ctx) {
        return err_response(
            &HttpError::forbidden("Website live chat is not available for this store"),
            path,
        );
    }
    match public_tenant(&ctx) {
        Ok(tid) => visitor_mutate(&state, tid, &id, &message_id, &body, "delete", path).await,
        Err(e) => err_response(&e, path),
    }
}

pub async fn public_realtime_ticket(
    State(state): State<Arc<InboxState>>,
    Extension(ctx): Extension<Arc<TenantContext>>,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let path = "/api/inbox/public/website/conversations/realtime-ticket";
    let tid = match public_tenant(&ctx) {
        Ok(t) => t,
        Err(e) => return err_response(&e, path),
    };
    let token = body["visitorToken"].as_str().unwrap_or("");
    if let Err(e) = visitor_conversation(&state, tid, &id, token).await {
        return err_response(&e, path);
    }
    match website_enabled(&state, tid, website_chat_entitled(&ctx)).await {
        Ok(true) => {}
        Ok(false) => {
            return err_response(
                &HttpError::forbidden("Website live chat is not available for this store"),
                path,
            );
        }
        Err(e) => return err_response(&e, path),
    }
    match dto::sign_visitor_socket_ticket(&tid.to_string(), &id) {
        Ok(ticket) => Json(json!({
            "ticket": ticket, "expiresInSeconds": 60,
        }))
        .into_response(),
        Err(m) => err_response(&HttpError::new(500, m), path),
    }
}
